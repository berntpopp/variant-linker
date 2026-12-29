'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const proxyquire = require('proxyquire');
const { readVariantsFromVcf } = require('../src/vcfReader');
const { filterAndFormatResults } = require('../src/variantLinkerProcessor');

const schemaMeta = {
  input: '1-100-A-C',
  inputFormat: 'VCF',
  recoderCalled: false,
  batchSize: 1,
  startTime: '2026-01-01T00:00:00.000Z',
  endTime: '2026-01-01T00:00:00.000Z',
  durationMs: 0,
  batchProcessing: false,
};

describe('VCF stream and filter integrity', () => {
  let directory;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-stream-integrity-'));
  });
  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const header = '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n';

  it('bounds retained original duplicate records via maxRetainedStreamEntries without premature chunkSize flushes', async () => {
    const input = path.join(directory, 'duplicates.vcf');
    fs.writeFileSync(
      input,
      header + Array.from({ length: 25 }, () => '1\t100\t.\tA\tC\t.\t.\t.\n').join('')
    );
    const makeRunner = (sizes) =>
      proxyquire('../src/cli/vcfStream', {
        './stream': {
          prepareStream: async (params) => ({ ...params, streamState: { failed: 0 } }),
          processAndOutputChunk: async (chunk, first, params) => {
            sizes.push(
              [...params.vcfRecordMap.values()].reduce(
                (sum, entry) => sum + (entry.records?.length || 1),
                0
              )
            );
            return true;
          },
        },
      }).processVcfStream;

    // Duplicate rows with chunkSize=10 do not split into 3 under-filled 1-key POSTs
    const defaultCapSizes = [];
    await makeRunner(defaultCapSizes)({ vcfInput: input, output: 'VCF', chunkSize: 10 });
    assert.deepEqual(defaultCapSizes, [25]);

    // maxRetainedStreamEntries still bounds memory for duplicate rows
    const cappedSizes = [];
    await makeRunner(cappedSizes)({
      vcfInput: input,
      output: 'VCF',
      chunkSize: 10,
      maxRetainedStreamEntries: 10,
    });
    assert.deepEqual(cappedSizes, [10, 10, 5]);
  });

  it('flushes before appending a multiallelic record at the 200-key boundary and never splits a record', async () => {
    const input = path.join(directory, 'boundary.vcf');
    const biallelic = Array.from({ length: 199 }, (_, i) => `1\t${i + 1}\t.\tA\tC\t.\t.\t.\n`).join(
      ''
    );
    const multiallelic = '1\t500\t.\tA\tC,G\t.\t.\t.\n';
    fs.writeFileSync(input, header + biallelic + multiallelic);
    const chunkLengths = [];
    const { processVcfStream } = proxyquire('../src/cli/vcfStream', {
      './stream': {
        prepareStream: async (params) => ({ ...params, streamState: { failed: 0 } }),
        processAndOutputChunk: async (chunk) => {
          chunkLengths.push(chunk.length);
          return true;
        },
      },
    });
    await processVcfStream({ vcfInput: input, output: 'VCF' });
    assert.deepEqual(chunkLengths, [199, 2]);
  });

  it('keeps a single >200-ALT record intact in one chunk and does not prematurely flush passthrough rows', async () => {
    const input = path.join(directory, 'large-alt-and-passthrough.vcf');
    const alts = Array.from({ length: 205 }, (_, i) => `A${'C'.repeat(i + 1)}`).join(',');
    const passthroughs = Array.from(
      { length: 15 },
      (_, i) => `1\t${i + 1}\t.\tA\t.\t.\t.\t.\n`
    ).join('');
    const biallelic = '1\t100\t.\tA\tG\t.\t.\t.\n';
    const hugeMulti = `1\t200\t.\tA\t${alts}\t.\t.\t.\n`;
    fs.writeFileSync(input, header + passthroughs + biallelic + hugeMulti);

    const chunkLengths = [];
    const entryMaps = [];
    const { processVcfStream } = proxyquire('../src/cli/vcfStream', {
      './stream': {
        prepareStream: async (params) => ({ ...params, streamState: { failed: 0 } }),
        processAndOutputChunk: async (chunk, first, params) => {
          chunkLengths.push(chunk.length);
          entryMaps.push(params.vcfRecordMap);
          return true;
        },
      },
    });
    await processVcfStream({ vcfInput: input, output: 'VCF' });
    // 15 passthrough rows + 1 biallelic key flushed together before the 205-ALT record
    assert.deepEqual(chunkLengths, [1, 205]);
    assert.equal(entryMaps[0].size, 16);
    assert.equal(entryMaps[1].size, 205);
  });

  it('skips genotype parsing in processVcfStream while preserving empty Map fields', async () => {
    const input = path.join(directory, 'stream-gt.vcf');
    const gtHeader =
      '##fileformat=VCFv4.2\n##FORMAT=<ID=GT,Number=1,Type=String,Description="GT">\n' +
      '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\n';
    fs.writeFileSync(input, gtHeader + '1\t100\t.\tA\tC\t.\t.\t.\tGT\t0/1\n');
    let seenEntry;
    const { processVcfStream } = proxyquire('../src/cli/vcfStream', {
      './stream': {
        prepareStream: async (params) => ({ ...params, streamState: { failed: 0 } }),
        processAndOutputChunk: async (chunk, first, params) => {
          seenEntry = params.vcfRecordMap.get('1-100-A-C');
          return true;
        },
      },
    });
    await processVcfStream({ vcfInput: input, output: 'VCF' });
    assert.ok(seenEntry.genotypes instanceof Map);
    assert.ok(seenEntry.originalGenotypes instanceof Map);
    assert.equal(seenEntry.genotypes.size, 0);
    assert.equal(seenEntry.originalGenotypes.size, 0);
  });

  it('removes excluded VCF records while preserving a selected multiallelic row', async () => {
    const input = path.join(directory, 'filter.vcf');
    const lines = ['1\t100\tfirst\tA\tC\t20\tPASS\t.', '1\t200\tsecond\tA\tC,G\t30\t.\t.'];
    fs.writeFileSync(input, header + lines.join('\n') + '\n');
    const vcf = await readVariantsFromVcf(input);
    const annotationData = vcf.variantsToProcess.map((key) => ({
      variantKey: key,
      start: Number(key.split('-')[1]),
      transcript_consequences: [],
    }));
    const output = filterAndFormatResults(
      {
        annotationData,
        meta: { stepsPerformed: [] },
        vcfRecordMap: vcf.vcfRecordMap,
        vcfHeaderLines: vcf.headerLines,
      },
      { start: { gt: 150 } },
      'VCF'
    );
    const rows = output.split('\n').filter((line) => line && !line.startsWith('#'));
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].split('\t').slice(0, 7), lines[1].split('\t').slice(0, 7));
    assert.equal(vcf.vcfRecordMap.size, 3);
  });

  it('splits pretty JSON per annotation without changing a byte', () => {
    const annotation = {
      input: 'line\nbreak "annotationData": []',
      missing: undefined,
      transcript_consequences: [{ impact: 'HIGH', terms: [] }],
    };
    for (const annotationData of [[], [annotation], [annotation, annotation, {}]]) {
      const results = {
        variantData: [{ note: '\n  "annotationData": []' }],
        annotationData,
        meta: { stepsPerformed: ['done'] },
        vcfRecordMap: new Map([['key', {}]]),
      };
      for (const format of ['JSON', 'SCHEMA']) {
        if (format === 'SCHEMA') Object.assign(results.meta, schemaMeta);
        const whole = filterAndFormatResults(results, null, format);
        const output = filterAndFormatResults(results, null, format, { jsonPieces: true });
        assert.notEqual(typeof output, 'string');
        const pieces = [...output];
        assert.equal(pieces.join(''), whole);
        assert(pieces.length > annotationData.length);
      }
    }
  });

  it('accounts for a failed liftover even when another variant was annotated', async () => {
    const { processAndOutputChunk } = proxyquire('../src/cli/stream', {
      '../variantLinkerCore': {
        analyzeVariant: async () => ({
          annotationData: [{ variantKey: '1-200-A-C' }],
          meta: { liftoverMeta: { first: { status: 'success' }, second: { status: 'error' } } },
        }),
      },
      '../variantLinkerProcessor': {
        filterAndFormatResults: () => ({ header: 'Header', data: 'data' }),
      },
      './write': { writeOutput: async () => {} },
    });
    const params = { output: 'TSV', streamState: { failed: 0 } };
    assert.equal(await processAndOutputChunk(['first', 'second'], true, params), true);
    assert.equal(params.streamState.failed, 1);
  });
});
