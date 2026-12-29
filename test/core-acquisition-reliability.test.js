'use strict';
const assert = require('node:assert/strict');
const sinon = require('sinon');
const axios = require('axios');
const { processBatchVariants } = require('../src/core/batchVariants');
const { processSingleVariant } = require('../src/core/singleVariant');
const { alignResponses } = require('../src/core/responseMatching');
const { performLiftover } = require('../src/core/liftover');
const { analyzeVariant } = require('../src/variantLinkerCore');

describe('Core acquisition identity and accounting', () => {
  afterEach(() => sinon.restore());
  const dependencies = {
    vepRegionsAnnotation: async (inputs) => inputs.map((input) => ({ input })).reverse(),
    variantRecoderPost: async (inputs) =>
      inputs.map((input) => ({ A: { input, vcf_string: ['1-100-A-C'] } })),
    variantRecoder: async (input) => [{ A: { input, vcf_string: ['1-100-A-C'] } }],
  };

  it('rejects duplicate response identities instead of overwriting a variant', () => {
    assert.throws(
      () =>
        alignResponses(
          [
            { input: 'a', marker: 1 },
            { input: 'a', marker: 2 },
          ],
          ['a', 'b']
        ),
      /duplicate/i
    );
  });
  it('does not silently accept a mismatched single response', async () => {
    await assert.rejects(
      processSingleVariant(
        '1-100-A-C',
        {},
        {
          ...dependencies,
          vepRegionsAnnotation: async () => [{ input: '1 200 . A C . . .' }],
        }
      ),
      /identity/i
    );
  });
  it('accounts for missing single responses', async () => {
    const result = await processSingleVariant(
      '1-100-A-C',
      {},
      { ...dependencies, vepRegionsAnnotation: async () => [] }
    );
    assert.equal(result.annotationData.length, 1);
    assert.match(result.annotationData[0].error, /No annotation/);
  });
  it('preserves input order for mixed types and duplicate inputs', async () => {
    const inputs = ['rs1', '1-200-A-C', 'rs1', '1:500-600:DEL'];
    const result = await processBatchVariants(inputs, {}, dependencies);
    assert.deepEqual(
      result.annotationData.map((record) => record.originalInput),
      inputs
    );
  });
  it('returns one annotation per allele of a single identifier, as batch does', async () => {
    const recoded = (input) => ({
      A: { input, vcf_string: ['1-100-C-A', 'LRG_1-5-G-T'] },
      T: { input, vcf_string: ['LRG_1-5-G-A', '1-100-C-T'] },
    });
    const allelic = {
      ...dependencies,
      variantRecoder: async (input) => [recoded(input)],
      variantRecoderPost: async (inputs) => inputs.map(recoded),
    };
    const single = await processSingleVariant('rs1', {}, allelic);
    assert.deepEqual(
      single.annotationData.map(({ originalInput, variantKey, allele }) => [
        originalInput,
        variantKey,
        allele,
      ]),
      [
        ['rs1', '1-100-C-A', 'A'],
        ['rs1', '1-100-C-T', 'T'],
      ]
    );
    // Batch also reports each allele on its LRG sequence.
    const batch = await processBatchVariants(['rs1'], {}, allelic);
    assert.deepEqual(
      single.annotationData,
      batch.annotationData.filter(({ variantKey }) => !variantKey.startsWith('LRG_'))
    );
  });
  it('prevents response metadata from overwriting validated identities', async () => {
    const result = await processSingleVariant(
      'chr1-100-A-C',
      {},
      {
        ...dependencies,
        vepRegionsAnnotation: async (inputs) => [
          { input: inputs[0], originalInput: 'forged', variantKey: 'forged' },
        ],
      }
    );
    assert.equal(result.annotationData[0].originalInput, 'chr1-100-A-C');
    assert.equal(result.annotationData[0].variantKey, '1-100-A-C');
  });
  it('returns per-input errors when recoder cannot map one input', async () => {
    const result = await processBatchVariants(
      ['rs1', 'rs2'],
      {},
      {
        ...dependencies,
        variantRecoderPost: async () => [
          { A: { input: 'rs1', vcf_string: ['1-100-A-C'] } },
          { A: { input: 'rs2', error: 'unrecognized' } },
        ],
      }
    );
    assert.equal(result.annotationData.length, 2);
    assert.equal(result.annotationData[0].originalInput, 'rs1');
    assert.equal(result.annotationData[1].originalInput, 'rs2');
    assert.match(result.annotationData[1].error, /VCF|unrecognized/);
  });
  it('integrates reference-validated liftover and original lookup keys', async () => {
    sinon.stub(axios, 'get').callsFake(async (url) => ({
      data: url.includes('/map/')
        ? {
            mappings: [
              {
                original: { start: 100, end: 100, seq_region_name: '1', strand: 1 },
                mapped: { start: 200, end: 200, seq_region_name: '2', strand: -1 },
              },
            ],
          }
        : { seq: 'T' },
    }));
    const result = await performLiftover(['1-100-A-C', 'rs1'], false);
    assert.deepEqual(result.liftedVariants, ['2-200-T-G']);
    assert.equal(result.originalToLiftedMap['2-200-T-G'], '1-100-A-C');
    assert.equal(result.liftoverMeta['1-100-A-C'].targetAssembly, 'GRCh38');
    assert.equal(result.liftoverMeta.rs1.status, 'error');
  });

  /** Lift position n on chromosome 1 to n + 1000 and annotate every submitted line. */
  function stubLiftoverTransport() {
    const get = sinon.stub(axios, 'get').callsFake(async (url) => {
      if (!url.includes('/map/')) return { data: { seq: 'A' } };
      const position = Number(url.match(/1:(\d+)-/)[1]);
      const region = { seq_region_name: '1', strand: 1 };
      return {
        data: {
          mappings: [
            {
              original: { ...region, start: position, end: position },
              mapped: { ...region, start: position + 1000, end: position + 1000 },
            },
          ],
        },
      };
    });
    const post = sinon.stub(axios, 'post').callsFake(async (url, body) => ({
      data: url.includes('/sequence/')
        ? body.regions.map((query) => ({ query, seq: 'A' }))
        : body.variants.map((input) => ({ input })),
    }));
    return { get, post };
  }

  it('sends every hg19tohg38 request through the configured proxy', async () => {
    const { get, post } = stubLiftoverTransport();
    const proxyConfig = { protocol: 'http', host: 'proxy.test', port: 3128 };
    const result = await analyzeVariant({
      variants: ['1-100-A-C'],
      assembly: 'hg19tohg38',
      proxyConfig,
    });
    assert.equal(result.annotationData[0].variantKey, '1-1100-A-C');
    assert.equal(get.callCount, 2);
    assert.match(get.firstCall.args[0], /grch37/);
    assert.equal(new URL(get.secondCall.args[0]).origin, 'https://rest.ensembl.org');
    assert.equal(new URL(post.firstCall.args[0]).origin, 'https://rest.ensembl.org');
    assert.deepEqual(
      [...get.args, ...post.args].map((args) => args.at(-1).proxy),
      [proxyConfig, proxyConfig, proxyConfig]
    );
  });

  it('enumerates the liftover map once however many VCF records need genotypes', async () => {
    stubLiftoverTransport();
    const variants = ['1-100-A-C', '1-200-A-C', '1-300-A-C'];
    const entries = sinon.spy(Object, 'entries');
    const result = await analyzeVariant({
      variants,
      vcfInput: true,
      assembly: 'hg19tohg38',
      calculateInheritance: true,
      vcfRecordMap: new Map(
        variants.map((key) => [key, { genotypes: new Map([['child', '0/1']]) }])
      ),
    });
    const scans = entries.args.filter(([value]) => value?.['1-1100-A-C'] === '1-100-A-C');
    entries.restore();
    assert.equal(scans.length, 1);
    for (const annotation of result.annotationData)
      assert.notEqual(
        annotation.deducedInheritancePattern.prioritizedPattern,
        'unknown_not_processed'
      );
  });

  it('keeps finished results when one variant of a library batch is empty', async () => {
    sinon.stub(axios, 'post').callsFake(async (_url, body) => ({
      data: body.ids
        ? body.ids.map((input) => ({ A: { input, vcf_string: ['1-100-A-C'] } }))
        : body.variants.map((input) => ({ input })),
    }));
    const result = await analyzeVariant({ variants: ['1-100-A-C', ''] });
    assert.equal(result.annotationData[0].variantKey, '1-100-A-C');
    assert.match(result.annotationData[1].error, /No variant/);
    assert.equal(result.meta.recoderCalled, false);
    const recoded = await analyzeVariant({ variants: ['1-100-A-C', 'rs1'] });
    assert.equal(recoded.meta.recoderCalled, true);
  });

  it('retries transcript versions without mutating caller options', async () => {
    const recoder = sinon.stub();
    recoder.onFirstCall().resolves([{ A: { vcf_string: ['unsupported'] } }]);
    recoder.onSecondCall().resolves([{ A: { vcf_string: ['1-100-A-C'] } }]);
    const result = await processSingleVariant('NM_123.2:c.1A>C', Object.freeze({}), {
      ...dependencies,
      variantRecoder: recoder,
    });
    assert.equal(recoder.secondCall.args[0], 'NM_123:c.1A>C');
    assert.equal(result.transcriptVersionFallback.fallbackVariant, 'NM_123:c.1A>C');
    assert.equal(result.annotationData[0].variantKey, '1-100-A-C');
  });

  it('preserves both error contexts when transcript fallback fails', async () => {
    const recoder = sinon.stub();
    recoder.onFirstCall().resolves([{ A: { vcf_string: ['unsupported'] } }]);
    recoder.onSecondCall().rejects(new Error('fallback unavailable'));
    await assert.rejects(
      processSingleVariant(
        'NM_123.2:c.1A>C',
        {},
        {
          ...dependencies,
          variantRecoder: recoder,
        }
      ),
      /Original error:.*Fallback error: fallback unavailable/
    );
  });

  it('returns errors for invalid coordinate spans while preserving the other results', async () => {
    const result = await processBatchVariants(['1:200-100:DEL', '1-100-A-C', ''], {}, dependencies);
    assert.match(result.annotationData[0].error, /span/);
    assert.equal(result.annotationData[1].variantKey, '1-100-A-C');
    assert.match(result.annotationData[2].error, /No variant/);
  });

  it('orders the alleles of one input the same way every time', () => {
    const { recodedVariants } = require('../src/core/input');
    const alleles = { T: { vcf_string: ['1-9-A-T'] }, C: { vcf_string: ['1-9-A-C'] } };
    assert.deepEqual(
      recodedVariants(alleles, 'rs1').map(({ standardKey, allele }) => [standardKey, allele]),
      [
        ['1-9-A-C', 'C'],
        ['1-9-A-T', 'T'],
      ]
    );
  });
  it('sends rsIDs, HGVS and SPDI to the recoder in separate requests', async () => {
    // Ensembl reads a whole POST in the format of its first ID, which moved HGVS to another gene.
    const recoder = sinon
      .stub()
      .callsFake(async (ids) =>
        ids.map((input) => ({ A: { input, vcf_string: ['1-100-A-C', 'LRG_1-5-A-C'] } }))
      );
    const variants = ['rs1', 'NM_1.1:c.1A>C', 'rs2', 'NC_1.1:9:A:C'];
    const result = await processBatchVariants(
      variants,
      {},
      {
        variantRecoderPost: recoder,
        vepRegionsAnnotation: async (ids) => ids.map((input) => ({ input })),
      }
    );
    assert.deepEqual(
      recoder.args.map(([ids]) => ids),
      [['rs1', 'rs2'], ['NM_1.1:c.1A>C'], ['NC_1.1:9:A:C']]
    );
    // One result per allele: the LRG copy of the same allele is dropped.
    assert.deepEqual(
      result.annotationData.map(({ originalInput, variantKey }) => [originalInput, variantKey]),
      variants.map((variant) => [variant, '1-100-A-C'])
    );
  });
  it('annotates distinct recoder alleles once and keeps their association', async () => {
    const result = await processBatchVariants(
      ['rs1'],
      {},
      {
        ...dependencies,
        variantRecoderPost: async () => [
          {
            A: { input: 'rs1', vcf_string: ['1-100-A-C', '1-100-A-C'] },
            G: { input: 'rs1', vcf_string: ['1-100-A-G'] },
          },
        ],
      }
    );
    assert.deepEqual(
      result.annotationData.map((entry) => entry.variantKey),
      ['1-100-A-C', '1-100-A-G']
    );
    assert.deepEqual(
      result.annotationData.map((entry) => entry.allele),
      ['A', 'G']
    );
  });

  it('normalizes supported CNV types in single requests', async () => {
    for (const [variant, expected] of [
      ['chr1:100-200:DUP', '1 100 200 duplication 1'],
      ['1:100-200:INV', '1 100 200 CNV 1'],
    ]) {
      const result = await processSingleVariant(variant, {}, dependencies);
      assert.equal(result.annotationData[0].input, expected);
    }
  });

  it('validates response shapes and conflicting nested identities', () => {
    assert.throws(() => alignResponses({}, ['a']), /array/);
    assert.throws(() => alignResponses([null], ['a']), /objects/);
    assert.throws(
      () => alignResponses([{ A: { input: 'a' }, C: { input: 'b' } }], ['a'], true),
      /conflicting/
    );
    assert.deepEqual(
      alignResponses([{ input: 'a' }, { input: 'a' }], ['a', 'a']).map((entry) => entry.input),
      ['a', 'a']
    );
  });

  it('validates recoder payloads without coercing invalid VCF values', () => {
    const { recodedVariants } = require('../src/core/input');
    for (const value of [null, [], {}, { A: {} }, { A: { vcf_string: [null, {}, 7] } }]) {
      assert.throws(() => recodedVariants(value, 'rs1'), /Variant Recoder|No valid/);
    }
    assert.equal(
      recodedVariants({ vcf_string: ['chr1:100:A:C'] }, 'rs1')[0].vcfString,
      '1-100-A-C'
    );
  });

  it('records failed and errored liftover outcomes explicitly', async () => {
    const transport = sinon.stub(axios, 'get');
    transport.onFirstCall().resolves({ data: { mappings: [] } });
    transport.onSecondCall().rejects(new Error('network unavailable'));
    const result = await performLiftover(['1-100-A-C', '1-101-A-C']);
    assert.equal(result.liftoverMeta['1-100-A-C'].status, 'failed');
    assert.equal(result.liftoverMeta['1-101-A-C'].status, 'error');
    assert.deepEqual(result.liftedVariants, []);
  });

  it('rejects target-key collisions rather than assigning the second original record to the first', async () => {
    sinon.stub(axios, 'get').callsFake(async (url) => {
      if (!url.includes('/map/')) return { data: { seq: 'A' } };
      const position = Number(url.match(/1:(\d+)-/)[1]);
      return {
        data: {
          mappings: [
            {
              original: { seq_region_name: '1', start: position, end: position },
              mapped: { seq_region_name: '2', start: 200, end: 200, strand: 1 },
            },
          ],
        },
      };
    });
    const result = await performLiftover(['1-100-A-C', '1-101-A-C']);
    assert.deepEqual(result.liftedVariants, ['2-200-A-C']);
    assert.equal(result.originalToLiftedMap['2-200-A-C'], '1-100-A-C');
    assert.notEqual(result.liftoverMeta['1-101-A-C'].status, 'success');
    assert.match(result.liftoverMeta['1-101-A-C'].message, /same target identity/);
  });

  it('deduplicates repeated liftover variants and supports bounded concurrency', async () => {
    const clock = sinon.useFakeTimers();
    let active = 0;
    let peak = 0;
    const get = sinon.stub(axios, 'get').callsFake(async (url) => {
      if (url.includes('/map/')) {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => {
          setTimeout(resolve, 150);
        });
        active--;
        const pos = Number(url.match(/1:(\d+)-/)[1]);
        return {
          data: {
            mappings: [
              {
                original: { seq_region_name: '1', start: pos, end: pos, strand: 1 },
                mapped: { seq_region_name: '1', start: pos + 1000, end: pos + 1000, strand: 1 },
              },
            ],
          },
        };
      }
      return { data: { seq: 'A' } };
    });
    const post = sinon.stub(axios, 'post').callsFake(async (url, body) => ({
      data: body.regions.map((query) => ({ query, seq: 'A' })),
    }));
    const pendingResult = performLiftover(['1-100-A-C', '1-100-A-C', '1-200-A-C'], false, {
      postConcurrency: 2,
    });
    await clock.runAllAsync();
    const result = await pendingResult;
    assert.deepEqual(result.liftedVariants, ['1-1100-A-C', '1-1100-A-C', '1-1200-A-C']);
    // 2 unique /map GETs + 1 batched POST /sequence/region/human for both target refs (not 6 GETs!)
    assert.equal(get.callCount, 2);
    assert.equal(post.callCount, 1);
    assert.equal(peak, 2);
  });

  it('deduplicates VCF VEP inputs and protects VCF identity fields from response overwrite', async () => {
    const sent = [];
    sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      sent.push(body.variants);
      return {
        data: body.variants.map((input) => ({
          input,
          originalInput: 'forged',
          variantKey: 'forged',
          inputFormat: 'forged',
          transcript_consequences: [],
        })),
      };
    });
    const result = await analyzeVariant({
      vcfInput: true,
      variants: ['1-100-G-<INS>-100-300', '1-100-G-<INS>-100-500'],
    });
    assert.deepEqual(sent, [['1 100 . G <INS> . . SVTYPE=INS;END=100']]);
    assert.equal(result.annotationData.length, 2);
    assert.equal(result.annotationData[0].variantKey, '1-100-G-<INS>-100-300');
    assert.equal(result.annotationData[1].variantKey, '1-100-G-<INS>-100-500');
    assert.equal(result.annotationData[0].originalInput, '1-100-G-<INS>-100-300');
    assert.equal(result.annotationData[0].inputFormat, 'VCF');
  });

  it('classifies MT CNVs and accession-prefixed SPDI correctly, and parses hyphenated VCF contigs', () => {
    const { detectInputFormat, formatVcfKey, vcfVariantKey } = require('../src/core/input');
    assert.equal(detectInputFormat('MT:100-200:DEL'), 'CNV');
    assert.equal(detectInputFormat('chrMT:100-200:DUP'), 'CNV');
    for (const spdi of ['NC_000001:12345:A:G', 'CM000663.2:12345:A:G', 'LRG_1:100:A:G']) {
      assert.equal(detectInputFormat(spdi), 'HGVS', spdi);
    }
    assert.equal(formatVcfKey('contig-1-ABC-500-G-T'), 'contig-1-ABC 500 . G T . . .');
    assert.equal(
      vcfVariantKey({ CHROM: '1', POS: 100, REF: 'G', ALT: ['<INS>'], INFO: { SVLEN: 300.5 } }, 0),
      '1-100-G-<INS>-100'
    );
  });

  it('applies RefSeq transcript-version fallback on HTTP 400 and in batch mode, and merges VEP calls', async () => {
    const singleRecoder = sinon.stub();
    singleRecoder
      .onFirstCall()
      .rejects(Object.assign(new Error('bad request'), { response: { status: 400 } }));
    singleRecoder.onSecondCall().resolves([{ A: { vcf_string: ['1-100-A-C'] } }]);
    const single = await processSingleVariant(
      'NM_123.2:c.1A>C',
      {},
      {
        ...dependencies,
        variantRecoder: singleRecoder,
      }
    );
    assert.equal(single.transcriptVersionFallback.fallbackVariant, 'NM_123:c.1A>C');
    assert.equal(single.annotationData[0].variantKey, '1-100-A-C');

    const batchRecoder = sinon.stub();
    batchRecoder.onFirstCall().resolves([{ input: 'NM_123.2:c.1A>C', error: 'Unable to parse' }]);
    batchRecoder
      .onSecondCall()
      .resolves([{ A: { input: 'NM_123:c.1A>C', vcf_string: ['1-100-A-C'] } }]);
    const vepCalls = [];
    const batch = await processBatchVariants(
      ['NM_123.2:c.1A>C', '1-200-A-G', '1:500-600:DEL'],
      {},
      {
        variantRecoderPost: batchRecoder,
        vepRegionsAnnotation: async (inputs) => {
          vepCalls.push(inputs);
          return inputs.map((input) => ({ input }));
        },
      }
    );
    assert.equal(batchRecoder.callCount, 2);
    // VCF + recoded HGVS share one 8-column VCF POST; 5-column CNV uses its own POST.
    assert.equal(vepCalls.length, 2);
    assert.deepEqual(vepCalls[0], ['1 200 . A G . . .', '1 100 . A C . . .']);
    assert.deepEqual(vepCalls[1], ['1 500 600 deletion 1']);
    assert.equal(batch.annotationData.length, 3);
    assert.equal(batch.annotationData[0].variantKey, '1-100-A-C');
    assert.equal(batch.annotationData[0].originalInput, 'NM_123.2:c.1A>C');
    assert.equal(Object.hasOwn(batch.annotationData[0], 'vcfInfo'), false);
    assert.equal(Object.hasOwn(batch.annotationData[1], 'vcfInfo'), false);
    assert.deepEqual(batch.annotationData[2].vcfInfo, { END: 600, SVTYPE: 'DEL' });
  });

  it('honors ENSEMBL_BASE_URL in library analyzeVariant when assembly is omitted and handles jsonPieces with pickOutput', async () => {
    const previous = process.env.ENSEMBL_BASE_URL;
    process.env.ENSEMBL_BASE_URL = 'https://mirror.example.test';
    try {
      const post = sinon.stub(axios, 'post').resolves({
        data: [
          {
            input: '1 100 . A C . . .',
            transcript_consequences: [{ transcript_id: 'T1', pick: 1 }, { transcript_id: 'T2' }],
          },
        ],
      });
      const result = await analyzeVariant({
        variant: '1-100-A-C',
        output: 'JSON',
        pickOutput: true,
        jsonPieces: true,
      });
      assert.match(post.firstCall.args[0], /^https:\/\/mirror\.example\.test\//);
      assert.equal(result.annotationData[0].transcript_consequences.length, 1);
    } finally {
      if (previous === undefined) delete process.env.ENSEMBL_BASE_URL;
      else process.env.ENSEMBL_BASE_URL = previous;
    }
  });

  it('propagates caller AbortSignal cancellation in performLiftover across all three phases', async () => {
    const cancelReason = new Error('user cancelled liftover');
    const makeCancelErr = () =>
      Object.assign(new Error('canceled'), { name: 'AbortError', code: 'ERR_CANCELED' });

    // Phase 1: /map GET aborted on the only variant
    const ac1 = new AbortController();
    sinon.stub(axios, 'get').callsFake(async () => {
      ac1.abort(cancelReason);
      throw makeCancelErr();
    });
    await assert.rejects(
      performLiftover(['1-100-A-C'], false, { signal: ac1.signal }),
      /user cancelled liftover/
    );
    sinon.restore();

    // Phase 2: batched POST /sequence/region/human aborted
    const ac2 = new AbortController();
    sinon.stub(axios, 'get').callsFake(async (url) => {
      const pos = Number(url.match(/1:(\d+)-/)[1]);
      return {
        data: {
          mappings: [
            {
              original: { seq_region_name: '1', start: pos, end: pos, strand: 1 },
              mapped: { seq_region_name: '2', start: pos + 100, end: pos + 100, strand: 1 },
            },
          ],
        },
      };
    });
    sinon.stub(axios, 'post').callsFake(async () => {
      ac2.abort(cancelReason);
      throw makeCancelErr();
    });
    await assert.rejects(
      performLiftover(['1-100-A-C', '1-200-A-C'], false, { signal: ac2.signal }),
      /user cancelled liftover/
    );
    sinon.restore();

    // Phase 3: indel normalization GET /sequence/region/human aborted
    const ac3 = new AbortController();
    sinon.stub(axios, 'get').callsFake(async (url) => {
      if (url.includes('/map/')) {
        return {
          data: {
            mappings: [
              {
                original: { seq_region_name: '1', start: 100, end: 102, strand: 1 },
                mapped: { seq_region_name: '2', start: 200, end: 202, strand: -1 },
              },
            ],
          },
        };
      }
      if (url.includes('200..202')) return { data: { seq: 'CAT' } };
      ac3.abort(cancelReason);
      throw makeCancelErr();
    });
    await assert.rejects(
      performLiftover(['1-100-ATG-A'], false, { signal: ac3.signal }),
      /user cancelled liftover/
    );
  });

  it('paces Phase 1 /map GETs at liftoverMapConcurrency <= 4 with postConcurrency: 1 and parity', async () => {
    const { resetOriginScheduler } = require('../src/apiHelper');
    const { minIntervalMs } = require('../config/apiConfig.json').requests;
    resetOriginScheduler();
    const clock = sinon.useFakeTimers();
    const variants = Array.from({ length: 6 }, (_, i) => `1-${100 + i * 10}-A-C`);
    let active = 0;
    let peak = 0;
    const starts = [];
    sinon.stub(axios, 'get').callsFake(async (url) => {
      if (!url.includes('/map/')) return { data: { seq: 'A' }, headers: {} };
      starts.push(Date.now());
      peak = Math.max(peak, ++active);
      const pos = Number(url.match(/1:(\d+)-/)[1]);
      await new Promise((r) => {
        setTimeout(r, (200 - pos) * 2 + 500);
      });
      active--;
      const m = { seq_region_name: '1', start: pos + 1000, end: pos + 1000, strand: 1 };
      return { data: { mappings: [{ original: { ...m, start: pos, end: pos }, mapped: m }] } };
    });
    sinon.stub(axios, 'post').callsFake(async (_u, b) => ({
      data: b.regions.map((q) => ({ query: q, seq: 'A' })),
    }));
    const p4 = performLiftover(variants, false, { postConcurrency: 1 });
    await clock.runAllAsync();
    const res4 = await p4;
    assert.equal(peak, 4);
    for (let i = 1; i < 4; i++) assert(starts[i] - starts[i - 1] >= minIntervalMs);
    resetOriginScheduler();
    const p1 = performLiftover(variants, false, { postConcurrency: 1, liftoverMapConcurrency: 1 });
    await clock.runAllAsync();
    assert.deepEqual(res4, await p1);
    resetOriginScheduler();
  });
});
