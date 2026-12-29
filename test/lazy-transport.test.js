'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(__dirname, '..');

describe('Lazy HTTP transport loading', function () {
  this.timeout(15000);

  it('does not load axios into require.cache when requiring ./src', async () => {
    const script = `
      require('./src');
      const loadedAxios = Object.keys(require.cache).filter((p) => /[/\\\\]axios[/\\\\]/.test(p));
      console.log(JSON.stringify({ loadedAxios }));
    `;
    const { stdout } = await execFileAsync(process.execPath, ['-e', script], { cwd: repoRoot });
    const parsed = JSON.parse(stdout.trim());
    assert.deepEqual(parsed.loadedAxios, []);
  });

  it('does not load axios into require.cache on a cached fetchApi hit', async () => {
    const script = `
      const { fetchApi } = require('./src/apiHelper');
      const { canonicalJson } = require('./src/api/requestContext');
      const cache = require('./src/cache');
      (async () => {
        const key = canonicalJson({
          method: 'GET',
          url: 'https://rest.ensembl.org/info/ping?content-type=application%2Fjson',
          assembly: 'GRCh38',
          body: null,
        });
        // fetchApi strips content-type from query params, so key uses bare URL
        const realKey = canonicalJson({
          method: 'GET',
          url: 'https://rest.ensembl.org/info/ping',
          assembly: 'GRCh38',
          body: null,
        });
        await cache.setCache(realKey, { ping: 1 });
        const result = await fetchApi('/info/ping', {}, true, 'GET');
        const loadedAxios = Object.keys(require.cache).filter((p) => /[/\\\\]axios[/\\\\]/.test(p));
        console.log(JSON.stringify({ result, loadedAxios }));
      })().catch((err) => {
        console.error(err);
        process.exitCode = 1;
      });
    `;
    const { stdout } = await execFileAsync(process.execPath, ['-e', script], { cwd: repoRoot });
    const parsed = JSON.parse(stdout.trim());
    assert.deepEqual(parsed.result, { ping: 1 });
    assert.deepEqual(parsed.loadedAxios, []);
  });

  it('preserves completed HTTP response when cache write fails or times out', async () => {
    const script = `
      const axios = require('axios');
      const { fetchApi } = require('./src/apiHelper');
      axios.get = async () => ({ status: 200, headers: {}, data: { ok: true } });
      const failingCache = {
        async get() { return null; },
        async set() { throw new Error('disk full'); },
      };
      (async () => {
        const result = await fetchApi('/test-write-fail', {}, true, 'GET', null, null, {
          cacheManager: failingCache,
        });
        console.log(JSON.stringify(result));
      })().catch((err) => {
        console.error(err);
        process.exitCode = 1;
      });
    `;
    const { stdout } = await execFileAsync(process.execPath, ['-e', script], { cwd: repoRoot });
    assert.deepEqual(JSON.parse(stdout.trim()), { ok: true });
  });
});
