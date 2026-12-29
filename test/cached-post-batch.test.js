'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sinon = require('sinon');
const axios = require('axios');
const cache = require('../src/cache');
const vepRegionsAnnotation = require('../src/vepRegionsAnnotation');
const variantRecoderPost = require('../src/variantRecoderPost');
const { alignResponses } = require('../src/core/responseMatching');

describe('Per-variant cached POST batch hydration', () => {
  let tempDir;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vl-cached-post-'));
    await cache.clearCacheAsync();
  });

  afterEach(async () => {
    sinon.restore();
    await cache.clearCacheAsync();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('POSTs only the 1 changed variant out of 200 on the second cached VEP run and preserves order', async () => {
    const firstBatch = Array.from({ length: 200 }, (_, i) => `1 ${1000 + i} . A G . . .`);
    const secondBatch = [...firstBatch];
    secondBatch[123] = '1 999999 . C T . . .';

    const postedBodies = [];
    sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      postedBodies.push([...body.variants]);
      return {
        status: 200,
        headers: {},
        data: body.variants.map((input) => ({
          input,
          seq_region_name: '1',
          transcript_consequences: [],
        })),
      };
    });

    const run1 = await vepRegionsAnnotation(firstBatch, {}, true, null, { cacheDir: tempDir });
    assert.equal(run1.length, 200);
    assert.equal(postedBodies.length, 1);
    assert.equal(postedBodies[0].length, 200);

    // Second run with a fresh run-scoped cacheDir manager (reads from disk L2)
    const run2 = await vepRegionsAnnotation(secondBatch, {}, true, null, { cacheDir: tempDir });
    assert.equal(run2.length, 200);
    assert.deepEqual(
      run2.map((entry) => entry.input),
      secondBatch
    );
    assert.equal(postedBodies.length, 2);
    assert.deepEqual(postedBodies[1], ['1 999999 . C T . . .']);

    // Default singleton was not mutated to enable persistent cache
    assert.equal(cache.getCacheManager().persistentCache, null);
  });

  it('partitions mixed rsID + HGVS direct variantRecoderPost calls before POSTing so coordinates cannot be poisoned', async () => {
    const postedBodies = [];
    sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      postedBodies.push([...body.ids]);
      // Simulate Ensembl's wire-format sensitivity: if a single POST mixes rsID and HGVS,
      // return poisoned wrong coordinates for the HGVS entry.
      const hasRsId = body.ids.some((id) => !id.includes(':'));
      const hasHgvs = body.ids.some((id) => id.includes(':'));
      return {
        status: 200,
        headers: {},
        data: body.ids.map((id) => ({
          A: {
            input: id,
            vcf_string: [hasRsId && hasHgvs && id.includes(':') ? '99-999-A-T' : '1-100-A-T'],
          },
        })),
      };
    });

    const mixed = ['rs123', 'NM_000059.4:c.5946del', 'rs456'];
    const result = await variantRecoderPost(mixed, {}, true, null, { cacheDir: tempDir });

    assert.equal(result.length, 3);
    assert.equal(postedBodies.length, 2);
    assert.deepEqual(postedBodies[0], ['rs123', 'rs456']);
    assert.deepEqual(postedBodies[1], ['NM_000059.4:c.5946del']);
    assert.deepEqual(result[1].A.vcf_string, ['1-100-A-T']);

    // Second call hits cache with zero new POSTs and preserves exact order
    const cached = await variantRecoderPost(mixed, {}, true, null, { cacheDir: tempDir });
    assert.equal(postedBodies.length, 2);
    assert.equal(cached.length, 3);
    assert.deepEqual(cached[1].A.vcf_string, ['1-100-A-T']);
  });

  it('handles omitted VEP items, never caches errors or missing/duplicate echoes, and aligns partial hits cleanly', async () => {
    const v1 = '1 100 . A G . . .';
    const v2 = '1 200 . A G . . .';
    const v3 = '1 300 . A G . . .';
    const v4 = '1 400 . A G . . .';
    const v5 = '1 500 . A G . . .';
    const postedBodies = [];

    sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      postedBodies.push([...body.variants]);
      if (postedBodies.length === 1) {
        // Return v1..v4, omit v5 (unmapped)
        return {
          status: 200,
          headers: {},
          data: [v1, v2, v3, v4].map((input) => ({ input, transcript_consequences: [] })),
        };
      }
      // Second call: only v5 should be posted; now it resolves with echoed identity
      return {
        status: 200,
        headers: {},
        data: [{ input: v5, transcript_consequences: [] }],
      };
    });

    const first = await vepRegionsAnnotation([v1, v2, v3, v4, v5], {}, true, null, {
      cacheDir: tempDir,
    });
    assert.equal(first.length, 4);
    const alignedFirst = alignResponses(first, [v1, v2, v3, v4, v5]);
    assert.equal(alignedFirst[4].error, 'No annotation returned for this input');

    // Second call must POST only v5 (since v5 was omitted and never cached)
    const second = await vepRegionsAnnotation([v1, v2, v3, v4, v5], {}, true, null, {
      cacheDir: tempDir,
    });
    assert.equal(postedBodies.length, 2);
    assert.deepEqual(postedBodies[1], [v5]);
    assert.equal(second.length, 5);
    const alignedSecond = alignResponses(second, [v1, v2, v3, v4, v5]);
    assert.equal(alignedSecond[4].error, undefined);
    assert.equal(alignedSecond[4].input, v5);
  });

  it('never caches entry.error, onItemError bisection records, or duplicate echoes', async () => {
    const good = '1 100 . A G . . .';
    const bad = '1 200 . A G . . .';
    const dup = '1 300 . A G . . .';
    let calls = 0;

    sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      calls++;
      if (body.variants.includes(bad)) {
        if (body.variants.length > 1) {
          const err = new Error('Bad Request');
          err.response = { status: 400, data: { error: 'Invalid allele' } };
          throw err;
        }
        const err = new Error('Bad Request');
        err.response = { status: 400, data: { error: 'Invalid allele' } };
        throw err;
      }
      if (body.variants.includes(dup)) {
        // Return duplicate echoes for dup
        return {
          status: 200,
          headers: {},
          data: [
            { input: dup, idx: 1 },
            { input: dup, idx: 2 },
          ],
        };
      }
      return {
        status: 200,
        headers: {},
        data: body.variants.map((input) => ({ input, ok: true })),
      };
    });

    const res1 = await vepRegionsAnnotation([good, bad], {}, true, null, { cacheDir: tempDir });
    assert.equal(res1.length, 2);
    assert.equal(res1[0].ok, true);
    assert.match(res1[1].error, /Invalid allele/);

    const callsAfterFirst = calls;
    // Re-running [good, bad]: good hits cache, bad MUST be re-posted (not cached)
    const res2 = await vepRegionsAnnotation([good, bad], {}, true, null, { cacheDir: tempDir });
    assert.equal(res2.length, 2);
    assert.equal(calls, callsAfterFirst + 1);

    // Duplicate echoes must not be cached
    await vepRegionsAnnotation([dup], {}, true, null, { cacheDir: tempDir });
    const callsAfterDup = calls;
    await vepRegionsAnnotation([dup], {}, true, null, { cacheDir: tempDir });
    assert.equal(calls, callsAfterDup + 1);
  });

  it('isolates cache keys across assembly, query params, baseUrl, and species', async () => {
    const postedUrls = [];
    sinon.stub(axios, 'post').callsFake(async (url, body) => {
      postedUrls.push(url);
      const list = body.variants || body.ids;
      return {
        status: 200,
        headers: {},
        data: list.map((input) => ({ input, url })),
      };
    });

    const v = ['1 100 . A G . . .'];
    const r38 = await vepRegionsAnnotation(v, { flag_pick: '1' }, true, null, {
      assembly: 'GRCh38',
      cacheDir: tempDir,
    });
    const r37 = await vepRegionsAnnotation(v, { flag_pick: '1' }, true, null, {
      assembly: 'GRCh37',
      cacheDir: tempDir,
    });
    const rDiffQuery = await vepRegionsAnnotation(v, { CADD: '1' }, true, null, {
      assembly: 'GRCh38',
      cacheDir: tempDir,
    });
    const rDiffBase = await vepRegionsAnnotation(v, { flag_pick: '1' }, true, null, {
      assembly: 'GRCh38',
      baseUrl: 'https://mirror.example.test',
      cacheDir: tempDir,
    });
    // Repeat exact first query -> cache hit
    const r38Again = await vepRegionsAnnotation(v, { flag_pick: '1' }, true, null, {
      assembly: 'GRCh38',
      cacheDir: tempDir,
    });

    assert.equal(postedUrls.length, 4);
    assert.notEqual(r38[0].url, r37[0].url);
    assert.notEqual(r38[0].url, rDiffQuery[0].url);
    assert.notEqual(r38[0].url, rDiffBase[0].url);
    assert.equal(r38Again[0].url, r38[0].url);
  });

  it('preserves Recoder nested-echo identity by stamping .input before caching so partial hits align', async () => {
    const postedBodies = [];
    sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      postedBodies.push([...body.ids]);
      return {
        status: 200,
        headers: {},
        data: body.ids.map((id) => ({
          G: { input: id, vcf_string: ['1-100-A-G'] },
        })),
      };
    });

    await variantRecoderPost(['rs1', 'rs2'], {}, true, null, { cacheDir: tempDir });
    const partial = await variantRecoderPost(['rs1', 'rs2', 'rs3'], {}, true, null, {
      cacheDir: tempDir,
    });
    assert.equal(postedBodies.length, 2);
    assert.deepEqual(postedBodies[1], ['rs3']);
    const aligned = alignResponses(partial, ['rs1', 'rs2', 'rs3'], true);
    assert.equal(aligned.length, 3);
    assert.deepEqual(aligned[0].G.vcf_string, ['1-100-A-G']);
    assert.deepEqual(aligned[2].G.vcf_string, ['1-100-A-G']);
  });
});
