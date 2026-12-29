'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { gzipSync } = require('node:zlib');
const sinon = require('sinon');
const axios = require('axios');
const { fetchApi, parseProxyConfig, resolveRequestOptions } = require('../src/apiHelper');
const cache = require('../src/cache');
const PersistentCache = require('../src/cache/PersistentCache');
const vep = require('../src/vepRegionsAnnotation');
const recoder = require('../src/variantRecoderPost');

describe('API reliability contracts', () => {
  afterEach(async () => {
    sinon.restore();
    cache.getCacheManager().persistentCache = null;
    await cache.clearCacheAsync();
  });

  it('keeps all 201 corresponding VEP inputs across cached POST chunks', async () => {
    const inputs = Array.from({ length: 201 }, (_, i) => `1 ${100 + i} . A C . . .`);
    const transport = sinon.stub(axios, 'post').callsFake(async (_url, body) => ({
      status: 200,
      data: body.variants.map((input) => ({ input })),
    }));
    const result = await vep(inputs, {}, true);
    assert.deepEqual(
      result.map((item) => item.input),
      inputs
    );
    assert.equal(transport.callCount, 2);
  });

  it('normalizes object ordering without confusing methods, bodies or assembly', async () => {
    const get = sinon.stub(axios, 'get').resolves({ data: ['GET'] });
    const post = sinon
      .stub(axios, 'post')
      .callsFake(async (_url, body) => ({ data: [body.value] }));
    assert.deepEqual(await fetchApi('/identity', { b: 2, a: 1 }, true), ['GET']);
    assert.deepEqual(await fetchApi('/identity', { a: 1, b: 2 }, true), ['GET']);
    assert.equal(get.callCount, 1);
    assert.deepEqual(await fetchApi('/identity', {}, true, 'POST', { value: 'one' }), ['one']);
    assert.deepEqual(await fetchApi('/identity', {}, true, 'POST', { value: 'two' }), ['two']);
    await fetchApi('/identity', {}, true, 'POST', { value: 'two' }, null, { assembly: 'hg19' });
    assert.equal(post.callCount, 3);
    assert.match(post.lastCall.args[0], /grch37/);
  });

  it('does not mutate caller query options and sets bounded transport controls', async () => {
    const transport = sinon.stub(axios, 'get').resolves({ data: [] });
    const options = Object.freeze({ 'content-type': 'application/json', a: 1 });
    const controller = new AbortController();
    await fetchApi('/context', options, false, 'GET', null, null, {
      baseUrl: 'https://example.test',
      timeoutMs: 125,
      signal: controller.signal,
    });
    const [url, config] = transport.firstCall.args;
    assert.equal(url, 'https://example.test/context?a=1');
    assert.equal(config.timeout, 125);
    assert(config.signal instanceof AbortSignal);
    assert(config.maxContentLength > 0);
  });

  it('rejects already cancelled requests before transport and never retries cancellation', async () => {
    const transport = sinon.stub(axios, 'get').resolves({ data: [] });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      fetchApi('/cancel', {}, false, 'GET', null, null, {
        signal: controller.signal,
      }),
      /abort|cancel/i
    );
    assert.equal(transport.callCount, 0);
  });

  it('aborts stalled transport within the overall deadline', async () => {
    sinon.stub(axios, 'get').callsFake(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(options.signal.reason));
        })
    );
    await assert.rejects(
      fetchApi('/stall', {}, false, 'GET', null, null, {
        timeoutMs: 25,
        deadlineMs: 50,
      }),
      /deadline|timeout/i
    );
  });

  it('reads persistent entries after L1 eviction', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vl-api-'));
    try {
      const manager = cache.getCacheManager();
      manager.persistentCache = new PersistentCache({ location: directory });
      const transport = sinon.stub(axios, 'get').resolves({ data: { disk: true } });
      await fetchApi('/disk', {}, true);
      manager.memoryCache.clear();
      assert.deepEqual(await fetchApi('/disk', {}, true), { disk: true });
      assert.equal(transport.callCount, 1);
    } finally {
      cache.getCacheManager().persistentCache = null;
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps recoder chunk diagnostics off stdout', async () => {
    sinon
      .stub(axios, 'post')
      .callsFake(async (_url, body) => ({ data: body.ids.map((input) => ({ input })) }));
    const output = sinon.spy(console, 'log');
    const inputs = Array.from({ length: 201 }, (_, i) => `rs${i}`);
    assert.deepEqual(
      (await recoder(inputs)).map((entry) => entry.input),
      inputs
    );
    assert.equal(output.callCount, 0);
  });

  it('never repeats proxy credentials in invalid URL errors', () => {
    assert.throws(
      () => parseProxyConfig('http://user:secret@bad host'),
      (error) => {
        assert(!error.message.includes('secret'));
        return true;
      }
    );
  });

  it('honors Retry-After and retries transient statuses with the original body', async () => {
    const clock = sinon.useFakeTimers();
    const transport = sinon.stub(axios, 'post');
    transport.onFirstCall().rejects(
      Object.assign(new Error('busy'), {
        response: { status: 429, headers: { 'retry-after': '0.05' } },
      })
    );
    transport.onSecondCall().resolves({ data: { ok: true } });
    const result = fetchApi('/retry', {}, false, 'POST', { id: 1 }, null, {
      maxRetryDelayMs: 5,
      deadlineMs: 500,
    });
    await clock.tickAsync(49);
    assert.equal(transport.callCount, 1);
    await clock.tickAsync(1);
    assert.deepEqual(await result, { ok: true });
    assert.equal(transport.callCount, 2);
    assert.deepEqual(transport.secondCall.args[1], { id: 1 });
  });

  it('cancels during retry backoff without making a second request', async () => {
    const transport = sinon
      .stub(axios, 'get')
      .rejects(Object.assign(new Error('busy'), { response: { status: 503 } }));
    const controller = new AbortController();
    const pending = fetchApi('/retry-cancel', {}, false, 'GET', null, null, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(pending, /abort/i);
    assert.equal(transport.callCount, 1);
  });

  it('does not retry unknown transport errors or exhausted attempts', async () => {
    const transport = sinon
      .stub(axios, 'get')
      .rejects(Object.assign(new Error('invalid'), { code: 'ERR_BAD_OPTION' }));
    await assert.rejects(fetchApi('/invalid'), /invalid/);
    assert.equal(transport.callCount, 1);
    transport.resetHistory();
    transport.rejects(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await assert.rejects(
      fetchApi('/reset', {}, false, 'GET', null, null, { maxRetries: 1, maxRetryDelayMs: 1 }),
      /reset/
    );
    assert.equal(transport.callCount, 2);
  });

  describe('truncated and oversized 200 responses', () => {
    let server;
    let requests;
    let baseUrl;
    const payload = Buffer.from(JSON.stringify(Array.from({ length: 5000 }, (_, i) => i * 7919)));
    beforeEach(async () => {
      requests = 0;
      server = http.createServer((request, response) => {
        requests++;
        const gzip = request.url.includes('gzip');
        const body = gzip ? gzipSync(payload) : payload;
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': body.length,
          ...(gzip ? { 'content-encoding': 'gzip' } : {}),
        });
        if (requests > 1) response.end(body);
        else response.write(body.subarray(0, 2000), () => response.socket.destroy());
      });
      await new Promise((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      baseUrl = `http://127.0.0.1:${server.address().port}`;
    });
    afterEach(() => {
      server.close();
      server.closeAllConnections();
    });
    const get = (endpoint, options) =>
      fetchApi(endpoint, {}, false, 'GET', null, null, { baseUrl, maxRetryDelayMs: 1, ...options });

    for (const encoding of ['plain', 'gzip']) {
      it(`retries a ${encoding} response body cut by the socket`, async () => {
        assert.equal((await get('/' + encoding)).length, 5000);
        assert.equal(requests, 2);
      });
    }

    it('does not retry a response above the size limit', async () => {
      await assert.rejects(get('/plain', { maxResponseBytes: 100 }), /maxContentLength/);
      assert.equal(requests, 1);
    });
  });

  it('does not cache a 200 response that is not JSON', async () => {
    const transport = sinon.stub(axios, 'get');
    transport.onFirstCall().resolves({ status: 200, data: '<html>maintenance</html>' });
    transport.resolves({ status: 200, data: { ok: true } });
    await fetchApi('/maintenance', {}, true);
    assert.deepEqual(await fetchApi('/maintenance', {}, true), { ok: true });
    assert.deepEqual(await fetchApi('/maintenance', {}, true), { ok: true });
    assert.equal(transport.callCount, 2);
  });

  it('rejects an unknown assembly instead of querying GRCh38', async () => {
    const transport = sinon.stub(axios, 'get').resolves({ data: [] });
    for (const assembly of ['b37', 'GRCh37.p13', 'hg19tohg38']) {
      await assert.rejects(
        fetchApi('/assembly', {}, false, 'GET', null, null, { assembly }),
        /Unknown assembly/
      );
    }
    assert.equal(transport.callCount, 0);
    for (const [assembly, expected] of [
      ['HG19', 'GRCh37'],
      ['grch37', 'GRCh37'],
      ['Hg38', 'GRCh38'],
      ['GRCH38', 'GRCh38'],
      [undefined, 'GRCh38'],
      ['', 'GRCh38'],
    ])
      assert.equal(resolveRequestOptions({ assembly }).assembly, expected);
  });

  it('rejects invalid finite-budget options before transport', async () => {
    const transport = sinon.stub(axios, 'get');
    for (const options of [{ timeoutMs: 0 }, { deadlineMs: Infinity }, { maxRetries: -1 }]) {
      await assert.rejects(fetchApi('/invalid', {}, false, 'GET', null, null, options), /must be/);
    }
    await assert.rejects(fetchApi('/invalid', {}, false, 'DELETE'), /Unsupported HTTP/);
    assert.equal(transport.callCount, 0);
  });

  it('validates wrapper JSON boundaries', async () => {
    const post = sinon.stub(axios, 'post').resolves({ data: { wrong: true } });
    await assert.rejects(vep(['1 100 . A C . . .']), /array/);
    post.resolves({ data: [null] });
    await assert.rejects(recoder(['rs1']), /objects/);
    sinon.stub(axios, 'get').resolves({ data: [null] });
    await assert.rejects(require('../src/variantRecoder')('rs1'), /objects/);
  });

  it('passes isolated contexts through single-variant wrappers', async () => {
    const transport = sinon.stub(axios, 'get').resolves({ data: [{ input: 'test' }] });
    await require('../src/variantRecoder')('rs1', {}, false, null, { assembly: 'GRCh37' });
    await require('../src/variantRecoder')('rs1', {}, false, null, { assembly: 'GRCh38' });
    assert.match(transport.firstCall.args[0], /grch37/);
    assert.equal(new URL(transport.secondCall.args[0]).origin, 'https://rest.ensembl.org');
  });

  it('rejects non-http(s) baseUrl protocols and embedded query or fragment before transport', async () => {
    const transport = sinon.stub(axios, 'get').resolves({ data: [] });
    for (const baseUrl of [
      'data:application/json,{"injected":true}#',
      'file:///etc/passwd',
      'ftp://example.test',
      'https://example.test?foo=1',
      'https://example.test#frag',
      'not-a-url',
    ]) {
      await assert.rejects(
        fetchApi('/endpoint', {}, false, 'GET', null, null, { baseUrl }),
        /baseUrl|protocol|query|fragment/i
      );
    }
    assert.equal(transport.callCount, 0);
  });

  it('attaches a rejection handler when abortable receives an already-aborted signal', async () => {
    const { abortable } = require('../src/api/requestContext');
    const controller = new AbortController();
    controller.abort(new Error('already stopped'));
    let unhandled = false;
    const onUnhandled = () => {
      unhandled = true;
    };
    process.once('unhandledRejection', onUnhandled);
    try {
      const rejectedLater = Promise.reject(new Error('late rejection'));
      await assert.rejects(abortable(rejectedLater, controller.signal), /already stopped/);
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      assert.equal(unhandled, false);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });
});
