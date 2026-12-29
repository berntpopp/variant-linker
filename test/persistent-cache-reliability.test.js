'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const PersistentCache = require('../src/cache/PersistentCache');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

describe('Persistent cache disk contracts', function () {
  this.timeout(30000);
  let directory;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vl-cache-'));
  });
  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('preserves unrelated and malformed JSON through cleanup and clear', async () => {
    const cache = new PersistentCache({ location: directory });
    await fs.writeFile(path.join(directory, 'project.json'), '{broken');
    await fs.writeFile(path.join(cache.cacheDir, 'unrelated.json'), '{}');
    await cache.set('owned', { value: 1 });
    await cache.clear();
    assert.equal(await fs.readFile(path.join(directory, 'project.json'), 'utf8'), '{broken');
    assert.equal(await fs.readFile(path.join(cache.cacheDir, 'unrelated.json'), 'utf8'), '{}');
  });

  it('enforces the actual 1KB byte budget and rejects oversized entries', async () => {
    const cache = new PersistentCache({ location: directory, maxSize: '1KB' });
    for (let i = 0; i < 8; i++) await cache.set(`key-${i}`, 'x'.repeat(200));
    const files = await fs.readdir(cache.cacheDir);
    const sizes = await Promise.all(
      files.map(async (name) => (await fs.stat(path.join(cache.cacheDir, name))).size)
    );
    assert(sizes.reduce((sum, size) => sum + size, 0) <= 1024);
    await cache.set('oversized', 'y'.repeat(2048));
    assert.equal(await cache.get('oversized'), null);
    assert.equal(await cache.get('key-7'), 'x'.repeat(200));
  });

  it('expires data and promotes no stale entries', async () => {
    const cache = new PersistentCache({ location: directory });
    await cache.set('expired', 'data', -1);
    assert.equal(await cache.get('expired'), null);
    assert.equal(await cache.has('expired'), false);
  });

  it('publishes complete entries from concurrent cache instances without shared temps', async () => {
    const first = new PersistentCache({ location: directory });
    const second = new PersistentCache({ location: directory });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? first : second).set('shared', { i, data: 'x'.repeat(100) })
      )
    );
    const result = await new PersistentCache({ location: directory }).get('shared');
    assert.equal(typeof result.i, 'number');
    assert.equal(result.data, 'x'.repeat(100));
    assert(!(await fs.readdir(first.cacheDir)).some((name) => name.endsWith('.tmp')));
    assert.equal((await first.getStats()).writeErrors, 0);
  });

  it('amortizes maintenance instead of scanning once per write', async () => {
    const cache = new PersistentCache({ location: directory });
    for (let i = 0; i < 30; i++) await cache.set(`key-${i}`, i);
    const stats = await cache.getStats();
    assert(stats.maintenanceScans <= 2, `Unexpected scans: ${stats.maintenanceScans}`);
    assert.equal(stats.validEntries, 30);
  });

  it('coordinates byte budgets and atomic publication across separate Node workers', async () => {
    const worker = `const Cache = require(process.argv[1]);
      const cache = new Cache({location:process.argv[2], maxSize:'1KB'});
      (async () => { for(let i=0;i<4;i++) await cache.set(process.argv[3]+i,{data:'x'.repeat(150)});
      if((await cache.getStats()).writeErrors) process.exitCode=1; })().catch(error=>{console.error(error);process.exitCode=1;});`;
    await Promise.all(
      ['first', 'second'].map((name) =>
        promisify(execFile)(process.execPath, [
          '-e',
          worker,
          require.resolve('../src/cache/PersistentCache'),
          directory,
          name,
        ])
      )
    );
    const cache = new PersistentCache({ location: directory, maxSize: '1KB' });
    const files = await fs.readdir(cache.cacheDir);
    const sizes = await Promise.all(
      files.map(async (name) => (await fs.stat(path.join(cache.cacheDir, name))).size)
    );
    assert(sizes.reduce((sum, size) => sum + size, 0) <= 1024);
    for (const name of files.filter((name) => name.endsWith('.json'))) {
      assert.equal(
        JSON.parse(await fs.readFile(path.join(cache.cacheDir, name), 'utf8')).data.data,
        'x'.repeat(150)
      );
    }
  });

  it('reclaims a stale lock left by a dead PID without waiting for lockTimeoutMs', async () => {
    const cache = new PersistentCache({ location: directory, lockTimeoutMs: 5000 });
    const lockPath = path.join(cache.cacheDir, '.lock');
    await fs.mkdir(lockPath);
    await fs.writeFile(
      path.join(lockPath, 'owner.json'),
      JSON.stringify({ pid: 99999999, createdAt: Date.now() })
    );
    const start = Date.now();
    await cache.set('recovered', { ok: true });
    assert(Date.now() - start < 2000, 'Expected dead-PID lock to be reclaimed quickly');
    assert.deepEqual(await cache.get('recovered'), { ok: true });
  });

  it('sweeps expired entries before evicting live entries when over byte budget', async () => {
    const cache = new PersistentCache({
      location: directory,
      maxSize: '1KB',
      cleanupIntervalMs: 60000,
    });
    await cache.set('live', 'a'.repeat(300), 60000);
    await cache.set('short', 'b'.repeat(300), 5);
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    await cache.set('incoming', 'c'.repeat(300), 60000);
    assert.equal(await cache.get('live'), 'a'.repeat(300));
    assert.equal(await cache.get('incoming'), 'c'.repeat(300));
  });

  it('bumps generation when a write fails after evicting prior entries', async () => {
    const cache = new PersistentCache({ location: directory, maxSize: '1KB' });
    await cache.set('first', 'a'.repeat(350));
    await cache.set('second', 'b'.repeat(350));
    const genPath = path.join(cache.cacheDir, '.generation');
    const beforeGen = await fs.readFile(genPath, 'utf8');
    const originalWrite = cache._writeCacheFile.bind(cache);
    cache._writeCacheFile = async () => {
      throw new Error('simulated ENOSPC');
    };
    try {
      await cache.set('third', 'c'.repeat(350));
    } finally {
      cache._writeCacheFile = originalWrite;
    }
    const afterGen = await fs.readFile(genPath, 'utf8');
    assert.notEqual(afterGen, beforeGen);
    assert.equal(cache.writeErrors, 1);
  });

  it('coordinates concurrent two-process setMany() batches with a single lock and byte budget', async () => {
    const worker = `const Cache = require(process.argv[1]);
      const cache = new Cache({location:process.argv[2], maxSize:'4KB'});
      const prefix = process.argv[3];
      (async () => {
        const entries = Array.from({length: 12}, (_, i) => ({
          key: prefix + '-batch-' + i,
          data: { worker: prefix, idx: i, pad: 'x'.repeat(120) },
        }));
        await cache.setMany(entries);
        const stats = await cache.getStats();
        if (stats.writeErrors) process.exitCode = 1;
      })().catch(error => { console.error(error); process.exitCode = 1; });`;
    await Promise.all(
      ['alpha', 'beta'].map((name) =>
        promisify(execFile)(process.execPath, [
          '-e',
          worker,
          require.resolve('../src/cache/PersistentCache'),
          directory,
          name,
        ])
      )
    );
    const cache = new PersistentCache({ location: directory, maxSize: '4KB' });
    const files = await fs.readdir(cache.cacheDir);
    assert(!files.some((name) => name.endsWith('.tmp')));
    const sizes = await Promise.all(
      files.map(async (name) => (await fs.stat(path.join(cache.cacheDir, name))).size)
    );
    assert(sizes.reduce((sum, size) => sum + size, 0) <= 4096);
    const keys = [
      ...Array.from({ length: 12 }, (_, i) => `alpha-batch-${i}`),
      ...Array.from({ length: 12 }, (_, i) => `beta-batch-${i}`),
    ];
    const loaded = await cache.getMany(keys);
    assert(loaded.size > 0);
    for (const [key, value] of loaded) {
      assert.equal(value.pad, 'x'.repeat(120));
      assert(key.startsWith(`${value.worker}-batch-`));
    }
  });

  it('writes a setMany() batch with a single .lock acquisition and single .generation bump', async () => {
    const cache = new PersistentCache({ location: directory, maxSize: '1MB' });
    const genPath = path.join(cache.cacheDir, '.generation');
    await cache.set('seed', { ok: true });
    const beforeGen = await fs.readFile(genPath, 'utf8');
    let lockAcquisitions = 0;
    const origExclusive = cache._exclusive.bind(cache);
    cache._exclusive = (op) => {
      lockAcquisitions++;
      return origExclusive(op);
    };
    await cache.setMany([
      { key: 'm1', data: { v: 1 } },
      { key: 'm2', data: { v: 2 } },
      { key: 'm3', data: { v: 3 } },
    ]);
    const afterGen = await fs.readFile(genPath, 'utf8');
    assert.equal(lockAcquisitions, 1);
    assert.notEqual(afterGen, beforeGen);
    const found = await cache.getMany(['m1', 'm2', 'm3', 'missing']);
    assert.equal(found.size, 3);
    assert.deepEqual(found.get('m2'), { v: 2 });
  });
});
