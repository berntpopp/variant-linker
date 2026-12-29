'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const zlib = require('node:zlib');

const { openInputStream, readTextMaybeGzip } = require('../src/utils/gunzipStream');
const { iterateVcfRecords, readVariantsFromVcf } = require('../src/vcfReader');
const { parseBedFile, parseGeneListFile, parseJsonGeneFile } = require('../src/featureParser');
const { readPedigree } = require('../src/pedReader');
const { readVariantsFromFile } = require('../src/cli/helpers');

const BGZF_EOF = Buffer.from('1f8b08040000000000ff0600424302001b0003000000000000000000', 'hex');

/**
 * Build a single RFC 1952 + SAM/BGZF compliant block with BC extra subfield.
 * @param {Buffer} payload
 * @returns {Buffer}
 */
function encodeBgzfBlock(payload) {
  const deflated = zlib.deflateRawSync(payload);
  const bsize = 18 + deflated.length + 8 - 1;
  const header = Buffer.alloc(18);
  header[0] = 0x1f;
  header[1] = 0x8b;
  header[2] = 0x08;
  header[3] = 0x04; // FEXTRA
  header[8] = 0x00;
  header[9] = 0xff;
  header.writeUInt16LE(6, 10); // XLEN = 6
  header[12] = 0x42; // 'B'
  header[13] = 0x43; // 'C'
  header.writeUInt16LE(2, 14); // SLEN = 2
  header.writeUInt16LE(bsize, 16); // BSIZE

  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(zlib.crc32(payload) >>> 0, 0);
  trailer.writeUInt32LE(payload.length >>> 0, 4);
  return Buffer.concat([header, deflated, trailer]);
}

/**
 * Build a multi-member BGZF buffer from an array of UTF-8 text chunks.
 * @param {string[]} parts
 * @param {boolean} [includeEof=true]
 * @returns {Buffer}
 */
function buildBgzf(parts, includeEof = true) {
  const blocks = parts.map((p) => encodeBgzfBlock(Buffer.from(p, 'utf8')));
  if (includeEof) blocks.push(BGZF_EOF);
  return Buffer.concat(blocks);
}

const SAMPLE_VCF_HEADER = [
  '##fileformat=VCFv4.2',
  '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
].join('\n');

const SAMPLE_VCF_BODY_1 = '1\t100\trs1\tA\tG\t50\tPASS\t.\tGT\t0/1\n';
const SAMPLE_VCF_BODY_2 = '2\t200\trs2\tC\tT,A\t60\tPASS\t.\tGT\t1/2\n';
const SAMPLE_VCF_TEXT = `${SAMPLE_VCF_HEADER}\n${SAMPLE_VCF_BODY_1}${SAMPLE_VCF_BODY_2}`;

