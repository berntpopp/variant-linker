'use strict';
const assert = require('node:assert/strict');
const sinon = require('sinon');
const axios = require('axios').default;
const { fetchApi, resolveRequestOptions, resetOriginScheduler } = require('../src/apiHelper');
const { parseRetryAfter } = require('../src/api/requestContext');

describe('Ensembl Retry-After compliance', () => {
  afterEach(() => {
    sinon.restore();
    resetOriginScheduler();
  });

  it('does not reinterpret malformed numeric Retry-After values as calendar dates', () => {
    for (const value of ['-1', '4e1', '0x10', '', null, undefined]) {
      assert.equal(parseRetryAfter(value, 0), 0);
    }
  });

  it('allows long full-size POST batches by default while preserving explicit budgets', () => {
    const defaults = resolveRequestOptions();
    assert.equal(defaults.timeoutMs, 60000);
    assert.equal(defaults.deadlineMs, 120000);
    assert.equal(resolveRequestOptions({ timeoutMs: 125 }).timeoutMs, 125);
    assert.equal(resolveRequestOptions({ timeout: 250 }).timeoutMs, 250);
    assert.equal(resolveRequestOptions({ timeout: 250, timeoutMs: 125 }).timeoutMs, 125);
  });

  for (const header of ['40.5', 'Fri, 11 Sep 2026 00:00:41 GMT']) {
    it(`honors full server wait ${header} beyond the client backoff cap`, async () => {
      const clock = sinon.useFakeTimers({ now: Date.parse('2026-09-11T00:00:00Z') });
      const wait = header === '40.5' ? 40500 : 41000;
      const transport = sinon.stub(axios, 'get');
      transport
        .onFirstCall()
        .rejects({ response: { status: 429, headers: { 'retry-after': header } } });
      transport.onSecondCall().resolves({ data: 'done' });
      const result = fetchApi('/limited', {}, false, 'GET', null, null, {
        maxRetryDelayMs: 10,
        deadlineMs: 60000,
      });
      await clock.tickAsync(wait - 1);
      assert.equal(transport.callCount, 1, 'must not retry before the server delay');
      await clock.tickAsync(1);
      assert.equal(await result, 'done');
      assert.equal(transport.callCount, 2);
    });
  }

  it('rejects immediately when Retry-After cannot fit the remaining overall deadline', async () => {
    const clock = sinon.useFakeTimers();
    const transport = sinon.stub(axios, 'get').callsFake(async () => {
      clock.setSystemTime(5000);
      throw { response: { status: 429, headers: { 'retry-after': '10' } } };
    });
    const rejection = assert.rejects(
      fetchApi('/limited', {}, false, 'GET', null, null, {
        deadlineMs: 12000,
        maxRetryDelayMs: 10,
      }),
      /deadline/i
    );
    await clock.tickAsync(0);
    assert.equal(
      clock.countTimers(),
      0,
      'no premature retry or unusable delay may remain scheduled'
    );
    await rejection;
    assert.equal(transport.callCount, 1);
  });

  it('cancels while waiting without sending another request', async () => {
    const clock = sinon.useFakeTimers();
    const controller = new AbortController();
    const transport = sinon
      .stub(axios, 'get')
      .rejects({ response: { status: 429, headers: { 'retry-after': '40' } } });
    const rejection = assert.rejects(
      fetchApi('/limited', {}, false, 'GET', null, null, { signal: controller.signal }),
      /stop/
    );
    await clock.tickAsync(100);
    controller.abort(new Error('stop'));
    await rejection;
    assert.equal(transport.callCount, 1);
    assert.equal(clock.countTimers(), 0);
  });

  it('uses bounded client backoff for an invalid Retry-After value', async () => {
    const clock = sinon.useFakeTimers();
    const transport = sinon.stub(axios, 'get');
    transport
      .onFirstCall()
      .rejects({ response: { status: 503, headers: { 'retry-after': 'invalid' } } });
    transport.onSecondCall().resolves({ data: 'done' });
    const result = fetchApi('/limited', {}, false, 'GET', null, null, { maxRetryDelayMs: 10 });
    await clock.tickAsync(9);
    assert.equal(transport.callCount, 1);
    await clock.tickAsync(1);
    assert.equal(await result, 'done');
  });

  for (const [label, header, expectedWait] of [
    ['delta-seconds', '5', 5000],
    ['HTTP-date', 'Fri, 11 Sep 2026 00:00:06 GMT', 6000],
  ]) {
    it(`pauses concurrent sibling requests on the same origin for ${label} Retry-After on 429`, async () => {
      const clock = sinon.useFakeTimers({ now: Date.parse('2026-09-11T00:00:00Z') });
      const started = [];
      let calls = 0;
      sinon.stub(axios, 'get').callsFake(async (url) => {
        calls++;
        started.push({ url, at: Date.now() - Date.parse('2026-09-11T00:00:00Z') });
        if (calls === 1) {
          throw { response: { status: 429, headers: { 'retry-after': header } } };
        }
        return { data: { ok: url }, headers: {} };
      });
      const first = fetchApi('/first', {}, false, 'GET', null, null, {
        baseUrl: `https://pause-${label}.test`,
        deadlineMs: 30000,
      });
      await clock.tickAsync(0);
      // Launch a sibling request while the origin is under 429 cooldown
      const sibling = fetchApi('/second', {}, false, 'GET', null, null, {
        baseUrl: `https://pause-${label}.test`,
        deadlineMs: 30000,
      });
      await clock.tickAsync(expectedWait - 1);
      assert.equal(calls, 1, 'sibling must wait until origin Retry-After cooldown expires');
      await clock.tickAsync(1);
      await Promise.all([first, sibling]);
      assert.equal(calls, 3);
      assert(started[1].at >= expectedWait);
      assert(started[2].at >= expectedWait);
    });
  }

  it('applies bounded jitter to 5xx exponential backoff while honoring maxRetryDelayMs and deadline', async () => {
    const clock = sinon.useFakeTimers();
    // Math.random() = 0 => lowest jitter bound (1 - 0.2 = 0.8 => 800ms for baseDelayMs 1000)
    sinon.stub(Math, 'random').returns(0);
    const transport = sinon.stub(axios, 'get');
    transport.onFirstCall().rejects({ response: { status: 503, headers: {} } });
    transport.onSecondCall().resolves({ data: 'ok', headers: {} });
    const pending = fetchApi('/jitter', {}, false, 'GET', null, null, {
      baseUrl: 'https://jitter.test',
      maxRetryDelayMs: 10000,
      deadlineMs: 30000,
    });
    await clock.tickAsync(799);
    assert.equal(transport.callCount, 1);
    await clock.tickAsync(1);
    assert.equal(await pending, 'ok');
    assert.equal(transport.callCount, 2);
  });

  it('pauses concurrent sibling requests on HTTP 503 with Retry-After header', async () => {
    const clock = sinon.useFakeTimers({ now: Date.parse('2026-09-11T00:00:00Z') });
    let calls = 0;
    sinon.stub(axios, 'get').callsFake(async () => {
      calls++;
      if (calls === 1) {
        throw { response: { status: 503, headers: { 'retry-after': '3' } } };
      }
      return { data: 'recovered', headers: {} };
    });
    const first = fetchApi('/one', {}, false, 'GET', null, null, {
      baseUrl: 'https://pause-503.test',
      deadlineMs: 30000,
    });
    await clock.tickAsync(0);
    const second = fetchApi('/two', {}, false, 'GET', null, null, {
      baseUrl: 'https://pause-503.test',
      deadlineMs: 30000,
    });
    await clock.tickAsync(2999);
    assert.equal(calls, 1);
    await clock.tickAsync(1);
    assert.deepEqual(await Promise.all([first, second]), ['recovered', 'recovered']);
    assert.equal(calls, 3);
  });
});
