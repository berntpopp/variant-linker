'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const sinon = require('sinon');
const { getValueByPath } = require('../src/utils/pathUtils');
const nock = require('nock');
const { analyzeVariant } = require('../src/variantLinkerCore');
const { clearCache } = require('../src/cache');
const { applyScoring, parseScoringConfig, readScoringConfigFromFiles } = require('../src/scoring');
const { filterAndFormatResults } = require('../src/variantLinkerProcessor');

describe('Scoring and path integrity', () => {
  it('produces the same scores when detailed debug diagnostics are enabled', () => {
    const debug = require('debug');
    const previous = debug.disable();
    const log = sinon.stub(debug, 'log');
    const config = parseScoringConfig(
      {
        variables: {
          'items.*.raw': { target: 'value', aggregator: 'max', default: 0 },
        },
      },
      { formulas: [{ score: 'value + 1' }] }
    );
    try {
      const quiet = applyScoring([{ items: [{ raw: 5 }] }], config)[0].score;
      debug.enable('variant-linker:*');
      assert.equal(applyScoring([{ items: [{ raw: 5 }] }], config)[0].score, quiet);
      assert.ok(log.called);
    } finally {
      log.restore();
      debug.enable(previous);
    }
  });
  it('returns values for terminal wildcards over arrays and objects', () => {
    assert.deepEqual(getValueByPath({ items: [2, 3] }, 'items.*'), [2, 3]);
    assert.deepEqual(getValueByPath({ items: { a: 2, b: 3 } }, 'items.*'), [2, 3]);
    assert.equal(getValueByPath({ items: [2] }, 'items.*'), 2);
    assert.deepEqual(getValueByPath({ items: [] }, 'items.*'), []);
  });

  it('avoids serializing values when debug logging is disabled', () => {
    const object = {
      target: 2,
      toJSON() {
        throw new Error('Serialization must remain lazy');
      },
    };
    assert.deepEqual(getValueByPath({ items: [object] }, 'items.*.target'), 2);
    const config = parseScoringConfig(
      {
        variables: {
          value: { target: 'scoreInput', condition: 'value.target', default: 0 },
        },
      },
      { formulas: [{ score: 'scoreInput + 1' }] }
    );
    assert.equal(applyScoring([{ value: object }], config)[0].score, 3);
  });

  it('reuses compiled formulas and conditions across records without reusing values', () => {
    const config = parseScoringConfig(
      {
        variables: {
          raw: { target: 'cachedInput', condition: 'value * 7.123', default: 0 },
        },
      },
      { formulas: [{ score: 'cachedInput + 9.321' }] }
    );
    const compiler = sinon.spy(require('acorn'), 'parse');
    try {
      const output = applyScoring([{ raw: 1 }, { raw: 2 }, { raw: 3 }], config);
      assert.deepEqual(
        output.map((value) => value.score),
        [1, 2, 3].map((value) => value * 7.123 + 9.321)
      );
      assert.equal(compiler.callCount, 2);
    } finally {
      compiler.restore();
    }
  });

  it('applies numeric aggregators and preserves array-valued unique defaults', () => {
    const uppercase = parseScoringConfig(
      { variables: { missing: { target: 'items', aggregator: 'UNIQUE', default: 5 } } },
      { formulas: [{ score: 'items.map(x=>x).length' }] }
    );
    assert.equal(applyScoring([{}], uppercase)[0].score, 1);
    const config = parseScoringConfig(
      {
        variables: {
          'items.*.x': { target: 'average', aggregator: 'average', default: 3 },
          'items.*.y': 'min:minimum|default:4',
          missing: { target: 'unique', aggregator: 'unique', default: [] },
        },
      },
      { formulas: [{ score: 'average + minimum + unique.length' }] }
    );
    assert.equal(
      applyScoring(
        [
          {
            items: [
              { x: 2, y: 9 },
              { x: 4, y: 7 },
            ],
          },
        ],
        config
      )[0].score,
      10
    );
    assert.equal(applyScoring([{}], config)[0].score, 7);
  });

  it('uses configured defaults after a condition error and propagates formula errors', () => {
    const config = parseScoringConfig(
      {
        variables: {
          missing: { target: 'fallback', condition: 'value.nonexistent()', default: 5 },
        },
      },
      { formulas: [{ score: 'fallback' }] }
    );
    const warning = sinon.stub(console, 'warn');
    try {
      assert.equal(applyScoring([{}], config)[0].score, 5);
      assert.equal(warning.callCount, 1);
    } finally {
      warning.restore();
    }
    const broken = parseScoringConfig(
      { variables: {} },
      { formulas: [{ score: 'notDeclared + 1' }] }
    );
    assert.throws(() => applyScoring([{}], broken), /notDeclared/);
  });

  it('handles nested wildcard lookups, scalar leaves and annotation context fallback', () => {
    assert.deepEqual(
      getValueByPath({ groups: [{ values: [1, 2] }, { values: [3, 4] }] }, 'groups.*.values.*'),
      [
        [1, 2],
        [3, 4],
      ]
    );
    assert.deepEqual(getValueByPath({ value: 4 }, 'value.*'), []);
    assert.equal(getValueByPath({}, 'missing'), undefined);
    assert.equal(getValueByPath({ transcript: {} }, 'transcript.score', { score: 4 }), 4);
    assert.equal(getValueByPath({ values: { a: { x: 2 }, b: {} } }, 'values.*.x'), 2);
  });

  it('does not leak transcript scores into cached API responses', async () => {
    const config = parseScoringConfig(
      { variables: { raw: 'raw' } },
      { transcriptLevel: [{ leaked_score: 'raw * 2' }] }
    );
    const request = nock('https://rest.ensembl.org')
      .post(/^\/vep\/homo_sapiens\/region/)
      .reply(200, [
        { input: '1 100 . A C . . .', transcript_consequences: [{ transcript_id: 'T1', raw: 5 }] },
      ]);
    const analyze = (extra) =>
      analyzeVariant({ variant: '1-100-A-C', cache: true, output: 'JSON', ...extra });
    clearCache();
    try {
      const scored = await analyze({ scoringConfig: config });
      const plain = await analyze({});
      assert.ok(request.isDone());
      assert.equal(scored.annotationData[0].transcript_consequences[0].leaked_score, 10);
      assert.deepEqual(plain.annotationData[0].transcript_consequences, [
        { transcript_id: 'T1', raw: 5 },
      ]);
    } finally {
      clearCache();
      nock.cleanAll();
    }
  });

  it('does not extract transcript variables without transcript-level formulas', () => {
    let reads = 0;
    const transcript = {
      get raw() {
        reads++;
        return 1;
      },
    };
    const config = parseScoringConfig(
      { variables: { raw: 'raw' } },
      { annotationLevel: [{ score: 'raw' }], transcriptLevel: [] }
    );
    const annotation = { raw: 4, transcript_consequences: [transcript] };
    assert.equal(applyScoring([annotation], config)[0].score, 4);
    assert.equal(annotation.score, 4);
    assert.equal(reads, 0);
  });

  describe('failed annotations', () => {
    const scoringConfig = readScoringConfigFromFiles(
      path.join(__dirname, '../scoring/nephro_variant_score')
    );
    const failed = (input) => ({
      input,
      originalInput: input,
      variantKey: input,
      error: 'No annotation returned for this input',
      transcript_consequences: [],
    });
    const intergenic = () => ({
      input: '5 1 . A G . . .',
      originalInput: '5-1-A-G',
      variantKey: '5-1-A-G',
      most_severe_consequence: 'intergenic_variant',
      intergenic_consequences: [{ impact: 'MODIFIER', consequence_terms: ['intergenic_variant'] }],
    });
    const scored = () =>
      applyScoring([failed('a'), failed('b'), failed('c'), intergenic()], scoringConfig);
    const format = (output, filter = null) =>
      filterAndFormatResults({ annotationData: scored(), meta: {} }, filter, output);

    it('leaves failed annotations unscored and still scores real intergenic results', () => {
      const [first, , , real] = scored();
      assert.deepEqual(first, failed('a'));
      assert.equal(typeof real.nephro_variant_score, 'number');
      assert.equal('nephro_variant_score' in JSON.parse(format('JSON')).annotationData[0], false);
    });

    for (const [output, delimiter] of [
      ['CSV', ','],
      ['TSV', '\t'],
    ]) {
      it(`keeps the ${output} score column when the first records failed`, () => {
        const [header, ...rows] = format(output)
          .split('\n')
          .map((line) => line.split(delimiter));
        const column = header.indexOf('NephroVariantScore');
        assert.notEqual(column, -1);
        assert.deepEqual(
          rows.map((row) => row[column] !== ''),
          [false, false, false, true]
        );
      });
    }

    afterEach(() => sinon.restore());

    it('does not match failed annotations in numeric score filters', () => {
      sinon.stub(console, 'warn');
      for (const criteria of [{ lt: 2 }, { gte: 0 }]) {
        const { annotationData } = JSON.parse(format('JSON', { nephro_variant_score: criteria }));
        assert.deepEqual(
          annotationData.map((annotation) => annotation.variantKey),
          ['5-1-A-G']
        );
      }
    });
  });
});
