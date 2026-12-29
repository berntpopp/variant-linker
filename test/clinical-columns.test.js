'use strict';

const assert = require('node:assert/strict');
const {
  flattenAnnotationData,
  formatAnnotationsToTabular,
  formatToTabular,
  getDefaultColumnConfig,
} = require('../src/dataExtractor');
const { filterAndFormatResults } = require('../src/variantLinkerProcessor');

/**
 * Helper to join tabular header and data identically to filterAndFormatResults.
 * @param {{header: string, data: string}} tabular
 * @returns {string}
 */
function combineTabular(tabular) {
  return tabular.data ? `${tabular.header}\n${tabular.data}` : tabular.header;
}

/**
 * Helper to consume a piece generator or string into a single string.
 * @param {string|Iterable<string>} output
 * @returns {string}
 */
function collectOutput(output) {
  return typeof output === 'string' ? output : Array.from(output).join('');
}

describe('Opt-in clinical columns (Exon, ClinVar, gnomADe_AF, gnomADg_AF)', () => {
  it('keeps default TSV/CSV headers byte-identical when includeClinicalColumns is off', () => {
    const defaultCols = getDefaultColumnConfig();
    const headers = defaultCols.map((c) => c.header);
    assert.equal(headers.includes('Exon'), false);
    assert.equal(headers.includes('ClinVar'), false);
    assert.equal(headers.includes('gnomADe_AF'), false);
    assert.equal(headers.includes('gnomADg_AF'), false);

    const clinicalCols = getDefaultColumnConfig({ includeClinicalColumns: true });
    const clinicalHeaders = clinicalCols.map((c) => c.header);
    assert.deepEqual(clinicalHeaders.slice(0, headers.length), headers);
    assert.deepEqual(clinicalHeaders.slice(headers.length), [
      'Exon',
      'ClinVar',
      'gnomADe_AF',
      'gnomADg_AF',
    ]);
  });

  it('strictly matches target allele at multi-allelic CpG site (benign common ALT1 vs rare pathogenic ALT2 vs novel ALT3)', () => {
    const sharedColocated = [
      {
        id: 'rs999999',
        allele_string: 'G/A/T',
        frequencies: {
          A: { gnomade: 0.15, gnomadg: 0.12 },
          T: { gnomade: 0.000012, gnomadg: 0.000008 },
        },
        clin_sig_allele: 'A:benign;T:pathogenic',
        clin_sig: ['benign', 'pathogenic'],
      },
    ];

    const annotations = [
      {
        originalInput: '17-7674220-G-A',
        input: '17 7674220 . G A . . .',
        seq_region_name: '17',
        start: 7674220,
        end: 7674220,
        strand: 1,
        allele_string: 'G/A',
        most_severe_consequence: 'synonymous_variant',
        colocated_variants: sharedColocated,
        transcript_consequences: [
          {
            variant_allele: 'A',
            exon: '7/11',
            gene_symbol: 'TP53',
            transcript_id: 'ENST00000269305',
            impact: 'LOW',
            consequence_terms: ['synonymous_variant'],
          },
        ],
      },
      {
        originalInput: '17-7674220-G-T',
        input: '17 7674220 . G T . . .',
        seq_region_name: '17',
        start: 7674220,
        end: 7674220,
        strand: 1,
        allele_string: 'G/T',
        most_severe_consequence: 'missense_variant',
        colocated_variants: sharedColocated,
        transcript_consequences: [
          {
            variant_allele: 'T',
            exon: '7/11',
            gene_symbol: 'TP53',
            transcript_id: 'ENST00000269305',
            impact: 'MODERATE',
            consequence_terms: ['missense_variant'],
          },
        ],
      },
      {
        originalInput: '17-7674220-G-C',
        input: '17 7674220 . G C . . .',
        seq_region_name: '17',
        start: 7674220,
        end: 7674220,
        strand: 1,
        allele_string: 'G/C',
        most_severe_consequence: 'missense_variant',
        colocated_variants: sharedColocated,
        transcript_consequences: [
          {
            variant_allele: 'C',
            exon: '7/11',
            gene_symbol: 'TP53',
            transcript_id: 'ENST00000269305',
            impact: 'MODERATE',
            consequence_terms: ['missense_variant'],
          },
        ],
      },
    ];

    const cols = getDefaultColumnConfig({ includeClinicalColumns: true });
    const flat = flattenAnnotationData(annotations, cols);

    // ALT1 (common benign A)
    assert.equal(flat[0].Exon, '7/11');
    assert.equal(flat[0].ClinVar, 'benign');
    assert.equal(flat[0].gnomADe_AF, 0.15);
    assert.equal(flat[0].gnomADg_AF, 0.12);

    // ALT2 (rare pathogenic T) - must NEVER get A's 0.15 or 'benign'
    assert.equal(flat[1].Exon, '7/11');
    assert.equal(flat[1].ClinVar, 'pathogenic');
    assert.equal(flat[1].gnomADe_AF, 0.000012);
    assert.equal(flat[1].gnomADg_AF, 0.000008);

    // ALT3 (novel C) - absent frequencies must be "", NEVER 0; ClinVar must be ""
    assert.equal(flat[2].Exon, '7/11');
    assert.equal(flat[2].ClinVar, '');
    assert.equal(flat[2].gnomADe_AF, '');
    assert.equal(flat[2].gnomADg_AF, '');

    // Direct tabular formatter & piece generator match flattenAnnotationData byte-for-byte
    const direct = formatAnnotationsToTabular(annotations, cols, '\t');
    const viaFlat = formatToTabular(flat, cols, '\t', true);
    assert.equal(combineTabular(direct), viaFlat);

    const pieces = filterAndFormatResults(
      { annotationData: annotations, meta: { stepsPerformed: [] } },
      null,
      'TSV',
      { jsonPieces: true, includeClinicalColumns: true }
    );
    assert.equal(collectOutput(pieces), viaFlat);

    // Verify colocated_variants was NOT mutated or stripped in place
    assert.equal(annotations[0].colocated_variants.length, 1);
    assert.equal(annotations[0].colocated_variants[0].frequencies.A.gnomade, 0.15);
  });

  it('matches VEP-normalized left-trimmed indels ("-" deletion and inserted bases)', () => {
    const annotations = [
      {
        originalInput: '13-32340300-CA-C',
        input: '13 32340300 . CA C . . .',
        allele_string: 'A/-',
        colocated_variants: [
          {
            id: 'rs80359550',
            allele_string: 'A/-/AT',
            frequencies: {
              '-': { gnomade: 0.00025, gnomadg: 0.0001 },
              AT: { gnomade: 0.08, gnomadg: 0.09 },
            },
            clin_sig_allele: '-:pathogenic;AT:benign',
          },
        ],
        transcript_consequences: [
          {
            variant_allele: '-',
            exon: '11/27',
            gene_symbol: 'BRCA2',
            transcript_id: 'ENST00000380152',
            impact: 'HIGH',
            consequence_terms: ['frameshift_variant'],
          },
        ],
      },
      {
        originalInput: '1-1000-C-CTG',
        input: '1 1000 . C CTG . . .',
        allele_string: '-/TG',
        colocated_variants: [
          {
            id: 'rs777777',
            allele_string: '-/TG/TGG',
            frequencies: {
              TG: { gnomade: 0.0005 },
              TGG: { gnomade: 0.25, gnomadg: 0.3 },
            },
            clin_sig_allele: 'TG:likely_pathogenic;TGG:benign',
          },
        ],
        transcript_consequences: [
          {
            variant_allele: 'TG',
            exon: '3/10',
            gene_symbol: 'GENE1',
            transcript_id: 'ENST000001',
            impact: 'HIGH',
            consequence_terms: ['frameshift_variant'],
          },
        ],
      },
    ];

    const cols = getDefaultColumnConfig({ includeClinicalColumns: true });
    const flat = flattenAnnotationData(annotations, cols);

    assert.equal(flat[0].Exon, '11/27');
    assert.equal(flat[0].ClinVar, 'pathogenic');
    assert.equal(flat[0].gnomADe_AF, 0.00025);
    assert.equal(flat[0].gnomADg_AF, 0.0001);

    assert.equal(flat[1].Exon, '3/10');
    assert.equal(flat[1].ClinVar, 'likely_pathogenic');
    assert.equal(flat[1].gnomADe_AF, 0.0005);
    // gnomadg is absent for TG -> must be "", NEVER 0
    assert.equal(flat[1].gnomADg_AF, '');
  });

  it('handles conflicting ClinVar entries and never blindly joins multiallelic clin_sig', () => {
    const annotations = [
      {
        originalInput: '1-200-G-T',
        allele_string: 'G/T',
        colocated_variants: [
          {
            id: 'rs111',
            allele_string: 'G/A/T',
            clin_sig_allele:
              'A:benign;T:pathogenic;T:uncertain_significance;T:conflicting_interpretations_of_pathogenicity;T:pathogenic',
            clin_sig: ['benign', 'pathogenic', 'uncertain_significance'],
          },
        ],
        transcript_consequences: [{ variant_allele: 'T', exon: '2/5' }],
      },
      {
        // Multiallelic colocated variant WITHOUT clin_sig_allele -> ambiguous, must be ""
        originalInput: '1-300-G-T',
        allele_string: 'G/T',
        colocated_variants: [
          {
            id: 'rs222',
            allele_string: 'G/A/T',
            clin_sig: ['benign', 'pathogenic'],
          },
        ],
        transcript_consequences: [{ variant_allele: 'T' }],
      },
      {
        // Biallelic colocated variant WITHOUT clin_sig_allele matching target -> allowed
        originalInput: '1-400-G-T',
        allele_string: 'G/T',
        colocated_variants: [
          {
            id: 'rs333',
            allele_string: 'G/T',
            clin_sig: ['likely_pathogenic'],
          },
        ],
        transcript_consequences: [{ variant_allele: 'T' }],
      },
      {
        // Intergenic variant (no transcript_consequences) with biallelic allele_string
        originalInput: '1-500-C-A',
        allele_string: 'C/A',
        colocated_variants: [
          {
            id: 'rs444',
            allele_string: 'C/A',
            frequencies: { A: { gnomade: 0.004 } },
            clin_sig_allele: 'A:uncertain_significance',
          },
        ],
        transcript_consequences: [],
      },
    ];

    const cols = getDefaultColumnConfig({ includeClinicalColumns: true });
    const flat = flattenAnnotationData(annotations, cols);
    const direct = formatAnnotationsToTabular(annotations, cols, '\t');

    assert.equal(
      flat[0].ClinVar,
      'pathogenic;uncertain_significance;conflicting_interpretations_of_pathogenicity'
    );
    assert.equal(flat[0].gnomADe_AF, '');
    assert.equal(flat[0].gnomADg_AF, '');

    assert.equal(flat[1].ClinVar, '');
    assert.equal(flat[2].ClinVar, 'likely_pathogenic');

    // Intergenic variant still extracts via annotation.allele_string
    assert.equal(flat[3].Exon, '');
    assert.equal(flat[3].ClinVar, 'uncertain_significance');
    assert.equal(flat[3].gnomADe_AF, 0.004);
    assert.equal(flat[3].gnomADg_AF, '');

    // Byte parity with direct formatter
    assert.equal(combineTabular(direct), formatToTabular(flat, cols, '\t', true));
  });

  it('passes clinicalColumns from processFileBased into TSV output via --save atomically', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const nock = require('nock');
    const { processFileBased } = require('../src/cli/file');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-clinical-cols-'));
    const savePath = path.join(tmpDir, 'clinical.tsv');
    nock('https://rest.ensembl.org')
      .post('/vep/homo_sapiens/region')
      .query(true)
      .reply(200, [
        {
          input: '17 7674220 . G T . . .',
          seq_region_name: '17',
          start: 7674220,
          end: 7674220,
          strand: 1,
          allele_string: 'G/T',
          most_severe_consequence: 'missense_variant',
          colocated_variants: [
            {
              id: 'rs999999',
              allele_string: 'G/A/T',
              frequencies: {
                A: { gnomade: 0.15, gnomadg: 0.12 },
                T: { gnomade: 0.000012 },
              },
              clin_sig_allele: 'A:benign;T:pathogenic',
            },
          ],
          transcript_consequences: [
            {
              variant_allele: 'T',
              exon: '7/11',
              gene_symbol: 'TP53',
              impact: 'MODERATE',
              consequence_terms: ['missense_variant'],
            },
          ],
        },
      ]);

    try {
      await processFileBased({
        variant: '17-7674220-G-T',
        output: 'TSV',
        save: savePath,
        clinicalColumns: true,
        cache: false,
      });
      const lines = fs.readFileSync(savePath, 'utf8').split('\n');
      const headers = lines[0].split('\t');
      const row = lines[1].split('\t');
      assert.equal(row[headers.indexOf('Exon')], '7/11');
      assert.equal(row[headers.indexOf('ClinVar')], 'pathogenic');
      assert.equal(row[headers.indexOf('gnomADe_AF')], '0.000012');
      assert.equal(row[headers.indexOf('gnomADg_AF')], '');
    } finally {
      nock.cleanAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
