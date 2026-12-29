'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const proxyquire = require('proxyquire').noCallThru();
const ts = require('typescript');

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

  it('declares only real runtime exports and namespace members in src/index.d.ts and passes strict tsc', () => {
    const dtsPath = path.join(root, 'src/index.d.ts');
    const sourceText = fs.readFileSync(dtsPath, 'utf8');
    const sf = ts.createSourceFile(dtsPath, sourceText, ts.ScriptTarget.Latest, true);
    const runtime = require('../src');

    const declaredTopLevel = new Set();
    /** @type {Map<string, string[]>} */
    const declaredNamespaces = new Map();

    for (const stmt of sf.statements) {
      const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!isExported) continue;
      if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        declaredTopLevel.add(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const name = decl.name.text;
          declaredTopLevel.add(name);
          if (decl.type && ts.isTypeLiteralNode(decl.type)) {
            const members = [];
            for (const member of decl.type.members) {
              if (
                (ts.isPropertySignature(member) || ts.isMethodSignature(member)) &&
                member.name &&
                (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
              ) {
                members.push(member.name.text);
              }
            }
            declaredNamespaces.set(name, members);
          }
        }
      }
    }

    const runtimeKeys = Object.keys(runtime)
      .filter((k) => k !== 'default')
      .sort();
    assert.deepEqual([...declaredTopLevel].sort(), runtimeKeys);

    for (const [ns, members] of declaredNamespaces) {
      assert.equal(typeof runtime[ns], 'object', `Runtime export ${ns} must be an object`);
      for (const member of members) {
        assert.equal(
          Object.hasOwn(runtime[ns], member),
          true,
          `src/index.d.ts declares ${ns}.${member}, which does not exist at runtime`
        );
      }
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-dts-check-'));
    try {
      const consumerFile = path.join(tmpDir, 'consumer.ts');
      const tsconfigFile = path.join(tmpDir, 'tsconfig.json');
      const indexImport = path.relative(tmpDir, path.join(root, 'src/index')).replace(/\\/g, '/');
      fs.writeFileSync(
        consumerFile,
        [
          `import VariantLinker, {`,
          `  analyzeVariant,`,
          `  cache,`,
          `  inheritance,`,
          `  apiHelper,`,
          `  processVariantLinking,`,
          `  readVariantsFromVcf,`,
          `  iterateVcfRecords,`,
          `  formatAnnotationsToVcf,`,
          `  parseGeneListText,`,
          `  buildFeatures,`,
          `  type AnalysisParams,`,
          `  type InheritanceResult,`,
          `  type RequestOptions,`,
          `  type Annotation,`,
          `} from ${JSON.stringify(indexImport)};`,
          `const reqOpts: RequestOptions = { liftoverMapConcurrency: 4, paced: true, cacheDir: '/tmp/vl' };`,
          `const params: AnalysisParams = { variant: 'rs1', clinicalColumns: true, includeClinicalColumns: true, requestOptions: reqOpts };`,
          `const _runMgr = cache.createRunCacheManager('/tmp/vl');`,
          `const _qc: string[] | undefined = ({} as InheritanceResult).qcWarnings;`,
          `const _fetch: Promise<unknown> = apiHelper.fetchApi('/map', { a: 1 }, false, 'GET', null, false, reqOpts);`,
          `const _reset: void = apiHelper.resetOriginScheduler();`,
          `const _inh = inheritance.analyzeInheritanceForSample([] as Annotation[], new Map(), null, null);`,
          `const _link = processVariantLinking('rs1', async () => [], async () => [], {}, {});`,
          `const _read = readVariantsFromVcf('a.vcf.gz', { maxDecompressedInputBytes: 1024 });`,
          `const _iter = iterateVcfRecords('a.vcf.gz', { parseGenotypes: false });`,
          `const _vcf: string = formatAnnotationsToVcf([], null, undefined, ['Allele']);`,
          `const _genes = parseGeneListText('BRCA1', 'panel.txt');`,
          `const _feat = buildFeatures({ geneLists: [{ source: 'panel.txt', genes: _genes }] });`,
          `void [VariantLinker, analyzeVariant, params, _runMgr, _qc, _fetch, _reset, _inh, _link, _read, _iter, _vcf, _feat];`,
        ].join('\n')
      );
      fs.writeFileSync(
        tsconfigFile,
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            types: [],
            target: 'ES2022',
            module: 'CommonJS',
            moduleResolution: 'node',
          },
          files: [consumerFile],
        })
      );
      const tscBin = require.resolve('typescript/bin/tsc');
      const res = spawnSync(process.execPath, [tscBin, '-p', tsconfigFile], {
        cwd: root,
        encoding: 'utf8',
        timeout: 20000,
      });
      if (res.error) throw res.error;
      assert.equal(res.status, 0, `strict tsc check failed:\n${res.stdout}\n${res.stderr}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
