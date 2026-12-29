'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Debug = require('debug');
const {
  detectScoringFields,
  getDefaultColumnConfig,
  flattenAnnotationData,
} = require('../src/dataExtractor');
const { formatVcfCsqString } = require('../src/output/csq');
const { jsonApiFilter, filterAndFormatResults } = require('../src/variantLinkerProcessor');
const { applyScoring } = require('../src/scoring');
const { mergeParams, enableDebugging, validateParams } = require('../src/cli/helpers');
const { parseArguments } = require('../src/cli/arguments');
const { prepareStream } = require('../src/cli/stream');
const { validateSchemaOrgOutput, mapOutputToSchemaOrg } = require('../src/schemaMapper');
const { getVersionDetails } = require('../src/version');

describe('CLI, Scoring, Output and Schema audit regressions', function () {
  this.timeout(20000);
  let directory;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-audit-reg-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('extracts consequence-level CADD scores and falls back to top-level cadd_phred', () => {
    const config = getDefaultColumnConfig();
    const rows = flattenAnnotationData(
      [
        {
          originalInput: '1-100-A-C',
          transcript_consequences: [{ transcript_id: 'T1', cadd_phred: 25.4 }],
        },
        {
          originalInput: '1-200-A-G',
          cadd_phred: 18.2,
          transcript_consequences: [{ transcript_id: 'T2' }],
        },
        {
          originalInput: '1-300-C-T',
          cadd_phred: 12.1,
        },
      ],
      config
    );
    assert.equal(rows[0].CADD, 25.4);
    assert.equal(rows[1].CADD, 18.2);
    assert.equal(rows[2].CADD, 12.1);
  });

  it('excludes vcfInfo, liftedFrom, cadd_phred and gene_symbol from detected scoring fields and avoids duplicate headers', () => {
    const detected = detectScoringFields([
      {
        variantKey: '1-100-A-C',
        vcfInfo: undefined,
        liftedFrom: '1-100-A-C',
        cadd_phred: 20,
        gene_symbol: ['GENE1'],
        nephro_variant_score: 0.9,
      },
    ]);
    assert.deepEqual(detected, ['nephro_variant_score']);

    const columns = getDefaultColumnConfig({
      scoringFields: ['gene_symbol', 'nephro_variant_score'],
      transcriptScoringFields: ['impact', 'transcript_cnv_impact'],
    });
    const headers = columns.map((col) => col.header);
    assert.equal(headers.filter((h) => h === 'GeneSymbol').length, 1);
    assert.equal(headers.filter((h) => h === 'Impact').length, 1);
    assert.ok(headers.includes('NephroVariantScore'));
    const transcriptCol = columns.find((col) => col.header === 'TranscriptCnvImpact');
    assert.ok(transcriptCol);
    assert.equal(transcriptCol.isConsequenceLevel, true);
  });

  it('evaluates ne and nin on array fields with every() semantics and rejects array filterParam', () => {
    const rows = [
      { id: 1, consequence_terms: ['missense_variant', 'splice_region_variant'] },
      { id: 2, consequence_terms: ['synonymous_variant'] },
      { id: 3, consequence_terms: [] },
    ];
    assert.deepEqual(
      jsonApiFilter(rows, { consequence_terms: { ne: 'missense_variant' } }).map((r) => r.id),
      [2, 3]
    );
    assert.deepEqual(
      jsonApiFilter(rows, { consequence_terms: { nin: ['missense_variant'] } }).map((r) => r.id),
      [2, 3]
    );
    assert.deepEqual(
      jsonApiFilter(rows, { consequence_terms: { eq: 'missense_variant' } }).map((r) => r.id),
      [1]
    );
    assert.throws(
      () =>
        filterAndFormatResults({ annotationData: [], meta: { stepsPerformed: [] } }, [], 'JSON'),
      /Filter parameter/
    );
  });

  it('captures logs from all namespaces in --log_file with formatted arguments and enables variant-linker:* at level 3', async () => {
    const logFile = path.join(directory, 'debug.log');
    const previousNamespaces = Debug.disable();
    const previousLog = Debug.log;
    let teardown;
    try {
      teardown = enableDebugging(3, logFile);
      const otherLogger = Debug('variant-linker:core');
      otherLogger('processed %s count=%d', 'rs123', 42);
      if (typeof teardown === 'function') await teardown();
    } finally {
      Debug.log = previousLog;
      Debug.enable(previousNamespaces);
    }
    const content = fs.readFileSync(logFile, 'utf8');
    assert.match(content, /variant-linker:core/);
    assert.match(content, /processed rs123 count=42/);
    assert.doesNotMatch(content, /%s|%d/);
  });

  it('preserves config.debug when -d is not passed on CLI', () => {
    const cliArgs = parseArguments(['--variant', '1-100-A-C']);
    const merged = mergeParams({ debug: 2 }, cliArgs);
    assert.equal(merged.debug, 2);
    const overridden = mergeParams({ debug: 2 }, parseArguments(['--variant', '1-100-A-C', '-d']));
    assert.equal(overridden.debug, 1);
  });

  it('accepts stdin streaming, MT, colon coordinates and trailing commas in hg19tohg38 validation, and rejects bad requestOptions upfront', () => {
    for (const params of [
      { isStreaming: true, assembly: 'hg19tohg38', output: 'JSON' },
      { variant: 'MT-100-A-G', assembly: 'hg19tohg38', output: 'JSON' },
      { variant: '1:100:A:G', assembly: 'hg19tohg38', output: 'JSON' },
      { variants: '1-100-A-G,2:200:C:T,', assembly: 'hg19tohg38', output: 'JSON' },
    ]) {
      assert.doesNotThrow(() => validateParams(params));
    }
    assert.throws(
      () =>
        validateParams({
          variant: '1-100-A-C',
          output: 'JSON',
          requestOptions: { timeoutMs: -5 },
        }),
      /timeoutMs/
    );
    assert.throws(
      () =>
        validateParams({
          variant: '1-100-A-C',
          output: 'JSON',
          requestOptions: { timeoutMs: Number.NaN },
        }),
      /timeoutMs/
    );
  });

  it('lets explicit --assembly hg19 take precedence over ENSEMBL_BASE_URL while preserving ENSEMBL_BASE_URL when assembly is omitted', () => {
    const run = (args, env = {}) => {
      const child = spawnSync(
        process.execPath,
        [
          '-e',
          `
          const file = require.resolve('./src/cli/file');
          require.cache[file] = { id:file, filename:file, loaded:true, exports:{processFileBased: async params => console.log(JSON.stringify({assembly:params.assembly, requestOptions:params.requestOptions}))} };
          process.argv = ['node','src/main.js',...JSON.parse(process.env.VL_TEST_ARGS)];
          require('./src/main.js');
        `,
        ],
        {
          encoding: 'utf8',
          timeout: 15000,
          env: {
            ...process.env,
            ENSEMBL_BASE_URL: 'https://environment.test',
            ...env,
            VL_TEST_ARGS: JSON.stringify(['--variant', '1-100-A-C', ...args]),
          },
        }
      );
      assert.equal(child.status, 0, child.stderr + child.stdout);
      return JSON.parse(child.stdout);
    };
    const explicitHg19 = run(['--assembly', 'hg19']);
    assert.equal(explicitHg19.assembly, 'hg19');
    assert.equal(explicitHg19.requestOptions.baseUrl, undefined);

    const explicitUrlWithHg19 = run([
      '--assembly',
      'hg19',
      '--api-base-url',
      'https://custom.test',
    ]);
    assert.equal(explicitUrlWithHg19.requestOptions.baseUrl, 'https://custom.test');

    const defaultAssembly = run([]);
    assert.equal(defaultAssembly.requestOptions.baseUrl, 'https://environment.test');
  });

  it('loads camelCase scoringConfigPath in prepareStream and marks transcriptLevel scores as consequence-level', async () => {
    const cnvScoringDir = path.resolve(__dirname, '../scoring/cnv_score_example');
    const prepared = await prepareStream({
      output: 'TSV',
      scoringConfigPath: cnvScoringDir,
    });
    assert.ok(prepared.scoringConfig);
    const annCol = prepared.columnConfig.find((col) => col.header === 'CnvPathogenicityScore');
    const txCol = prepared.columnConfig.find((col) => col.header === 'TranscriptCnvImpact');
    assert.ok(annCol);
    assert.equal(annCol.isConsequenceLevel, false);
    assert.ok(txCol);
    assert.equal(txCol.isConsequenceLevel, true);

    const annotated = applyScoring(
      [
        {
          originalInput: '1:100-70000:DEL',
          dosage_sensitivity: { phaplo: 3, ptriplo: 0 },
          phenotypes: ['phenotype'],
          transcript_consequences: [
            {
              transcript_id: 'T1',
              consequence_terms: ['feature_truncation'],
              bp_overlap: 60000,
            },
          ],
        },
      ],
      prepared.scoringConfig
    );
    const formatted = filterAndFormatResults(
      { annotationData: annotated, meta: { stepsPerformed: [] } },
      null,
      'TSV',
      prepared
    );
    assert.equal(typeof formatted, 'object');
    assert.match(formatted.data, /HIGH_IMPACT/);
  });

  it('includes transcriptLevel scoring columns in non-streaming TSV output when scoringConfigPath is used', async () => {
    const sinon = require('sinon');
    const axios = require('axios').default;
    const { analyzeVariant } = require('../src/variantLinkerCore');
    const { processFileBased } = require('../src/cli/file');
    const metaScoreDir = path.resolve(__dirname, '../scoring/meta_score_example');
    const stub = sinon.stub(axios, 'post').resolves({
      data: [
        {
          input: '1 100 . A G . . .',
          seq_region_name: '1',
          start: 100,
          end: 100,
          strand: 1,
          allele_string: 'A/G',
          most_severe_consequence: 'missense_variant',
          colocated_variants: [{ frequencies: { gnomade: 0.001, gnomadg: 0.002 } }],
          transcript_consequences: [
            {
              transcript_id: 'ENST00001',
              gene_symbol: 'TP53',
              impact: 'MODERATE',
              consequence_terms: ['missense_variant'],
              cadd_phred: 25,
            },
          ],
        },
      ],
      headers: {},
    });
    try {
      const apiTsv = await analyzeVariant({
        variant: '1-100-A-G',
        scoringConfigPath: metaScoreDir,
        output: 'TSV',
      });
      assert.equal(typeof apiTsv, 'string');
      const [apiHeader, apiRow] = apiTsv.split('\n');
      assert.ok(apiHeader.split('\t').includes('MetaScore'), `Missing MetaScore in: ${apiHeader}`);
      assert.equal(apiRow.split('\t')[apiHeader.split('\t').indexOf('MetaScore')], '123.4');

      const outFile = path.join(directory, 'meta.tsv');
      await processFileBased({
        variant: '1-100-A-G',
        scoring_config_path: metaScoreDir,
        output: 'TSV',
        save: outFile,
      });
      const cliTsv = fs.readFileSync(outFile, 'utf8').trim();
      const [cliHeader, cliRow] = cliTsv.split('\n');
      assert.ok(cliHeader.split('\t').includes('MetaScore'), `Missing MetaScore in: ${cliHeader}`);
      assert.equal(cliRow.split('\t')[cliHeader.split('\t').indexOf('MetaScore')], '123.4');
    } finally {
      stub.restore();
    }
  });

  it('passes aggregated finalValue into condition when both aggregator and condition are specified', () => {
    const scored = applyScoring([{ transcript_consequences: [{ score: 0.95 }, { score: 0.2 }] }], {
      variables: {
        'transcript_consequences.*.score': {
          target: 'high',
          aggregator: 'max',
          condition: 'value > 0.8 ? 1 : 0',
          default: 0,
        },
      },
      formulas: { annotationLevel: [{ result: 'high' }], transcriptLevel: [] },
    });
    assert.equal(scored[0].result, 1);
  });

  it('computes scoped aggregates once per annotation rather than once per transcript', () => {
    let getterReads = 0;
    const annotation = {
      get shared_metric() {
        getterReads++;
        return 10;
      },
      transcript_consequences: Array.from({ length: 5 }, (_, index) => ({
        transcript_id: `T${index}`,
        cadd_phred: index + 1,
      })),
    };
    const result = applyScoring([annotation], {
      variables: {
        aggregates: { shared_metric: 'shared' },
        transcriptFields: { cadd_phred: 'cadd' },
      },
      formulas: {
        annotationLevel: [],
        transcriptLevel: [{ tx_score: 'shared + cadd' }],
      },
    });
    assert.deepEqual(
      result[0].transcript_consequences.map((tc) => tc.tx_score),
      [11, 12, 13, 14, 15]
    );
    assert.equal(getterReads, 1);
  });

  it('emits compact JSON directly in streaming mode and preserves non-mutated source without deep cloning', () => {
    const input = {
      meta: { stepsPerformed: [] },
      annotationData: [
        {
          input: '1-100-A-C',
          transcript_consequences: [{ transcript_id: 'T1', impact: 'HIGH' }],
        },
      ],
    };
    const compact = filterAndFormatResults(input, null, 'JSON', { isStreaming: true });
    assert.equal(typeof compact, 'string');
    assert.equal(compact.includes('\n'), false);
    assert.deepEqual(JSON.parse(compact).annotationData, input.annotationData);
  });

  it('formats VCF CSQ strings identically without mutating or spreading annotation objects', () => {
    const annotation = {
      existing_variation: ['rs1', 'rs2'],
      transcript_consequences: [
        {
          consequence_terms: ['missense_variant'],
          impact: 'MODERATE',
          gene_symbol: 'GENE1',
          gene_id: 'ENSG1',
          feature_type: 'Transcript',
          transcript_id: 'ENST1',
          biotype: 'protein_coding',
          protein_start: 10,
          protein_end: 12,
        },
      ],
    };
    const csq = formatVcfCsqString(
      annotation,
      ['Allele', 'Consequence', 'IMPACT', 'SYMBOL', 'Protein_position', 'Existing_variation'],
      'G'
    );
    assert.equal(csq, 'G|missense_variant|MODERATE|GENE1|10-12|rs1%26rs2');
  });

  it('validates runtime InheritanceResult shape against variant_annotation.schema.json', () => {
    const payload = mapOutputToSchemaOrg({
      meta: {
        input: '1-100-A-C',
        inputFormat: 'VCF',
        stepsPerformed: ['done'],
        startTime: '2026-01-01T00:00:00.000Z',
        endTime: '2026-01-01T00:00:00.000Z',
        durationMs: 1,
        recoderCalled: false,
      },
      annotationData: [
        {
          deducedInheritancePattern: {
            prioritizedPattern: 'de_novo',
            possiblePatterns: ['de_novo'],
            segregationStatus: { de_novo: 'segregates' },
          },
        },
      ],
    });
    assert.doesNotThrow(() => validateSchemaOrgOutput(payload));
    const invalid = {
      ...payload,
      annotationData: [{ deducedInheritancePattern: { possiblePatterns: 'not-an-array' } }],
    };
    assert.throws(() => validateSchemaOrgOutput(invalid), /Schema\.org output validation failed/);
  });

  it('parses package version details without external semver', () => {
    const details = getVersionDetails();
    assert.match(details.version, /^\d+\.\d+\.\d+/);
    assert.equal(typeof details.major, 'number');
    assert.equal(typeof details.minor, 'number');
    assert.equal(typeof details.patch, 'number');
    assert.ok(Array.isArray(details.prerelease));
    assert.ok(Array.isArray(details.build));
  });

  it('guards readScoringConfigFromFiles and outputResults when fs is an empty browser/worker stub', () => {
    const proxyquire = require('proxyquire').noCallThru();
    const workerScoring = proxyquire('../src/scoring', { fs: {} });
    assert.throws(
      () => workerScoring.readScoringConfigFromFiles('/tmp'),
      /requires Node's fs module/
    );
    const workerProcessor = proxyquire('../src/variantLinkerProcessor', { fs: {} });
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      workerProcessor.outputResults('{}', 'out.json');
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(warnings.some((msg) => msg.includes('not supported in a browser')));
  });

  it('shows help instead of a JSON error when invoked with no arguments on a TTY, while still allowing piped stdin', () => {
    const ttyRun = spawnSync(
      process.execPath,
      [
        '-e',
        `
        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        process.argv = ['node', 'src/main.js'];
        require('./src/main.js');
      `,
      ],
      { encoding: 'utf8', timeout: 10000 }
    );
    assert.notEqual(ttyRun.status, 0);
    assert.match(ttyRun.stderr, /Usage: variant-linker/);
    assert.doesNotMatch(ttyRun.stderr, /At least one variant source is required/);

    const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      const pipedArgs = parseArguments([]);
      assert.equal(pipedArgs.debug, 0);
    } finally {
      if (originalIsTTY) Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
      else delete process.stdin.isTTY;
    }
  });
});
