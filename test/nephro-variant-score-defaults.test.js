'use strict';

const { expect } = require('chai');
const path = require('path');
const scoring = require('../src/scoring');

/**
 * The published Nephro Variant Score model fills absent gnomAD exome and genome
 * frequencies with zero. Its training pipeline reserves median imputation for
 * CADD, SpliceAI and IMPACT (nephro_candidate_score, variant_score/training/raw/
 * fill_missing_methods_2024-04-08.csv.gz records gnomADe_AF,zero and
 * gnomADg_AF,zero for the logistic regression model).
 *
 * The bundled config imputed the training-set medians instead, so a variant with
 * no gnomAD record was scored with a small frequency penalty the model never
 * learned. gnomADe is the most influential feature in that model: its
 * coefficient is -309.34 over a standard deviation of 0.05959.
 */
describe('Nephro Variant Score variable defaults', () => {
  const configDir = path.resolve(__dirname, '..', 'scoring', 'nephro_variant_score');
  const config = scoring.readScoringConfigFromFiles(configDir);

  const variantWithoutFrequencies = {
    most_severe_consequence: 'missense_variant',
    transcript_consequences: [
      {
        transcript_id: 'ENST00000000001',
        consequence_terms: ['missense_variant'],
        impact: 'MODERATE',
        cadd_phred: 25,
      },
    ],
  };

  const scoreOf = (variant) =>
    scoring.applyScoring([JSON.parse(JSON.stringify(variant))], config)[0].nephro_variant_score;

  it('defaults both gnomAD frequencies to zero, not the training medians', () => {
    const { variables } = config;
    expect(variables['colocated_variants.*.frequencies.*.gnomade']).to.equal(
      'max:gnomade_variant|default:0'
    );
    expect(variables['colocated_variants.*.frequencies.*.gnomadg']).to.equal(
      'max:gnomadg_variant|default:0'
    );
  });

  it('keeps the CADD default at the training median', () => {
    expect(config.variables['transcript_consequences.*.cadd_phred']).to.equal(
      'max:cadd_phred_variant|default:7.226'
    );
  });

  it('scores an absent gnomAD record exactly as an explicit zero frequency', () => {
    const explicitZero = {
      ...variantWithoutFrequencies,
      colocated_variants: [{ frequencies: { C: { gnomade: 0, gnomadg: 0 } } }],
    };
    const absent = scoreOf(variantWithoutFrequencies);
    const zero = scoreOf(explicitZero);
    expect(absent).to.be.a('number').and.satisfy(Number.isFinite);
    // Under the old medians these differed: 0.700391 against 0.718045.
    expect(absent).to.be.closeTo(zero, 1e-12);
    expect(absent).to.be.closeTo(0.71804478012, 1e-9);
  });

  it('still reads a real gnomAD frequency in preference to the default', () => {
    const observed = {
      ...variantWithoutFrequencies,
      colocated_variants: [{ frequencies: { C: { gnomade: 0.001, gnomadg: 0.001 } } }],
    };
    // A common variant must still be driven down by its frequency.
    expect(scoreOf(observed)).to.be.closeTo(0.013661528399, 1e-9);
  });

  it('treats an empty frequency map as an absent record', () => {
    for (const colocated of [[], [{}], [{ frequencies: {} }]]) {
      expect(
        scoreOf({ ...variantWithoutFrequencies, colocated_variants: colocated })
      ).to.be.closeTo(0.71804478012, 1e-9);
    }
  });
});
