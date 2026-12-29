'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const cliDefaults = require('../config/cliDefaults.json');
const { parseArguments } = require('../src/cli/arguments');
const { mergeParams } = require('../src/cli/helpers');
const { hasCnvAnnotations, filterAndFormatResults } = require('../src/variantLinkerProcessor');

function makeSchemaReadyResults(overrides = {}) {
  return {
    meta: {
      input: '1-100-A-G',
      inputFormat: 'VCF',
      recoderCalled: false,
      batchSize: 1,
      stepsPerformed: ['initial'],
      startTime: '2026-01-01T00:00:00.000Z',
      endTime: '2026-01-01T00:00:01.000Z',
      durationMs: 1000,
      batchProcessing: false,
      inheritanceCalculated: false,
    },
    annotationData: [
      {
        originalInput: '1-100-A-G',
        input: '1 100 . A G . . .',
        inputFormat: 'VCF',
        variantKey: '1-100-A-G',
        seq_region_name: '1',
        start: 100,
        end: 100,
        strand: 1,
        allele_string: 'A/G',
        most_severe_consequence: 'missense_variant',
        transcript_consequences: [
          {
            transcript_id: 'ENST000001',
            gene_symbol: 'GENE1',
            impact: 'MODERATE',
            consequence_terms: ['missense_variant'],
            pick: 1,
          },
          {
            transcript_id: 'ENST000002',
            gene_symbol: 'GENE1',
            impact: 'LOW',
            consequence_terms: ['downstream_gene_variant'],
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe('hasCnvAnnotations optimization and semantics', () => {
  it('returns false for empty, non-array, and nullish entries', () => {
    assert.equal(hasCnvAnnotations([]), false);
    assert.equal(hasCnvAnnotations(null), false);
    assert.equal(hasCnvAnnotations(undefined), false);
    assert.equal(hasCnvAnnotations([null, undefined, {}]), false);
  });

  it('detects annotation-level CNV indicators even with non-CNV transcript_consequences', () => {
    assert.equal(
      hasCnvAnnotations([
        { inputFormat: 'CNV', transcript_consequences: [{ transcript_id: 'T1' }] },
      ]),
      true
    );
    assert.equal(
      hasCnvAnnotations([
        {
          inputFormat: 'VCF',
          allele_string: 'A/G',
          phenotypes: [{ phenotype: 'Example' }],
          transcript_consequences: [{ transcript_id: 'T1' }],
        },
      ]),
      true
    );
    assert.equal(
      hasCnvAnnotations([
        {
          inputFormat: 'VCF',
          allele_string: 'A/G',
          dosage_sensitivity: { phaplo: 3 },
          transcript_consequences: [{ transcript_id: 'T1' }],
        },
      ]),
      true
    );
  });

  it('detects bp_overlap and percentage_overlap on tc[0] (including 0) and trailing transcripts for SVs/synthetic annotations', () => {
    // First transcript with 0 overlap on a synthetic SNV-like fixture
    assert.equal(
      hasCnvAnnotations([
        {
          allele_string: 'A/G',
          start: 100,
          end: 100,
          transcript_consequences: [{ bp_overlap: 0 }],
        },
      ]),
      true
    );
    assert.equal(
      hasCnvAnnotations([
        {
          allele_string: 'A/G',
          start: 100,
          end: 100,
          transcript_consequences: [{ percentage_overlap: 0 }],
        },
      ]),
      true
    );

    // Trailing transcript on synthetic annotation without allele_string
    assert.equal(
      hasCnvAnnotations([
        {
          transcript_consequences: [
            { transcript_id: 'T1' },
            { transcript_id: 'T2', bp_overlap: 42 },
          ],
        },
      ]),
      true
    );

    // Trailing transcript on symbolic SV allele_string (VCF mode)
    assert.equal(
      hasCnvAnnotations([
        {
          inputFormat: 'VCF',
          allele_string: 'deletion',
          transcript_consequences: [
            { consequence_terms: ['upstream_gene_variant'] },
            { consequence_terms: ['feature_truncation'], bp_overlap: 500 },
          ],
        },
      ]),
      true
    );

    // Trailing transcript on large explicit deletion (>= 50bp span)
    assert.equal(
      hasCnvAnnotations([
        {
          inputFormat: 'VCF',
          allele_string: 'A/-',
          start: 1000,
          end: 1200,
          transcript_consequences: [
            { transcript_id: 'T1' },
            { transcript_id: 'T2', percentage_overlap: 25 },
          ],
        },
      ]),
      true
    );

    // Trailing transcript when svtype, structural variant_class, or structural most_severe_consequence is set
    for (const extra of [
      { svtype: 'DEL' },
      { variant_class: 'copy_number_loss' },
      { most_severe_consequence: 'feature_truncation' },
    ]) {
      assert.equal(
        hasCnvAnnotations([
          {
            allele_string: 'A/G',
            start: 100,
            end: 100,
            ...extra,
            transcript_consequences: [
              { transcript_id: 'T1' },
              { transcript_id: 'T2', bp_overlap: 10 },
            ],
          },
        ]),
        true
      );
    }
  });

  it('skips trailing transcript scans on ordinary short SNVs and small indels', () => {
    let trailingReads = 0;
    const trailingTc = {
      transcript_id: 'T2',
      get bp_overlap() {
        trailingReads++;
        return undefined;
      },
      get percentage_overlap() {
        trailingReads++;
        return undefined;
      },
    };
    const snv = {
      inputFormat: 'VCF',
      allele_string: 'A/G',
      start: 100,
      end: 100,
      variant_class: 'SNV',
      most_severe_consequence: 'missense_variant',
      transcript_consequences: [{ transcript_id: 'T1' }, trailingTc],
    };
    const smallIndel = {
      inputFormat: 'VCF',
      allele_string: 'AT/A',
      start: 100,
      end: 101,
      variant_class: 'deletion',
      most_severe_consequence: 'frameshift_variant',
      transcript_consequences: [{ transcript_id: 'T1' }, trailingTc],
    };
    assert.equal(hasCnvAnnotations([snv, smallIndel]), false);
    assert.equal(trailingReads, 0);
  });

  it('stays fast on 10,000 SNV variants with 18 transcripts each', () => {
    const tcs = Array.from({ length: 18 }, (_, j) => ({
      transcript_id: `ENST${j}`,
      gene_symbol: 'GENE1',
      impact: 'MODERATE',
      consequence_terms: ['missense_variant'],
    }));
    const annotations = Array.from({ length: 10000 }, (_, i) => ({
      inputFormat: 'VCF',
      allele_string: 'A/G',
      start: 100000 + i,
      end: 100000 + i,
      most_severe_consequence: 'missense_variant',
      transcript_consequences: tcs,
    }));
    const t0 = performance.now();
    const detected = hasCnvAnnotations(annotations);
    const elapsedMs = performance.now() - t0;
    assert.equal(detected, false);
    assert.ok(elapsedMs < 100, `Expected <100ms for 10k SNVs, took ${elapsedMs.toFixed(2)}ms`);
  });
});

describe('compactJson option in defaults, mergeParams, and filterAndFormatResults', () => {
  it('defaults compactJson to false in config/cliDefaults.json and merges config/CLI precedence', () => {
    assert.equal(cliDefaults.compactJson, false);
    assert.equal(mergeParams({}, parseArguments(['--variant', '1-100-A-G'])).compactJson, false);
    assert.equal(
      mergeParams({ compactJson: true }, parseArguments(['--variant', '1-100-A-G'])).compactJson,
      true
    );
    assert.equal(
      mergeParams(
        { compactJson: true },
        parseArguments(['--variant', '1-100-A-G', '--no-compact-json'])
      ).compactJson,
      false
    );
    assert.equal(
      mergeParams({}, parseArguments(['--variant', '1-100-A-G', '--compact-json'])).compactJson,
      true
    );
  });

  it('emits compact JSON and SCHEMA equal to JSON.parse of pretty output while keeping pretty default unchanged', () => {
    for (const format of ['JSON', 'SCHEMA']) {
      const pretty = filterAndFormatResults(makeSchemaReadyResults(), null, format);
      const explicitPretty = filterAndFormatResults(makeSchemaReadyResults(), null, format, {
        compactJson: false,
      });
      const compact = filterAndFormatResults(makeSchemaReadyResults(), null, format, {
        compactJson: true,
      });

      assert.equal(typeof pretty, 'string');
      assert.equal(pretty, explicitPretty);
      assert.ok(pretty.includes('\n  '));

      assert.equal(typeof compact, 'string');
      assert.equal(compact.includes('\n'), false);
      assert.equal(compact, JSON.stringify(JSON.parse(compact)));
      assert.deepEqual(JSON.parse(compact), JSON.parse(pretty));
    }
  });

  it('emits byte-exact compact jsonPieces for JSON and SCHEMA across edge cases', () => {
    for (const format of ['JSON', 'SCHEMA']) {
      const input = makeSchemaReadyResults({
        extraUndefined: undefined,
        meta: {
          ...makeSchemaReadyResults().meta,
          nestedCollision: { annotationData: [] },
          literalSnippet: '"annotationData":[]',
        },
      });
      const direct = filterAndFormatResults(input, null, format, { compactJson: true });
      const pieces = [
        ...filterAndFormatResults(input, null, format, { jsonPieces: true, compactJson: true }),
      ].join('');
      assert.equal(pieces, direct);
      assert.equal(pieces.includes('\n'), false);

      // Empty annotationData
      const empty = makeSchemaReadyResults({ annotationData: [] });
      const emptyDirect = filterAndFormatResults(empty, null, format, { compactJson: true });
      const emptyPieces = [
        ...filterAndFormatResults(empty, null, format, { jsonPieces: true, compactJson: true }),
      ].join('');
      assert.equal(emptyPieces, emptyDirect);

      // Pretty jsonPieces remains unchanged when compactJson is false/omitted
      const prettyDirect = filterAndFormatResults(makeSchemaReadyResults(), null, format);
      const prettyPieces = [
        ...filterAndFormatResults(makeSchemaReadyResults(), null, format, { jsonPieces: true }),
      ].join('');
      assert.equal(prettyPieces, prettyDirect);
    }
  });

  it('works with filter criteria and pickOutput in compactJson mode', () => {
    const output = filterAndFormatResults(
      makeSchemaReadyResults(),
      { 'transcript_consequences.*.impact': { eq: 'MODERATE' } },
      'JSON',
      { compactJson: true, pickOutput: true }
    );
    assert.equal(typeof output, 'string');
    assert.equal(output.includes('\n'), false);
    const parsed = JSON.parse(output);
    assert.equal(parsed.annotationData.length, 1);
    assert.equal(parsed.annotationData[0].transcript_consequences.length, 1);
    assert.equal(parsed.annotationData[0].transcript_consequences[0].transcript_id, 'ENST000001');
  });
});
