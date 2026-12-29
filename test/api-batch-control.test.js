'use strict';
const assert = require('node:assert/strict');
const sinon = require('sinon');
const { orderedChunks } = require('../src/api/orderedChunks');
const { createOriginScheduler } = require('../src/api/originScheduler');
const { delay } = require('../src/api/requestContext');
const apiConfig = require('../config/apiConfig.json');
const proxyquire = require('proxyquire').noCallThru();
const axios = require('axios').default;

describe('Bounded ordered POST workers', () => {
  afterEach(() => sinon.restore());
  it('keeps 1000 inputs in five <=200 batches and restores order after out-of-order completion', async () => {
    const clock = sinon.useFakeTimers();
    const inputs = Array.from({ length: 1000 }, (_, index) => index);
    let active = 0;
    let peak = 0;
    const sizes = [];
    const completed = [];
    const result = orderedChunks(
      inputs,
      async (chunk, index, signal) => {
        sizes.push(chunk.length);
        peak = Math.max(peak, ++active);
        await delay(index === 0 ? 50 : 10, signal);
        active--;
        completed.push(index);
        return chunk;
      },
      { concurrency: 2 }
    );
    await clock.runAllAsync();
    assert.deepEqual(await result, inputs);
    assert.deepEqual(sizes, [200, 200, 200, 200, 200]);
    assert.equal(peak, 2);
    assert.equal(completed[0], 1);
  });

  it('defaults to serial execution and preserves duplicates', async () => {
    const starts = [];
    assert.deepEqual(
      await orderedChunks(
        ['a', 'a', 'b'],
        async (chunk, index) => {
          starts.push(index);
          return chunk;
        },
        { chunkSize: 1 }
      ),
      ['a', 'a', 'b']
    );
    assert.deepEqual(starts, [0, 1, 2]);
  });

  it('aborts sibling requests and stops new chunks on the first failure', async () => {
    const clock = sinon.useFakeTimers();
    const starts = [];
    let siblingSignal;
    const failure = new Error('bad response');
    const result = orderedChunks(
      [1, 2, 3, 4],
      async (_chunk, index, signal) => {
        starts.push(index);
        if (index === 0) {
          await delay(10, signal);
          throw failure;
        }
        siblingSignal = signal;
        await delay(500, signal);
        return [];
      },
      { chunkSize: 1, concurrency: 2 }
    );
    const rejected = assert.rejects(result, (error) => error === failure);
    await clock.tickAsync(10);
    await rejected;
    assert.deepEqual(starts, [0, 1]);
    assert(siblingSignal.aborted);
    assert.equal(clock.countTimers(), 0);
  });

  it('propagates caller cancellation before scheduling and during active requests', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    let calls = 0;
    await assert.rejects(
      orderedChunks(
        [1],
        async () => {
          calls++;
          return [];
        },
        { signal: controller.signal }
      ),
      /cancelled/
    );
    assert.equal(calls, 0);
    const active = new AbortController();
    const result = orderedChunks([1, 2, 3], async () => new Promise(() => {}), {
      chunkSize: 1,
      concurrency: 2,
      signal: active.signal,
    });
    const rejected = assert.rejects(result, /stop/);
    active.abort(new Error('stop'));
    await rejected;
  });

  it('rejects unsafe sizes and concurrency before any requests', async () => {
    for (const options of [
      { chunkSize: 201 },
      { chunkSize: 0 },
      { concurrency: 3 },
      { concurrency: 1.5 },
    ]) {
      await assert.rejects(
        orderedChunks([1], async () => [], options),
        /chunkSize|concurrency/
      );
    }
    assert.deepEqual(await orderedChunks([], async () => []), []);
  });
});

