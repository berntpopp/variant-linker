'use strict';
const assert = require('node:assert/strict');
const sinon = require('sinon');
const axios = require('axios');
const assembly = require('../src/assemblyConverter');
const { fetchApi } = require('../src/apiHelper');

function mapping(ref = 'A', strand = -1) {
  return {
    original: { seq_region_name: '1', start: 100, end: 99 + ref.length, strand: 1 },
    mapped: { seq_region_name: '2', start: 200, end: 199 + ref.length, strand },
  };
}

describe('Validated liftover contracts', () => {
  afterEach(() => sinon.restore());
  it('maps the entire REF span', () => {
    assert.equal(
      assembly.constructRegionString(assembly.parseVcfVariant('1-100-ATG-A')),
      '1:100-102'
    );
  });
  it('never alters environment during an overlapping default request', async () => {
    const original = process.env.ENSEMBL_BASE_URL;
    let release;
    const stub = sinon.stub(axios, 'get').callsFake(async (url) => {
      if (url.includes('/map/'))
        return new Promise((resolve) => {
          release = () => resolve({ data: { mappings: [] } });
        });
      return { data: { url } };
    });
    const pending = assembly.liftOverCoordinates('1:100-100');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    try {
      assert.equal(process.env.ENSEMBL_BASE_URL, original);
      const other = await fetchApi('/default');
      assert.equal(new URL(other.url).origin, 'https://rest.ensembl.org');
    } finally {
      release();
      await pending;
    }
    assert.match(stub.firstCall.args[0], /grch37/);
  });
  it('validates target reference and returns linked identities', async () => {
    sinon.stub(axios, 'get').callsFake(async (url) => ({
      data: url.includes('/map/') ? { mappings: [mapping()] } : { seq: 'T' },
    }));
    const result = await assembly.liftOverVariant('1-100-A-C');
    assert.equal(result.variant, '2-200-T-G');
    assert.equal(result.originalKey, '1-100-A-C');
    assert.equal(result.liftedKey, result.variant);
    assert.equal(result.targetAssembly, 'GRCh38');
  });
  it('rejects ambiguous mappings before obtaining target sequence', async () => {
    const transport = sinon
      .stub(axios, 'get')
      .resolves({ data: { mappings: [mapping(), mapping()] } });
    await assert.rejects(assembly.liftOverVariant('1-100-A-C'), /ambiguous/i);
    assert.equal(transport.callCount, 1);
  });
  it('rejects discontinuous and incomplete spans', async () => {
    sinon.stub(axios, 'get').resolves({ data: { mappings: [mapping()] } });
    await assert.rejects(assembly.liftOverVariant('1-100-ATG-A'), /span|incomplete/i);
  });
  it('rejects target reference disagreement', async () => {
    sinon.stub(axios, 'get').callsFake(async (url) => ({
      data: url.includes('/map/') ? { mappings: [mapping()] } : { seq: 'A' },
    }));
    await assert.rejects(assembly.liftOverVariant('1-100-A-C'), /reference.*mismatch/i);
  });
  it('reanchors negative strand deletions with validated preceding target sequence', async () => {
    const transport = sinon.stub(axios, 'get').callsFake(async (url) => {
      if (url.includes('/map/')) return { data: { mappings: [mapping('ATG')] } };
      return { data: { seq: url.includes('200..202') ? 'CAT' : 'G' } };
    });
    const result = await assembly.liftOverVariant('1-100-ATG-A');
    assert.equal(result.variant, '2-199-GCA-G');
    assert(transport.getCalls().some((call) => call.args[0].includes('100-102')));
  });

  it('rejects path traversal and query or fragment characters in VCF contigs and liftover regions', async () => {
    const transport = sinon.stub(axios, 'get').resolves({ data: { mappings: [] } });
    for (const bad of [
      '1/../../../info/ping?a=1-100-A-C',
      '1#frag-100-A-C',
      '..-100-A-C',
      '1?x=1-100-A-C',
    ]) {
      assert.equal(assembly.parseVcfVariant(bad), null, bad);
    }
    for (const badRegion of ['../info/ping:1-1', '1?x=1:1-1', '1#frag:1-1']) {
      await assert.rejects(assembly.liftOverCoordinates(badRegion), /region|invalid/i);
    }
    assert.equal(transport.callCount, 0);
  });

  it('fetches 64bp windows instead of 1bp per request when normalizing homopolymer indels', async () => {
    let seqCalls = 0;
    const reference = 'G' + 'A'.repeat(200); // 1-based positions 1..201: pos 1='G', pos 2..201='A'
    sinon.stub(axios, 'get').callsFake(async (url) => {
      if (url.includes('/map/')) {
        return {
          data: {
            mappings: [
              {
                original: { seq_region_name: '1', start: 100, end: 101, strand: 1 },
                mapped: { seq_region_name: '2', start: 120, end: 121, strand: -1 },
              },
            ],
          },
        };
      }
      seqCalls++;
      const [, start, end] = url.match(/(\d+)\.\.(\d+)/);
      return { data: { seq: reference.slice(Number(start) - 1, Number(end)) } };
    });
    // GRCh37 1-100-TT-T -> reverse complement on GRCh38 is AA->A at pos 120..121, shifts left to pos 1 ('GA'->'G')
    const result = await assembly.liftOverVariant('1-100-TT-T');
    assert.equal(result.variant, '2-1-GA-G');
    // 1 initial targetRef + 1 first base + 2 64bp windows = 4 sequence calls (instead of 120!)
    assert(seqCalls <= 5, `Expected windowed sequence fetches, got ${seqCalls}`);
  });
});
