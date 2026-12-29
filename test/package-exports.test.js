'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const proxyquire = require('proxyquire').noCallThru();

const root = path.resolve(__dirname, '..');

describe('Package exports, ESM named imports, browser cache stub, and lazy CLI', () => {
  it('exposes every CJS export as a native ESM named import without package.json#exports', () => {
    const pkg = require('../package.json');
    assert.equal(pkg.exports, undefined, 'package.json must not define a closed exports map');
    assert.equal(pkg.types, 'src/index.d.ts');

    const cjs = require('../src');
    assert.equal(cjs.default, cjs);
    const namedKeys = Object.keys(cjs).filter((key) => key !== 'default');
    assert.ok(namedKeys.length > 20);

    const entryUrl = pathToFileURL(path.join(root, 'src/index.js')).href;
    const script = [
      `import pkg, { ${namedKeys.join(', ')} } from ${JSON.stringify(entryUrl)};`,
      `const named = { ${namedKeys.join(', ')} };`,
      `for (const key of ${JSON.stringify(namedKeys)}) {`,
      '  if (named[key] !== pkg[key]) throw new Error(`ESM named export mismatch for ${key}`);',
      '}',
      'console.log("ESM_OK:" + Object.keys(named).length);',
    ].join('\n');

    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`ESM_OK:${namedKeys.length}`));
  });

  it('preserves deep CJS subpath requires', () => {
    const featureParser = require('../src/featureParser');
    assert.equal(typeof featureParser.parseBedText, 'function');
    const schema = require('../schema/variant_annotation.schema.json');
    assert.equal(schema.type, 'object');
  });

  it('falls back cleanly to memory cache when browser webpack stubs PersistentCache to {}', async () => {
    const pkg = require('../package.json');
    assert.equal(pkg.browser['./src/cache/PersistentCache.js'], false);

    const StubbedCacheManager = proxyquire('../src/cache/CacheManager', {
      './PersistentCache': {},
    });
    const manager = new StubbedCacheManager({
      memory: { maxSize: 10, ttl: 60000 },
      persistent: { enabled: true },
    });
    assert.equal(manager.persistentCache, null);
    await manager.set('k1', { ok: true });
    assert.deepEqual(await manager.get('k1'), { ok: true });
    const stats = await manager.getStats();
    assert.equal(stats.persistent.enabled, false);
    assert.equal(stats.memory.size, 1);
  });

  it('lazy-loads CLI helpers and processors in src/main.js for --version, --semver, and --help', () => {
    const mainPath = path.join(root, 'src/main.js');
    for (const flag of ['--version', '--semver', '--help']) {
      const probe = `
        const Module = require('node:module');
        const origLoad = Module._load;
        const loaded = [];
        Module._load = function(request, parent, isMain) {
          loaded.push(request);
          return origLoad.apply(this, arguments);
        };
        process.argv = [process.execPath, ${JSON.stringify(mainPath)}, ${JSON.stringify(flag)}];
        const origExit = process.exit;
        process.exit = (code = 0) => {
          process.stderr.write('LOADED:' + JSON.stringify(loaded) + '\\n');
          origExit(code);
        };
        process.on('beforeExit', () => {
          process.stderr.write('LOADED:' + JSON.stringify(loaded) + '\\n');
        });
        require(${JSON.stringify(mainPath)});
      `;
      const res = spawnSync(process.execPath, ['-e', probe], {
        cwd: root,
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.equal(res.status, 0, `${flag} failed: ${res.stderr}`);
      const match = res.stderr.match(/LOADED:(\[.*\])/);
      assert.ok(match, `Missing LOADED marker for ${flag}: ${res.stderr}`);
      const loaded = JSON.parse(match[1]);
      for (const heavy of [
        'axios',
        '@gmod/vcf',
        'acorn',
        './cli/helpers',
        './apiHelper',
        './cli/file',
        './cli/stream',
        './cli/vcfStream',
      ]) {
        assert.equal(loaded.includes(heavy), false, `${flag} eagerly loaded ${heavy}`);
      }
    }
  });
});