describe('Shared per-origin request quota and cooldown', () => {
  afterEach(() => sinon.restore());
  const url = 'https://rest.ensembl.org/vep/human/region';
  const signal = () => new AbortController().signal;

  it('paces VEP and Recoder together while keeping different origins independent', async () => {
    const clock = sinon.useFakeTimers();
    const minIntervalMs = apiConfig.requests.minIntervalMs;
    const scheduler = createOriginScheduler();
    const started = [];
    await scheduler.acquire(url, signal(), 10000);
    const same = scheduler
      .acquire('https://rest.ensembl.org/variant_recoder/human', signal(), 10000)
      .then(() => started.push(Date.now()));
    await scheduler.acquire('https://grch37.rest.ensembl.org/vep/human/region', signal(), 10000);
    await clock.tickAsync(minIntervalMs - 1);
    assert.deepEqual(started, []);
    await clock.tickAsync(1);
    await same;
    assert.deepEqual(started, [minIntervalMs]);
  });

  it('spaces bursts by configured minIntervalMs and stays safely below 15 req/s', async () => {
    const clock = sinon.useFakeTimers();
    const minIntervalMs = apiConfig.requests.minIntervalMs;
    assert.equal(minIntervalMs, 70);
    assert(1000 / minIntervalMs < 15, 'default pacing must stay below 15 req/s');
    const scheduler = createOriginScheduler();
    const started = [];
    const burst = Promise.all(
      Array.from({ length: 10 }, () =>
        scheduler.acquire(url, signal(), 10000).then(() => started.push(Date.now()))
      )
    );
    await clock.runAllAsync();
    await burst;
    assert.deepEqual(
      started,
      Array.from({ length: 10 }, (_, index) => index * minIntervalMs)
    );
  });

  it('extends already queued waits for full Retry-After and never shortens cooldown', async () => {
    const clock = sinon.useFakeTimers();
    const scheduler = createOriginScheduler();
    await scheduler.acquire(url, signal(), 60000);
    let sent = false;
    const queued = scheduler.acquire(url, signal(), 60000).then(() => {
      sent = true;
    });
    scheduler.observe(url, { 'retry-after': '40.5' });
    scheduler.observe(url, { 'retry-after': '1' });
    await clock.tickAsync(40499);
    assert.equal(sent, false);
    await clock.tickAsync(1);
    await queued;
    assert.equal(sent, true);
  });

  it('reserves the remaining quota and waits until its reset before a further request', async () => {
    const clock = sinon.useFakeTimers();
    const scheduler = createOriginScheduler();
    scheduler.observe(url, { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': '2' });
    await scheduler.acquire(url, signal(), 10000);
    let sent = false;
    const queued = scheduler.acquire(url, signal(), 10000).then(() => {
      sent = true;
    });
    await clock.tickAsync(1999);
    assert.equal(sent, false);
    await clock.tickAsync(1);
    await queued;
    assert.equal(sent, true);
  });

  it('adopts a stricter server rate and ignores malformed headers', async () => {
    const clock = sinon.useFakeTimers();
    const scheduler = createOriginScheduler();
    scheduler.observe(url, {
      'x-ratelimit-limit': '2',
      'x-ratelimit-period': '1',
      'retry-after': 'invalid',
      'x-ratelimit-remaining': 'invalid',
    });
    await scheduler.acquire(url, signal(), 10000);
    let sent = false;
    const queued = scheduler.acquire(url, signal(), 10000).then(() => {
      sent = true;
    });
    await clock.tickAsync(499);
    assert.equal(sent, false);
    await clock.tickAsync(1);
    await queued;
  });

  it('rejects waits outside the deadline and allows cancellation without consuming a slot', async () => {
    const clock = sinon.useFakeTimers();
    const scheduler = createOriginScheduler();
    scheduler.observe(url, { 'retry-after': '40' });
    await assert.rejects(scheduler.acquire(url, signal(), 10000), /deadline/);
    const controller = new AbortController();
    const result = scheduler.acquire(url, controller.signal, 60000);
    const rejected = assert.rejects(result, /stop/);
    controller.abort(new Error('stop'));
    await rejected;
    assert.equal(clock.countTimers(), 0);
  });

  it('tightens an already reserved next-start time when the server reports a lower rate', async () => {
    const clock = sinon.useFakeTimers();
    const scheduler = createOriginScheduler();
    await scheduler.acquire(url, signal(), 10000);
    scheduler.observe(url, { 'x-ratelimit-limit': '2', 'x-ratelimit-period': '1' });
    let sent = false;
    const queued = scheduler.acquire(url, signal(), 10000).then(() => {
      sent = true;
    });
    await clock.tickAsync(499);
    assert.equal(sent, false);
    await clock.tickAsync(1);
    await queued;
  });

  it('recovers its configured rate floor when the server advertises a higher allowance', async () => {
    const clock = sinon.useFakeTimers();
    const minIntervalMs = apiConfig.requests.minIntervalMs;
    const scheduler = createOriginScheduler();
    scheduler.observe(url, { 'x-ratelimit-limit': '1', 'x-ratelimit-period': '1' });
    await scheduler.acquire(url, signal(), 10000);
    scheduler.observe(url, { 'x-ratelimit-limit': '55000', 'x-ratelimit-period': '3600' });
    let sent = false;
    const queued = scheduler.acquire(url, signal(), 10000).then(() => {
      sent = true;
    });
    await clock.tickAsync(minIntervalMs - 1);
    assert.equal(sent, false);
    await clock.tickAsync(1);
    assert.equal(sent, true);
    await queued;
  });

  it('does not interpret malformed scientific Retry-After as a mandatory cooldown', async () => {
    const scheduler = createOriginScheduler();
    scheduler.observe(url, { 'retry-after': '4e1' });
    await scheduler.acquire(url, signal(), Date.now() + 1000);
  });

  it('adopts a fresh rate-limit window on rollover instead of pairing old zero quota with new reset', async () => {
    const clock = sinon.useFakeTimers({ now: 1000000 });
    const scheduler = createOriginScheduler();
    scheduler.observe(url, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' });
    await clock.tickAsync(500);
    scheduler.observe(url, { 'x-ratelimit-remaining': '54999', 'x-ratelimit-reset': '3600' });
    await scheduler.acquire(url, signal(), Date.now() + 120000);
  });
});

describe('Opt-in POST worker integration', () => {
  afterEach(() => sinon.restore());
  it('rejects path control characters in the Recoder species before transport', async () => {
    const fetchApi = sinon.stub().resolves([]);
    const recoder = proxyquire('../src/variantRecoderPost', { './apiHelper': { fetchApi } });
    for (const species of ['../info/ping', 'human?other=1', 'human#fragment', '..']) {
      await assert.rejects(recoder(['rs123'], { species }), /species/i);
    }
    assert.equal(fetchApi.callCount, 0);
  });
  for (const [name, key, expectedSize] of [
    ['vepRegionsAnnotation', 'variants', 200],
    ['variantRecoderPost', 'ids', 50],
  ]) {
    it(`${name} executes two bounded batches concurrently and preserves output order`, async () => {
      const clock = sinon.useFakeTimers();
      let active = 0;
      let peak = 0;
      const starts = [];
      const wrapper = proxyquire(`../src/${name}`, {
        './apiHelper': {
          fetchApi: async (_path, _query, _cache, _method, body, _proxy, context) => {
            peak = Math.max(peak, ++active);
            starts.push(body[key].length);
            await delay(
              body[key][0] === '0' ? 50 : 10,
              context.signal || new AbortController().signal
            );
            active--;
            return body[key].map((input) => ({ input }));
          },
        },
      });
      const total = expectedSize * 5;
      const inputs = Array.from({ length: total }, (_, index) => String(index));
      const result = wrapper(inputs, {}, false, null, { postConcurrency: 2 });
      await clock.runAllAsync();
      assert.deepEqual(
        (await result).map((entry) => entry.input),
        inputs
      );
      assert.deepEqual(starts, Array(5).fill(expectedSize));
      assert.equal(peak, 2);
    });
  }

  it('shares activated origin pacing with later default-context requests', async () => {
    const clock = sinon.useFakeTimers();
    const minIntervalMs = apiConfig.requests.minIntervalMs;
    const scheduler = createOriginScheduler();
    const { fetchApi } = proxyquire('../src/apiHelper', {
      './api/originScheduler': { createOriginScheduler: () => scheduler },
    });
    const starts = [];
    sinon.stub(axios, 'get').callsFake(async () => {
      starts.push(Date.now());
      return { data: [], headers: {} };
    });
    await fetchApi('/one', {}, false, 'GET', null, null, { postConcurrency: 2 });
    const second = fetchApi('/two');
    await clock.tickAsync(minIntervalMs - 1);
    assert.deepEqual(starts, [0]);
    await clock.tickAsync(1);
    await second;
    assert.deepEqual(starts, [0, minIntervalMs]);
  });

  it('activates origin pacing when paced: true with postConcurrency: 1 and observes headers unconditionally', async () => {
    const clock = sinon.useFakeTimers();
    const minIntervalMs = apiConfig.requests.minIntervalMs;
    const scheduler = createOriginScheduler();
    const observeSpy = sinon.spy(scheduler, 'observe');
    const { fetchApi } = proxyquire('../src/apiHelper', {
      './api/originScheduler': { createOriginScheduler: () => scheduler },
    });
    const starts = [];
    sinon.stub(axios, 'get').callsFake(async () => {
      starts.push(Date.now());
      return { data: [], headers: { 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': '10' } };
    });

    // Serial call (not yet paced) still observes headers unconditionally
    await fetchApi('/serial', {}, false, 'GET', null, null, {
      baseUrl: 'https://serial-observe.test',
      postConcurrency: 1,
    });
    assert.equal(observeSpy.callCount, 1);

    // Paced call with postConcurrency: 1 adds origin to pacedOrigins and spaces subsequent calls
    await fetchApi('/paced-1', {}, false, 'GET', null, null, {
      baseUrl: 'https://paced-only.test',
      postConcurrency: 1,
      paced: true,
    });
    const second = fetchApi('/paced-2', {}, false, 'GET', null, null, {
      baseUrl: 'https://paced-only.test',
      postConcurrency: 1,
      paced: true,
    });
    await clock.tickAsync(minIntervalMs - 1);
    assert.deepEqual(starts, [0, 0]);
    await clock.tickAsync(1);
    await second;
    assert.deepEqual(starts, [0, 0, minIntervalMs]);
  });

  it('shares 429 Retry-After cooldown across all 4 paced liftover /map workers', async () => {
    const { resetOriginScheduler } = require('../src/apiHelper');
    const { performLiftover } = require('../src/core/liftover');
    resetOriginScheduler();
    const clock = sinon.useFakeTimers();
    let sent429 = false;
    const mapTimes = [];
    sinon.stub(axios, 'get').callsFake(async (url) => {
      if (!url.includes('/map/')) return { data: { seq: 'A' }, headers: {} };
      mapTimes.push(Date.now());
      const pos = Number(url.match(/1:(\d+)-/)[1]);
      if (!sent429 && pos === 100) {
        sent429 = true;
        throw Object.assign(new Error('429'), {
          response: { status: 429, headers: { 'retry-after': '2' } },
        });
      }
      const m = { seq_region_name: '1', start: pos + 1000, end: pos + 1000, strand: 1 };
      return {
        data: { mappings: [{ original: { ...m, start: pos, end: pos }, mapped: m }] },
        headers: {},
      };
    });
    sinon.stub(axios, 'post').callsFake(async (_u, b) => ({
      data: b.regions.map((q) => ({ query: q, seq: 'A' })),
      headers: {},
    }));
    const pending = performLiftover(
      ['1-100-A-C', '1-110-A-C', '1-120-A-C', '1-130-A-C', '1-140-A-C'],
      false,
      { postConcurrency: 1 }
    );
    await clock.runAllAsync();
    const res = await pending;
    assert.equal(res.liftedVariants.length, 5);
    assert(mapTimes[mapTimes.length - 1] >= 2000, 'all workers must respect shared 429 cooldown');
    resetOriginScheduler();
  });
});

describe('Adaptive batch bisection on poison-pill 400 and ECONNABORTED timeouts', () => {
  afterEach(() => sinon.restore());

  it('bisects a chunk on HTTP 400 to isolate the bad item and preserve exact order', async () => {
    const calls = [];
    const results = await orderedChunks(
      ['a', 'b', 'POISON', 'c', 'd'],
      async (chunk) => {
        calls.push([...chunk]);
        if (chunk.includes('POISON')) {
          throw Object.assign(new Error('Request failed with status code 400'), {
            response: { status: 400, data: { error: 'Malformed input POISON' } },
          });
        }
        return chunk.map((input) => ({ input, ok: true }));
      },
      {
        chunkSize: 5,
        bisect: true,
        onItemError: (input, error) => ({
          input,
          error: error.response?.data?.error || error.message,
        }),
      }
    );
    assert.deepEqual(results, [
      { input: 'a', ok: true },
      { input: 'b', ok: true },
      { input: 'POISON', error: 'Malformed input POISON' },
      { input: 'c', ok: true },
      { input: 'd', ok: true },
    ]);
    assert(calls.some((c) => c.length === 5));
    assert(calls.some((c) => c.length === 1 && c[0] === 'POISON'));
  });

  it('bisects a heavy chunk on ECONNABORTED timeout so smaller halves succeed', async () => {
    const sizes = [];
    const results = await orderedChunks(
      [1, 2, 3, 4],
      async (chunk) => {
        sizes.push(chunk.length);
        if (chunk.length > 2) {
          throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' });
        }
        return chunk;
      },
      { chunkSize: 4, bisect: true }
    );
    assert.deepEqual(results, [1, 2, 3, 4]);
    assert.deepEqual(sizes, [4, 2, 2]);
  });

  it('never bisects fatal, auth, offline, or abort errors', async () => {
    for (const err of [
      Object.assign(new Error('unauthorized'), { response: { status: 401 } }),
      Object.assign(new Error('forbidden'), { response: { status: 403 } }),
      Object.assign(new Error('not found'), { response: { status: 404 } }),
      Object.assign(new Error('server error'), { response: { status: 500 } }),
      Object.assign(new Error('dns failed'), { code: 'ENOTFOUND' }),
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
    ]) {
      let calls = 0;
      await assert.rejects(
        orderedChunks(
          ['a', 'b', 'c', 'd'],
          async () => {
            calls++;
            throw err;
          },
          { chunkSize: 4, bisect: true, onItemError: (item) => ({ input: item, error: 'x' }) }
        ),
        (thrown) => thrown === err
      );
      assert.equal(calls, 1, `Should not bisect ${err.message}`);
    }
  });

  it('isolates poison-pill 400 in vepRegionsAnnotation and recovers versioned transcript in batchVariants', async () => {
    const vep = require('../src/vepRegionsAnnotation');
    const recoderPost = require('../src/variantRecoderPost');
    const { processBatchVariants } = require('../src/core/batchVariants');
    sinon.stub(axios, 'post').callsFake(async (url, body) => {
      if (url.includes('/variant_recoder/')) {
        if (body.ids.includes('NM_123.2:c.1A>C')) {
          throw Object.assign(new Error('bad request'), {
            response: { status: 400, data: { error: 'Unable to parse NM_123.2:c.1A>C' } },
          });
        }
        return {
          data: body.ids.map((id) => ({ A: { input: id, vcf_string: ['1-100-A-C'] } })),
          headers: {},
        };
      }
      if (body.variants.includes('BAD_VEP')) {
        throw Object.assign(new Error('bad request'), {
          response: { status: 400, data: { error: 'Invalid region BAD_VEP' } },
        });
      }
      return { data: body.variants.map((input) => ({ input })), headers: {} };
    });

    const vepRes = await vep(['1 100 . A C . . .', 'BAD_VEP', '1 200 . G T . . .']);
    assert.equal(vepRes.length, 3);
    assert.equal(vepRes[0].input, '1 100 . A C . . .');
    assert.match(vepRes[1].error, /Invalid region BAD_VEP/);
    assert.equal(vepRes[2].input, '1 200 . G T . . .');

    const batchRes = await processBatchVariants(
      ['NM_123.2:c.1A>C', 'NM_999:c.2G>T'],
      {},
      { variantRecoderPost: recoderPost, vepRegionsAnnotation: vep }
    );
    assert.equal(batchRes.annotationData.length, 2);
    assert.equal(batchRes.annotationData[0].variantKey, '1-100-A-C');
    assert.equal(batchRes.annotationData[0].originalInput, 'NM_123.2:c.1A>C');
    assert.equal(batchRes.annotationData[1].variantKey, '1-100-A-C');
  });

  it('respects maxBisectDepth and throws when a failing chunk cannot be isolated within budget', async () => {
    const err = Object.assign(new Error('bad request'), { response: { status: 400 } });
    await assert.rejects(
      orderedChunks(
        [1, 2, 3, 4],
        async () => {
          throw err;
        },
        { chunkSize: 4, bisect: true, maxBisectDepth: 1, onItemError: () => ({ error: 'x' }) }
      ),
      (thrown) => thrown === err
    );
  });

  it('bisects ECONNABORTED chunks under default timeoutMs/deadlineMs/maxRetries while keeping 5xx and single-item retries', async () => {
    const clock = sinon.useFakeTimers();
    const vep = require('../src/vepRegionsAnnotation');
    const seenSizes = [];
    sinon.stub(axios, 'post').callsFake(async (_url, body, config) => {
      seenSizes.push(body.variants.length);
      if (body.variants.length > 2) {
        await delay(config.timeout, config.signal);
        throw Object.assign(new Error(`timeout of ${config.timeout}ms exceeded`), {
          code: 'ECONNABORTED',
        });
      }
      return { data: body.variants.map((input) => ({ input })), headers: {} };
    });

    const inputs = [
      '1 100 . A C . . .',
      '1 200 . G T . . .',
      '1 300 . C A . . .',
      '1 400 . T G . . .',
    ];
    const pending = vep(inputs);
    await clock.runAllAsync();
    const results = await pending;
    assert.deepEqual(
      results.map((entry) => entry.input),
      inputs
    );
    assert.deepEqual(seenSizes, [4, 2, 2]);
    sinon.restore();

    // Multi-item 503 still retries normally without bisecting
    const retryClock = sinon.useFakeTimers();
    let attempts503 = 0;
    sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      attempts503++;
      if (attempts503 <= 2) {
        throw Object.assign(new Error('Service Unavailable'), {
          response: { status: 503, headers: {} },
        });
      }
      return { data: body.variants.map((input) => ({ input })), headers: {} };
    });
    const retryPending = vep(inputs);
    await retryClock.runAllAsync();
    const retryResults = await retryPending;
    assert.equal(retryResults.length, 4);
    assert.equal(attempts503, 3);
    sinon.restore();

    // Single-item ECONNABORTED still retries normally
    const singleClock = sinon.useFakeTimers();
    let singleAttempts = 0;
    sinon.stub(axios, 'post').callsFake(async (_url, body) => {
      singleAttempts++;
      if (singleAttempts === 1) {
        throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' });
      }
      return { data: body.variants.map((input) => ({ input })), headers: {} };
    });
    const singlePending = vep([inputs[0]]);
    await singleClock.runAllAsync();
    const singleResults = await singlePending;
    assert.equal(singleResults[0].input, inputs[0]);
    assert.equal(singleAttempts, 2);
  });

  it('waits on originScheduler.waitIfPaused when Retry-After cooldown is observed', async () => {
    const clock = sinon.useFakeTimers({ now: 1000 });
    const scheduler = createOriginScheduler();
    const url = 'https://pause-direct.test/endpoint';
    scheduler.observe(url, { 'retry-after': '2.5' });
    let resumed = false;
    const wait = scheduler.waitIfPaused(url, new AbortController().signal, 10000).then(() => {
      resumed = true;
    });
    await clock.tickAsync(2499);
    assert.equal(resumed, false);
    await clock.tickAsync(1);
    await wait;
    assert.equal(resumed, true);
  });
});