describe('Compressed input (.gz / BGZF) and bounded readers', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-compressed-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('produces identical VCF records across plain, gzip, and multi-member BGZF', async () => {
    const plainPath = path.join(dir, 'sample.vcf');
    const gzPath = path.join(dir, 'sample.vcf.gz');
    const bgzfPath = path.join(dir, 'sample.bgzf.vcf.gz');

    fs.writeFileSync(plainPath, SAMPLE_VCF_TEXT, 'utf8');
    fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(SAMPLE_VCF_TEXT, 'utf8')));
    fs.writeFileSync(
      bgzfPath,
      buildBgzf([`${SAMPLE_VCF_HEADER}\n`, SAMPLE_VCF_BODY_1, SAMPLE_VCF_BODY_2], true)
    );

    const plainMat = await readVariantsFromVcf(plainPath);
    const gzMat = await readVariantsFromVcf(gzPath);
    const bgzfMat = await readVariantsFromVcf(bgzfPath);

    assert.deepEqual(gzMat.variantsToProcess, plainMat.variantsToProcess);
    assert.deepEqual(bgzfMat.variantsToProcess, plainMat.variantsToProcess);
    assert.deepEqual(gzMat.headerLines, plainMat.headerLines);
    assert.deepEqual(bgzfMat.headerLines, plainMat.headerLines);
    assert.deepEqual(gzMat.samples, plainMat.samples);
    assert.deepEqual(bgzfMat.samples, plainMat.samples);
    for (const key of plainMat.variantsToProcess) {
      assert.deepEqual(
        [...gzMat.vcfRecordMap.get(key).genotypes],
        [...plainMat.vcfRecordMap.get(key).genotypes]
      );
      assert.deepEqual(
        [...bgzfMat.vcfRecordMap.get(key).genotypes],
        [...plainMat.vcfRecordMap.get(key).genotypes]
      );
    }

    const collect = async (file) => {
      const rows = [];
      for await (const rec of iterateVcfRecords(file)) {
        rows.push(rec.entries.map((e) => e.key));
      }
      return rows;
    };
    assert.deepEqual(await collect(gzPath), await collect(plainPath));
    assert.deepEqual(await collect(bgzfPath), await collect(plainPath));
  });

  it('rejects BGZF truncated at a block boundary (missing 28-byte EOF marker)', async () => {
    const truncatedVcf = path.join(dir, 'truncated.vcf.gz');
    fs.writeFileSync(truncatedVcf, buildBgzf([`${SAMPLE_VCF_HEADER}\n`, SAMPLE_VCF_BODY_1], false));

    await assert.rejects(async () => {
      for await (const rec of iterateVcfRecords(truncatedVcf)) void rec;
    }, /BGZF|EOF|truncat/i);

    await assert.rejects(readVariantsFromVcf(truncatedVcf), /BGZF|EOF|truncat/i);

    const truncatedBed = path.join(dir, 'truncated.bed.gz');
    fs.writeFileSync(truncatedBed, buildBgzf(['chr1\t10\t20\treg1\n'], false));
    await assert.rejects(parseBedFile(truncatedBed), /BGZF|EOF|truncat/i);
  });

  it('rejects mid-block truncation and corrupt CRC gzip streams', async () => {
    const gz = zlib.gzipSync(Buffer.from(SAMPLE_VCF_TEXT, 'utf8'));
    const corrupt = Buffer.from(gz);
    // Flip a byte in the CRC32 trailer
    corrupt[corrupt.length - 6] ^= 0xff;
    const corruptPath = path.join(dir, 'corrupt.vcf.gz');
    fs.writeFileSync(corruptPath, corrupt);

    await assert.rejects(async () => {
      for await (const rec of iterateVcfRecords(corruptPath)) void rec;
    }, /Error parsing VCF file/);

    const truncatedMid = path.join(dir, 'midcut.vcf.gz');
    fs.writeFileSync(truncatedMid, gz.subarray(0, gz.length - 10));
    await assert.rejects(readVariantsFromVcf(truncatedMid), /Error parsing VCF file/);
  });

  it('supports single-stream PassThrough (1-byte chunks) and POSIX FIFO inputs', async () => {
    const gzBuf = zlib.gzipSync(Buffer.from(SAMPLE_VCF_TEXT, 'utf8'));
    const pt = new PassThrough();
    // Feed 1 byte at a time to exercise multi-chunk magic peek
    queueMicrotask(() => {
      for (let i = 0; i < gzBuf.length; i++) {
        pt.write(gzBuf.subarray(i, i + 1));
      }
      pt.end();
    });

    const outStream = await openInputStream(pt);
    const chunks = [];
    for await (const c of outStream) chunks.push(Buffer.from(c));
    assert.equal(Buffer.concat(chunks).toString('utf8'), SAMPLE_VCF_TEXT);

    if (process.platform !== 'win32') {
      const fifoPath = path.join(dir, 'pipe.vcf.gz');
      execFileSync('mkfifo', [fifoPath]);
      const writer = fs.createWriteStream(fifoPath);
      const readerPromise = (async () => {
        const keys = [];
        for await (const rec of iterateVcfRecords(fifoPath)) {
          keys.push(...rec.entries.map((e) => e.key));
        }
        return keys;
      })();
      writer.end(gzBuf);
      const keys = await readerPromise;
      assert.deepEqual(keys, ['1-100-A-G', '2-200-C-T', '2-200-C-A']);
    }
  });

  it('reads CRLF .bed.gz, .txt.gz gene list, .json.gz, .ped.gz, and .gz variants file', async () => {
    const bedPath = path.join(dir, 'regions.bed.gz');
    fs.writeFileSync(
      bedPath,
      zlib.gzipSync(Buffer.from('chr1\t100\t200\tregA\r\nchr2\t300\t400\tregB\r\n', 'utf8'))
    );
    const regions = await parseBedFile(bedPath);
    assert.equal(regions.length, 2);
    assert.equal(regions[0].name, 'regA');
    assert.equal(regions[1].name, 'regB');

    const geneListPath = path.join(dir, 'genes.txt.gz');
    fs.writeFileSync(geneListPath, zlib.gzipSync(Buffer.from('BRCA1\r\nTP53\r\n', 'utf8')));
    const genes = await parseGeneListFile(geneListPath);
    assert.deepEqual(
      genes.map((g) => g.identifier),
      ['BRCA1', 'TP53']
    );

    const jsonGenesPath = path.join(dir, 'genes.json.gz');
    fs.writeFileSync(
      jsonGenesPath,
      zlib.gzipSync(Buffer.from(JSON.stringify([{ symbol: 'BRCA2' }]), 'utf8'))
    );
    const jsonGenes = await parseJsonGeneFile(jsonGenesPath, { identifier: 'symbol' });
    assert.equal(jsonGenes[0].identifier, 'BRCA2');

    const pedPath = path.join(dir, 'family.ped.gz');
    fs.writeFileSync(
      pedPath,
      zlib.gzipSync(Buffer.from('FAM1\tCHILD\tDAD\tMOM\t1\t2\r\n', 'utf8'))
    );
    const ped = await readPedigree(pedPath);
    assert.equal(ped.get('CHILD').fatherId, 'DAD');

    const variantsPath = path.join(dir, 'variants.txt.gz');
    fs.writeFileSync(
      variantsPath,
      zlib.gzipSync(Buffer.from('# comment\r\nrs123\r\n1-100-A-G\r\n', 'utf8'))
    );
    assert.deepEqual(readVariantsFromFile(variantsPath), ['rs123', '1-100-A-G']);
  });

  it('rejects zip-bomb / oversized decompressed inputs with byte cap', async () => {
    // 1 MiB of zeros compresses to ~1 KiB
    const bombPayload = Buffer.alloc(1024 * 1024, 'A');
    const bombPath = path.join(dir, 'bomb.txt.gz');
    fs.writeFileSync(bombPath, zlib.gzipSync(bombPayload));

    await assert.rejects(
      readTextMaybeGzip(bombPath, { maxOutputLength: 4096 }),
      /larger than|maxOutputLength|limit|exceed/i
    );

    const bigPlainPath = path.join(dir, 'big.txt');
    fs.writeFileSync(bigPlainPath, 'A'.repeat(5000), 'utf8');
    await assert.rejects(
      readTextMaybeGzip(bigPlainPath, { maxOutputLength: 4096 }),
      /maxOutputLength|limit|exceed/i
    );

    const bigVcfPath = path.join(dir, 'big.vcf.gz');
    const manyLines = `${SAMPLE_VCF_HEADER}\n${SAMPLE_VCF_BODY_1.repeat(200)}`;
    fs.writeFileSync(bigVcfPath, zlib.gzipSync(Buffer.from(manyLines, 'utf8')));

    await assert.rejects(
      readVariantsFromVcf(bigVcfPath, { maxDecompressedInputBytes: 512 }),
      /--stream/
    );
  });

  it('supports parseGenotypes: false in iterateVcfRecords while keeping default true', async () => {
    const vcfPath = path.join(dir, 'gt.vcf');
    fs.writeFileSync(vcfPath, SAMPLE_VCF_TEXT, 'utf8');

    const defaultEntries = [];
    for await (const rec of iterateVcfRecords(vcfPath)) {
      defaultEntries.push(...rec.entries);
    }
    assert.equal(defaultEntries[0].genotypes.get('S1'), '0/1');
    assert.equal(defaultEntries[0].originalGenotypes.get('S1'), '0/1');

    const skippedEntries = [];
    for await (const rec of iterateVcfRecords(vcfPath, { parseGenotypes: false })) {
      skippedEntries.push(...rec.entries);
    }
    assert.ok(skippedEntries[0].genotypes instanceof Map);
    assert.ok(skippedEntries[0].originalGenotypes instanceof Map);
    assert.equal(skippedEntries[0].genotypes.size, 0);
    assert.equal(skippedEntries[0].originalGenotypes.size, 0);
  });
});
