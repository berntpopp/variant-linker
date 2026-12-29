'use strict';

const assert = require('node:assert/strict');
const scoring = require('../src/scoring');
const { formatVcfCsqString } = require('../src/output/csq');

describe('Scoring CPU safety, hot-loop correctness, and CSQ fast-path', () => {
  describe('Large array aggregation stack safety (>65,536 elements)', () => {
    it('computes max, min, and avg over 200,000-element numeric arrays without RangeError', () => {
      const size = 200000;
      const values = new Array(size);
      for (let i = 0; i < size; i++) {
        values[i] = i - 100000;
      }

      const annotations = [{ metrics: values }];
      const config = {
        variables: {
          metrics: 'max:max_val|default:0',
        },
        formulas: {
          annotationLevel: [{ max_score: 'max_val' }],
          transcriptLevel: [],
        },
      };

      const maxResult = scoring.applyScoring(annotations, config);
      assert.equal(maxResult[0].max_score, 99999);

      const minAnnotations = [{ metrics: values }];
      const minConfig = {
        variables: {
          metrics: 'min:min_val|default:0',
        },
        formulas: {
          annotationLevel: [{ min_score: 'min_val' }],
          transcriptLevel: [],
        },
      };
      const minResult = scoring.applyScoring(minAnnotations, minConfig);
      assert.equal(minResult[0].min_score, -100000);

      const avgAnnotations = [{ metrics: values }];
      const avgConfig = {
        variables: {
          metrics: 'avg:avg_val|default:0',
        },
        formulas: {
          annotationLevel: [{ avg_score: 'avg_val' }],
          transcriptLevel: [],
        },
      };
      const avgResult = scoring.applyScoring(avgAnnotations, avgConfig);
      assert.equal(avgResult[0].avg_score, -0.5);
    });

    it('preserves NaN semantics for loop-based max and min', () => {
      const annotations = [{ metrics: [1, 'not-a-number', 5] }];
      const result = scoring.applyScoring(annotations, {
        variables: {
          metrics: { target: 'max_val', aggregator: 'max', default: 0 },
        },
        formulas: {
          annotationLevel: [{ max_score: 'max_val' }],
          transcriptLevel: [],
        },
      });
      assert.ok(Number.isNaN(result[0].max_score));

      const minResult = scoring.applyScoring([{ metrics: [1, 'not-a-number', 5] }], {
        variables: {
          metrics: { target: 'min_val', aggregator: 'min', default: 0 },
        },
        formulas: {
          annotationLevel: [{ min_score: 'min_val' }],
          transcriptLevel: [],
        },
      });
      assert.ok(Number.isNaN(minResult[0].min_score));
    });
  });

  describe('Mutable scoringConfig safety (no stale plan cache)', () => {
    it('reflects mutated scoringConfig variables and formulas immediately between applyScoring calls', () => {
      const scoringConfig = {
        variables: {
          score_a: 'val|default:0',
        },
        formulas: {
          annotationLevel: [{ total: 'val * 2' }],
          transcriptLevel: [{ tx_total: 'val + 1' }],
        },
      };

      const first = scoring.applyScoring(
        [{ score_a: 5, transcript_consequences: [{ score_a: 3 }] }],
        scoringConfig
      );
      assert.equal(first[0].total, 10);
      assert.equal(first[0].transcript_consequences[0].tx_total, 4);

      // Mutate the same config object in place
      scoringConfig.variables = {
        score_b: 'val|default:0',
      };
      scoringConfig.formulas.annotationLevel[0].total = 'val * 10';
      scoringConfig.formulas.transcriptLevel[0].tx_total = 'val + 100';

      const second = scoring.applyScoring(
        [{ score_a: 5, score_b: 7, transcript_consequences: [{ score_a: 3, score_b: 8 }] }],
        scoringConfig
      );
      assert.equal(second[0].total, 70);
      assert.equal(second[0].transcript_consequences[0].tx_total, 108);
    });
  });

  describe('Private _extract* CJS export compatibility', () => {
    it('keeps _findPrioritizedTranscript, _extractAnnotationVariables, and _extractTranscriptVariables exported', () => {
      assert.equal(typeof scoring._findPrioritizedTranscript, 'function');
      assert.equal(typeof scoring._extractAnnotationVariables, 'function');
      assert.equal(typeof scoring._extractTranscriptVariables, 'function');

      const annotation = {
        top_score: 12,
        transcript_consequences: [
          { transcript_id: 'T1', cadd_phred: 5 },
          { transcript_id: 'T2', pick: 1, cadd_phred: 28 },
        ],
      };

      const prioritized = scoring._findPrioritizedTranscript(annotation);
      assert.equal(prioritized?.transcript_id, 'T2');

      const scopedVars = {
        aggregates: { top_score: 'top|default:0' },
        transcriptFields: { cadd_phred: 'cadd|default:0' },
      };

      const annVars = scoring._extractAnnotationVariables(annotation, scopedVars);
      assert.deepEqual(annVars, { top: 12, cadd: 28 });

      const txVars = scoring._extractTranscriptVariables(
        annotation.transcript_consequences[0],
        annotation,
        scopedVars
      );
      assert.deepEqual(txVars, { top: 12, cadd: 5 });
    });
  });

  describe('Prototype-clean expression evaluator scopes', () => {
    it('supports arrow callbacks and const declarations without leaking Object.prototype keys', () => {
      const result = scoring.applyScoring([{ values: [1, 2, 3], offset: 10 }], {
        variables: {
          values: 'vals',
          offset: 'off',
        },
        formulas: {
          annotationLevel: [
            {
              computed:
                'const doubled = vals.map(x => x * 2 + off); return doubled.reduce((a, b) => a + b, 0);',
            },
          ],
          transcriptLevel: [],
        },
      });
      assert.equal(result[0].computed, 42);

      assert.throws(() =>
        scoring.applyScoring([{ values: [1] }], {
          variables: { values: 'vals' },
          formulas: {
            annotationLevel: [{ bad: 'toString' }],
            transcriptLevel: [],
          },
        })
      );
    });
  });

  describe('Strict RFC-3986 CSQ encoding fast-path', () => {
    it('encodes =, ;, ,, |, %, and spaces identically to encodeURIComponent while preserving unreserved tokens', () => {
      const fields = [
        'Allele',
        'Consequence',
        'IMPACT',
        'SYMBOL',
        'Feature',
        'HGVSp',
        'HGVSc',
        'Existing_variation',
        'Custom_note',
      ];

      const annotation = {
        existing_variation: ['rs123', 'COSV_99.1'],
        transcript_consequences: [
          {
            consequence_terms: ['synonymous_variant'],
            impact: 'LOW',
            gene_symbol: 'BRCA1',
            transcript_id: 'ENST00000357654.9',
            hgvsp: 'ENSP0001:p.Thr125=',
            hgvsc: 'ENST00000357654.9:c.375A>G',
            custom_note: 'semi;comma,pipe|pct%space here',
          },
        ],
      };

      const formatted = formatVcfCsqString(annotation, fields, 'G');
      const parts = formatted.split('|');

      assert.equal(parts[0], 'G');
      assert.equal(parts[1], 'synonymous_variant');
      assert.equal(parts[2], 'LOW');
      assert.equal(parts[3], 'BRCA1');
      assert.equal(parts[4], 'ENST00000357654.9');
      assert.equal(parts[5], encodeURIComponent('ENSP0001:p.Thr125='));
      assert.ok(parts[5].includes('%3D'));
      assert.equal(parts[6], encodeURIComponent('ENST00000357654.9:c.375A>G'));
      assert.equal(parts[7], encodeURIComponent('rs123&COSV_99.1'));
      assert.equal(parts[8], encodeURIComponent('semi;comma,pipe|pct%space here'));
      assert.ok(!parts[8].includes(';'));
      assert.ok(!parts[8].includes(','));
      assert.ok(!parts[8].includes('|'));
      assert.ok(!parts[8].includes(' '));
      assert.ok(parts[8].includes('%25'));
    });

    it('matches encodeURIComponent identically across all printable ASCII characters', () => {
      const fields = ['SYMBOL'];
      for (let code = 32; code <= 126; code++) {
        const ch = String.fromCharCode(code);
        const value = `a${ch}b`;
        const annotation = {
          transcript_consequences: [{ gene_symbol: value }],
        };
        assert.equal(
          formatVcfCsqString(annotation, fields, 'A'),
          encodeURIComponent(value),
          `Mismatch for ASCII ${code} (${ch})`
        );
      }
    });
  });
});
