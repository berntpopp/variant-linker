'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const proxyquire = require('proxyquire');
const { runCli } = require('./support/cli.cjs');
const { annotate, recode } = require('./support/fixture-api.cjs');
const { parseArguments } = require('../src/cli/arguments');
const { validateParams } = require('../src/cli/helpers');
const { prepareStream } = require('../src/cli/stream');

/** Start a deterministic local HTTP mock server on 127.0.0.1.
 * @param {(req: http.IncomingMessage, body: string, res: http.ServerResponse) => void} handler
 */
async function startMockServer(handler) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => handler(req, body, res));
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/** Build a minimal Ensembl GRCh37->GRCh38 /map response payload. */
function makeMapResponse(chrom, startPos, endPos, mappedPos) {
  return JSON.stringify({
    mappings: [
      {
        original: { seq_region_name: chrom, start: startPos, end: endPos, strand: 1 },
        mapped: {
          seq_region_name: chrom,
          start: mappedPos,
          end: mappedPos,
          strand: 1,
          coord_system: 'chromosome',
        },
      },
    ],
  });
}

describe('--failed-out, --cache-dir, and --clinical-columns CLI contracts', () => {
  let directory;
  const vcfHeader =
    '##fileformat=VCFv4.2\n' +
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Depth">\n' +
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n';

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-failed-out-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  describe('argument parsing and validation', () => {
    it('registers --failed-out, --cache-dir, and --clinical-columns', () => {
      const parsed = parseArguments([
        '--vcf-input',
        'in.vcf',
        '--stream',
        '--failed-out',
        'failed.vcf',
        '--cache-dir',
        '/tmp/vl-cache',
        '--clinical-columns',
        '--output',
        'TSV',
      ]);
      assert.equal(parsed.failedOut, 'failed.vcf');
      assert.equal(parsed.cacheDir, '/tmp/vl-cache');
      assert.equal(parsed.clinicalColumns, true);
    });

    it('rejects --failed-out in full-file mode', () => {
      const vcfPath = path.join(directory, 'input.vcf');
      const failedPath = path.join(directory, 'failed.vcf');
      fs.writeFileSync(vcfPath, vcfHeader);
      assert.throws(
        () =>
          validateParams({
            vcfInput: vcfPath,
            output: 'VCF',
            failedOut: failedPath,
          }),
        /--failed-out.*stream/i
      );
      assert.throws(
        () =>
          validateParams({
            variant: 'rs6025',
            output: 'JSON',
            failedOut: failedPath,
          }),
        /--failed-out.*stream/i
      );
    });

    it('rejects --failed-out aliasing --vcf-input, --variants-file, or --save via symlinks or hardlinks', () => {
      const inputVcf = path.join(directory, 'input.vcf');
      const saveVcf = path.join(directory, 'output.vcf');
      const variantsFile = path.join(directory, 'variants.txt');
      fs.writeFileSync(inputVcf, vcfHeader);
      fs.writeFileSync(saveVcf, '');
      fs.writeFileSync(variantsFile, 'rs6025\n');

      const symlinkToInput = path.join(directory, 'link-input.vcf');
      const symlinkToSave = path.join(directory, 'link-save.vcf');
      const hardlinkToInput = path.join(directory, 'hard-input.vcf');
      fs.symlinkSync(inputVcf, symlinkToInput);
      fs.symlinkSync(saveVcf, symlinkToSave);
      fs.linkSync(inputVcf, hardlinkToInput);

      for (const aliasPath of [inputVcf, symlinkToInput, hardlinkToInput]) {
        assert.throws(
          () =>
            validateParams({
              vcfInput: inputVcf,
              stream: true,
              output: 'VCF',
              failedOut: aliasPath,
            }),
          /alias|same file/i
        );
      }
      for (const aliasPath of [saveVcf, symlinkToSave]) {
        assert.throws(
          () =>
            validateParams({
              vcfInput: inputVcf,
              stream: true,
              output: 'VCF',
              save: saveVcf,
              failedOut: aliasPath,
            }),
          /alias|same file/i
        );
      }
      assert.throws(
        () =>
          validateParams({
            variantsFile,
            stream: true,
            output: 'TSV',
            failedOut: variantsFile,
          }),
        /alias|same file/i
      );

      // Non-existent save & failed-out resolving to same path via symlinked dir
      const realSubdir = path.join(directory, 'real');
      const linkSubdir = path.join(directory, 'link');
      fs.mkdirSync(realSubdir);
      fs.symlinkSync(realSubdir, linkSubdir);
      assert.throws(
        () =>
          validateParams({
            vcfInput: inputVcf,
            stream: true,
            output: 'VCF',
            outputFile: path.join(realSubdir, 'new-out.vcf'),
            failedOut: path.join(linkSubdir, 'new-out.vcf'),
          }),
        /alias|same file/i
      );
    });

    it('passes clinicalColumns through prepareStream', async () => {
      const streamParams = await prepareStream({
        output: 'TSV',
        clinicalColumns: true,
      });
      assert.equal(streamParams.clinicalColumns, true);
    });

    it('wires --cache-dir to requestOptions.cacheDir and implies cache=true in main.js', async () => {
      const cacheDir = path.join(directory, 'cache');
      const server = await startMockServer((req, body, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url?.includes('/variant_recoder/')) {
          res.end(JSON.stringify([recode('rs6025')]));
        } else {
          const parsed = JSON.parse(body || '{}');
          res.end(JSON.stringify((parsed.variants || []).map(annotate)));
        }
      });
      try {
        const res = await runCli(
          [
            '--variant',
            'rs6025',
            '--cache-dir',
            cacheDir,
            '--api-base-url',
            server.baseUrl,
            '--output',
            'JSON',
          ],
          '',
          { VL_TEST_FIXTURES: '0' }
        );
        assert.equal(res.code, 0, res.stderr);
        const parsed = JSON.parse(res.stdout);
        assert.equal(parsed.annotationData.length, 1);
      } finally {
        await server.close();
      }
    });
  });

  describe('stdin streaming dead-letter export and replay', () => {
    it('writes 0600 replayable native inputs on exhausted 503 chunk throw and single bad item, preserving stdout and exit code 1', async () => {
      let vepCalls = 0;
      const server = await startMockServer((req, body, res) => {
        if (req.url?.includes('/variant_recoder/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (req.method === 'GET') {
            const id = decodeURIComponent(req.url.split('?')[0].split('/').pop() || '');
            const value = recode(id);
            const alleles = { ...value };
            delete alleles.input;
            res.end(JSON.stringify([alleles]));
            return;
          }
          const parsed = JSON.parse(body || '{}');
          const ids = parsed.ids || [];
          res.end(JSON.stringify(ids.map(recode)));
          return;
        }
        if (req.url?.includes('/vep/')) {
          vepCalls++;
          const parsed = JSON.parse(body || '{}');
          // Force first chunk (1-100-A-G) to fail with 503 on every retry
          if ((parsed.variants || []).some((v) => v.includes('100'))) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Service Unavailable' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify((parsed.variants || []).map(annotate)));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const failedOut = path.join(directory, 'failed-stdin.txt');
      const configPath = path.join(directory, 'fast-retry.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({ requestOptions: { maxRetries: 1, maxRetryDelayMs: 5 } })
      );
      const stdinPayload = '1-100-A-G\nrs6025\nrs_nonexistent_999\n';

      try {
        // Baseline without --failed-out to verify stdout bytes are identical
        const baseline = await runCli(
          [
            '--config',
            configPath,
            '--api-base-url',
            server.baseUrl,
            '--chunk-size',
            '1',
            '--output',
            'TSV',
          ],
          stdinPayload,
          { VL_TEST_FIXTURES: '0' }
        );
        assert.equal(baseline.code, 1);

        const withFailed = await runCli(
          [
            '--config',
            configPath,
            '--api-base-url',
            server.baseUrl,
            '--chunk-size',
            '1',
            '--failed-out',
            failedOut,
            '--output',
            'TSV',
          ],
          stdinPayload,
          { VL_TEST_FIXTURES: '0' }
        );
        assert.equal(withFailed.code, 1);
        assert.equal(withFailed.stdout, baseline.stdout);
        assert.match(withFailed.stderr, /Failed inputs: 2/);
        assert.ok(vepCalls > 0);

        if (process.platform !== 'win32') {
          const mode = fs.statSync(failedOut).mode & 0o777;
          assert.equal(mode, 0o600);
        }

        const content = fs.readFileSync(failedOut, 'utf8');
        const dataLines = content
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        // No trailing TSV columns — exact originalInput strings only
        assert.deepEqual(dataLines, ['1-100-A-G', 'rs_nonexistent_999']);
        assert.ok(!dataLines.some((l) => l.includes('\t')));

        // Full --variants-file replay round-trip using the dead-letter file directly
        const replayServer = await startMockServer((req, body, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (req.url?.includes('/variant_recoder/')) {
            const parsed = JSON.parse(body || '{}');
            res.end(
              JSON.stringify(
                (parsed.ids || []).map((id) =>
                  id === 'rs_nonexistent_999'
                    ? {
                        input: id,
                        T: {
                          input: id,
                          id: [id],
                          vcf_string: ['1-200-A-T'],
                          hgvsg: ['1:g.200A>T'],
                        },
                      }
                    : recode(id)
                )
              )
            );
          } else {
            const parsed = JSON.parse(body || '{}');
            res.end(JSON.stringify((parsed.variants || []).map(annotate)));
          }
        });
        try {
          const replay = await runCli(
            [
              '--variants-file',
              failedOut,
              '--api-base-url',
              replayServer.baseUrl,
              '--output',
              'JSON',
            ],
            '',
            { VL_TEST_FIXTURES: '0' }
          );
          assert.equal(replay.code, 0, replay.stderr);
          const replayJson = JSON.parse(replay.stdout);
          assert.deepEqual(
            replayJson.annotationData.map((a) => a.originalInput),
            ['1-100-A-G', 'rs_nonexistent_999']
          );
        } finally {
          await replayServer.close();
        }
      } finally {
        await server.close();
      }
    });

    it('redacts credentials in # error comment lines and treats failed-out write errors as fatal', async () => {
      const { openFailedWriter } = require('../src/cli/stream');
      assert.equal(typeof openFailedWriter, 'function');
      const failedPath = path.join(directory, 'redacted.txt');
      const writer = await openFailedWriter(failedPath);
      try {
        await writer.writeInputs(
          ['rs6025'],
          new Error('Proxy https://alice:secret123@proxy.example:8080 failed\ninjected-line')
        );
        await writer.close();
      } finally {
        writer.destroy();
      }
      const content = fs.readFileSync(failedPath, 'utf8');
      assert.ok(!content.includes('secret123'));
      assert.ok(content.includes('[redacted]'));
      assert.deepEqual(
        content
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#')),
        ['rs6025']
      );

      // Fatal write error on failedWriter propagates instead of being swallowed
      const { processAndOutputChunk: chunkRunner } = proxyquire('../src/cli/stream', {
        '../variantLinkerCore': {
          analyzeVariant: async () => {
            throw new Error('503 boom');
          },
        },
      });
      await assert.rejects(
        () =>
          chunkRunner(['rs6025'], true, {
            output: 'TSV',
            isStreaming: true,
            streamState: { failed: 0 },
            columnConfig: [],
            failedWriter: {
              writeInputs: async () => {
                throw new Error('ENOSPC: no space left on device');
              },
              writeVcfEntries: async () => {},
              close: async () => {},
              destroy: () => {},
            },
          }),
        /ENOSPC/
      );
    });
  });

  describe('VCF --stream dead-letter export, liftover failures, multiallelic/duplicate rows, and replay', () => {
    it('exports original VCF header + complete original VCF lines deduplicated by originalRecordId for multiallelic, duplicate, and partial/total hg19tohg38 liftover failures', async () => {
      // 1) Partial liftover failure on multiallelic & duplicate VCF rows
      const inputVcf = path.join(directory, 'hg19.vcf');
      const vcfRows = [
        '1\t1000\trs1\tA\tC,G\t50\tPASS\tDP=30', // multiallelic: 1000 lifts for A>C, fails VEP for A>G? Or fails liftover for whole site
        '1\t2000\trs2\tG\tA\t40\tPASS\tDP=20', // fails liftover (no mapping)
        '1\t2000\trs2_dup\tG\tA\t45\tPASS\tDP=25', // duplicate key of line 2 (different originalRecordId!)
        '1\t3000\trs3\tC\tT\t60\tPASS\tDP=40', // succeeds liftover + VEP
      ];
      fs.writeFileSync(inputVcf, vcfHeader + vcfRows.join('\n') + '\n');

      const server = await startMockServer((req, body, res) => {
        const decodedUrl = decodeURIComponent(req.url || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (decodedUrl.includes('/map/human/GRCh37/')) {
          if (decodedUrl.includes('1:2000..2000') || decodedUrl.includes('1:2000-2000')) {
            res.end(JSON.stringify({ mappings: [] }));
            return;
          }
          const match = decodedUrl.match(/GRCh37\/([^:]+):(\d+)(?:\.\.|-)(\d+)/);
          const chrom = match ? match[1] : '1';
          const startPos = match ? Number(match[2]) : 0;
          const endPos = match ? Number(match[3]) : 0;
          res.end(makeMapResponse(chrom, startPos, endPos, startPos + 10000));
          return;
        }
        if (decodedUrl.includes('/sequence/region/human')) {
          if (req.method === 'POST') {
            const parsed = JSON.parse(body || '{}');
            const seqByPos = { 11000: 'A', 13000: 'C' };
            res.end(
              JSON.stringify(
                (parsed.regions || []).map((region) => {
                  const m = region.match(/:(\d+)(?:\.\.|-)/);
                  const pos = m ? Number(m[1]) : 0;
                  return { query: region, seq: seqByPos[pos] || 'A' };
                })
              )
            );
            return;
          }
          const m = decodedUrl.match(/:(\d+)(?:\.\.|-)/);
          const pos = m ? Number(m[1]) : 0;
          res.end(JSON.stringify({ seq: pos === 11000 ? 'A' : 'C' }));
          return;
        }
        if (decodedUrl.includes('/vep/')) {
          const parsed = JSON.parse(body || '{}');
          res.end(
            JSON.stringify(
              (parsed.variants || []).map((v) =>
                v.includes('11000') && v.includes(' G ')
                  ? { input: v, error: 'Simulated VEP allele error' }
                  : annotate(v)
              )
            )
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const failedVcf = path.join(directory, 'failed-hg19.vcf');
      const mainOut = path.join(directory, 'main-out.vcf');
      try {
        const res = await runCli(
          [
            '--vcf-input',
            inputVcf,
            '--stream',
            '--assembly',
            'hg19tohg38',
            '--api-base-url',
            server.baseUrl,
            '--output',
            'VCF',
            '--save',
            mainOut,
            '--failed-out',
            failedVcf,
          ],
          '',
          { VL_TEST_FIXTURES: '0' }
        );
        assert.equal(res.code, 1);
        if (process.platform !== 'win32') {
          assert.equal(fs.statSync(failedVcf).mode & 0o777, 0o600);
        }

        const failedText = fs.readFileSync(failedVcf, 'utf8');
        const failedHeaders = failedText.split('\n').filter((l) => l.startsWith('#'));
        const failedData = failedText.split('\n').filter((l) => l && !l.startsWith('#'));
        assert.deepEqual(failedHeaders, vcfHeader.trimEnd().split('\n'));
        // Multiallelic row (1000, A>G failed VEP -> emitted ONCE) + BOTH duplicate rows at 2000 (liftover failed)
        assert.deepEqual(failedData, [vcfRows[0], vcfRows[1], vcfRows[2]], res.stderr);

        // Replay failedVcf directly via --vcf-input --stream on a healthy server
        const replayRes = await runCli(
          ['--vcf-input', failedVcf, '--stream', '--output', 'VCF'],
          '',
          { VL_TEST_FIXTURES: '1' }
        );
        assert.equal(replayRes.code, 0, replayRes.stderr);
        const replayData = replayRes.stdout.split('\n').filter((l) => l && !l.startsWith('#'));
        assert.equal(replayData.length, 3);
      } finally {
        await server.close();
      }
    });

    it('exports all records in a chunk when total hg19tohg38 liftover fails ("No variants could be lifted")', async () => {
      const inputVcf = path.join(directory, 'all-unmapped.vcf');
      const rows = ['1\t2000\trsA\tA\tC,G\t50\tPASS\t.', '1\t2001\t.\tT\t.\t.\tPASS\t.'];
      fs.writeFileSync(inputVcf, vcfHeader + rows.join('\n') + '\n');
      const failedVcf = path.join(directory, 'all-failed.vcf');

      const server = await startMockServer((req, _body, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ mappings: [] }));
      });
      try {
        const res = await runCli(
          [
            '--vcf-input',
            inputVcf,
            '--stream',
            '--assembly',
            'hg19tohg38',
            '--api-base-url',
            server.baseUrl,
            '--output',
            'VCF',
            '--failed-out',
            failedVcf,
          ],
          '',
          { VL_TEST_FIXTURES: '0' }
        );
        assert.equal(res.code, 1);
        const failedData = fs
          .readFileSync(failedVcf, 'utf8')
          .split('\n')
          .filter((l) => l && !l.startsWith('#'));
        // Multiallelic row deduplicated by originalRecordId + passthrough row preserved
        assert.deepEqual(failedData, rows);
      } finally {
        await server.close();
      }
    });

    it('handles stdin partial and total hg19tohg38 liftover failures mapped back to original hg19 inputs', async () => {
      const failedPath = path.join(directory, 'failed-hg19-stdin.txt');
      const server = await startMockServer((req, _body, res) => {
        const decodedUrl = decodeURIComponent(req.url || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (decodedUrl.includes('/map/human/GRCh37/')) {
          if (decodedUrl.includes('1:2000..2000') || decodedUrl.includes('1:2000-2000')) {
            res.end(JSON.stringify({ mappings: [] }));
            return;
          }
          res.end(makeMapResponse('1', 3000, 3000, 13000));
          return;
        }
        if (req.url?.includes('/sequence/region/human')) {
          res.end(JSON.stringify({ seq: 'C' }));
          return;
        }
        if (req.url?.includes('/vep/')) {
          res.end(JSON.stringify([annotate('1 13000 . C T . . .')]));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const res = await runCli(
          [
            '--assembly',
            'hg19tohg38',
            '--api-base-url',
            server.baseUrl,
            '--failed-out',
            failedPath,
            '--output',
            'JSON',
          ],
          '1-2000-G-A\n1-3000-C-T\n',
          { VL_TEST_FIXTURES: '0' }
        );
        assert.equal(res.code, 1);
        const dataLines = fs
          .readFileSync(failedPath, 'utf8')
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        assert.deepEqual(dataLines, ['1-2000-G-A']);
      } finally {
        await server.close();
      }
    });
  });
});
