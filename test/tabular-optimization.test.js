'use strict';

const assert = require('node:assert/strict');
const {
  extractField,
  flattenAnnotationData,
  formatAnnotationsToTabular,
  formatToTabular,
  getDefaultColumnConfig,
} = require('../src/dataExtractor');
const { serializeCell } = require('../src/output/tabular');

/**
 * Helper to combine formatAnnotationsToTabular output to match formatToTabular(..., includeHeader=true).
 * @param {{header: string, data: string}} tabular
 * @returns {string}
 */
function combineTabular(tabular) {
  return tabular.data ? `${tabular.header}\n${tabular.data}` : tabular.header;
}

/**
 * Build a rich mixed annotation dataset exercising SNVs, CNVs, CADD fallbacks,
 * inheritance, user features, scoring, arrays, objects, booleans, and special chars.
 */
function buildEdgeCaseAnnotations() {
  return [
    {
      originalInput: '1-100-A-G',
      input: '1 100 . A G . . .',
      seq_region_name: '1',
      start: 100,
      end: 100,
      strand: 1,
      allele_string: 'A/G',
      most_severe_consequence: 'missense_variant',
      existing_variation: ['rs123', 'COSV456'],
      cadd_phred: 21.5,
      custom_score: -1.2e-3,
      flag_score: true,
      note_obj: { k: 'v,1\t2' },
      deducedInheritancePattern: {
        prioritizedPattern: 'compound_heterozygous',
        compHetDetails: {
          partnerVariantKeys: ['1-200-C-T', '1-300-G-A'],
          geneSymbol: 'GENE1',
        },
      },
      user_feature_overlap: [{ type: 'region', name: 'target,A', source: 'bed\t1' }],
      phenotypes: [{ phenotype: 'Kidney "disease"' }, '=FormulaPheno'],
      dosage_sensitivity: { gene_name: 'GENE1', phaplo: 0.9, ptriplo: 0.1 },
      items: [
        { name: 'first', tags: [{ label: 't1' }, { label: 't2' }] },
        { name: 'second', tags: [{ label: 't3' }] },
      ],
      transcript_consequences: [
        {
          impact: 'MODERATE',
          gene_symbol: 'GENE1',
          gene_id: 'ENSG000001',
          feature_type: 'Transcript',
          transcript_id: 'ENST000001',
          consequence_terms: ['missense_variant', 'splice_region_variant'],
          mane_select: 'NM_0001.1',
          hgvsc: 'ENST000001:c.10A>G',
          hgvsp: 'ENSP000001:p.Thr4Ala',
          protein_start: 4,
          protein_end: 4,
          amino_acids: 'T/A',
          codons: 'aCc/gCc',
          cadd_phred: 28.4,
          sift_prediction: 'deleterious',
          polyphen_prediction: 'probably_damaging',
          bp_overlap: 120,
          percentage_overlap: 45.5,
          tx_score: 0,
          nested: { leaf: 'hello\tworld\nline2\\end' },
          arr: [{ x: 'a,b' }, { x: 'c"d' }],
        },
        {
          // Consequence with undefined cadd_phred -> falls back to top-level 21.5
          impact: 'LOW',
          gene_symbol: '=SUM(A1:A2)',
          gene_id: 'ENSG000002',
          feature_type: 'Transcript',
          transcript_id: 'ENST000002',
          consequence_terms: ['synonymous_variant'],
          mane_plus_clinical: 'NM_0002.2',
          cadd_phred: undefined,
          bp_overlap: 0,
          percentage_overlap: 0,
          tx_score: -5.25,
          nested: { leaf: ' +cmd' },
          arr: [],
        },
        {
          // Consequence with cadd_phred === 0 -> keeps 0 (does NOT fall back)
          impact: 'MODIFIER',
          gene_symbol: '-cmd',
          gene_id: '@handle',
          feature_type: 'Transcript',
          transcript_id: 'ENST000003',
          consequence_terms: ['intron_variant'],
          cadd_phred: 0,
          tx_score: false,
          nested: null,
        },
      ],
    },
    {
      // No transcript_consequences, top-level cadd_phred = 15.2
      originalInput: '2-500-C-T',
      input: '2 500 . C T . . .',
      seq_region_name: '2',
      start: 500,
      end: 500,
      strand: -1,
      allele_string: 'C/T',
      most_severe_consequence: 'intergenic_variant',
      cadd_phred: 15.2,
      custom_score: Infinity,
      flag_score: false,
      phenotypes: 'plain phenotype',
      dosage_sensitivity: 'unknown',
      items: [],
      transcript_consequences: [],
    },
    {
      // Missing transcript_consequences and cadd_phred === 0
      originalInput: '3-900-G-A',
      input: '3 900 . G A . . .',
      seq_region_name: '3',
      start: 900,
      end: 900,
      allele_string: 'G/A',
      most_severe_consequence: 'intergenic_variant',
      cadd_phred: 0,
      custom_score: -Infinity,
      deducedInheritancePattern: null,
    },
    {
      // Missing transcript_consequences and undefined cadd_phred, special chars in top-level
      originalInput: '4-1000,"quote"\r\n',
      input: '4\t1000\\raw',
      seq_region_name: '4',
      start: 1000,
      end: 1200,
      allele_string: 'DEL',
      most_severe_consequence: 'transcript_ablation',
      custom_score: Number.NaN,
    },
  ];
}

describe('Tabular optimization & byte-for-byte equivalence', () => {
  const fullColumns = getDefaultColumnConfig({
    includeInheritance: true,
    includeUserFeatures: true,
    includeCnv: true,
    scoringFields: ['custom_score', 'flag_score'],
    transcriptScoringFields: ['tx_score'],
  });

  const customColumns = [
    ...fullColumns,
    { header: 'NoteObj', path: 'note_obj', isConsequenceLevel: false, defaultValue: '' },
    {
      header: 'ItemNames',
      path: 'items.*.name',
      isConsequenceLevel: false,
      defaultValue: 'NONE',
      formatter: (v) => (Array.isArray(v) ? v.join('|') : v),
    },
    {
      header: 'NestedLeaf',
      path: 'nested.leaf',
      isConsequenceLevel: true,
      defaultValue: 'MISSING',
      formatter: (v) => `[${v}]`,
    },
    {
      header: 'CsqWildcard',
      path: 'arr.*.x',
      isConsequenceLevel: true,
      defaultValue: 'EMPTY',
    },
    {
      header: 'Header,With"Special\tChars',
      path: 'missing_with_default',
      isConsequenceLevel: true,
      defaultValue: 'N/A',
    },
    {
      header: 'NoPathCol',
      path: '',
      isConsequenceLevel: true,
      defaultValue: 'EMPTY_PATH',
    },
  ];

  for (const delimiter of ['\t', ',', ';', '|']) {
    for (const spreadsheetSafe of [false, true]) {
      const label = `delim=${JSON.stringify(delimiter)} safe=${spreadsheetSafe}`;

      it(`matches flattenAnnotationData + formatToTabular byte-for-byte (${label})`, () => {
        const annotations = buildEdgeCaseAnnotations();
        const direct = formatAnnotationsToTabular(annotations, customColumns, delimiter, {
          spreadsheetSafe,
        });
        const flat = flattenAnnotationData(annotations, customColumns);
        const expected = formatToTabular(flat, customColumns, delimiter, true, {
          spreadsheetSafe,
        });

        assert.equal(direct.rowCount, flat.length);
        assert.equal(combineTabular(direct), expected);
      });
    }
  }

  it('preserves exact CADD consequence vs top-level fallback semantics including 0 and empty', () => {
    const caddCols = getDefaultColumnConfig().filter(
      (c) => c.header === 'OriginalInput' || c.header === 'CADD'
    );
    const annotations = [
      {
        originalInput: 'v1',
        cadd_phred: 19.5,
        transcript_consequences: [
          { cadd_phred: 31.2 },
          { cadd_phred: undefined },
          { cadd_phred: null },
          { cadd_phred: '' },
          { cadd_phred: 0 },
        ],
      },
      { originalInput: 'v2', cadd_phred: 12.3, transcript_consequences: [] },
      { originalInput: 'v3', cadd_phred: 0 },
      { originalInput: 'v4', cadd_phred: null },
      { originalInput: 'v5' },
    ];

    const direct = formatAnnotationsToTabular(annotations, caddCols, '\t');
    const flat = flattenAnnotationData(annotations, caddCols);
    assert.equal(combineTabular(direct), formatToTabular(flat, caddCols, '\t'));
    assert.deepEqual(direct.data.split('\n'), [
      'v1\t31.2',
      'v1\t19.5',
      'v1\t19.5',
      'v1\t19.5',
      'v1\t0',
      'v2\t12.3',
      'v3\t0',
      'v4\t',
      'v5\t',
    ]);
  });

  it('handles consequence-first column ordering (slot 0 is consequence-level)', () => {
    const csqFirstCols = [
      { header: 'CADD', path: 'cadd_phred', isConsequenceLevel: true, defaultValue: '' },
      { header: 'Gene', path: 'gene_symbol', isConsequenceLevel: true, defaultValue: '-' },
      { header: 'Input', path: 'originalInput', isConsequenceLevel: false, defaultValue: '' },
      { header: 'Nested', path: 'nested.leaf', isConsequenceLevel: true, defaultValue: 'NA' },
      { header: 'Allele', path: 'allele_string', isConsequenceLevel: false, defaultValue: '' },
    ];
    const annotations = buildEdgeCaseAnnotations();
    for (const delim of ['\t', ',']) {
      const direct = formatAnnotationsToTabular(annotations, csqFirstCols, delim, {
        spreadsheetSafe: true,
      });
      const flat = flattenAnnotationData(annotations, csqFirstCols);
      assert.equal(
        combineTabular(direct),
        formatToTabular(flat, csqFirstCols, delim, true, { spreadsheetSafe: true })
      );
    }
  });

  it('handles degenerate table shapes (empty, 0-col, 1-col top, 1-col csq, all-top)', () => {
    const annotations = buildEdgeCaseAnnotations();

    // Empty annotations
    const emptyRes = formatAnnotationsToTabular([], fullColumns, '\t');
    assert.equal(emptyRes.rowCount, 0);
    assert.equal(emptyRes.data, '');
    assert.equal(emptyRes.header, formatToTabular([], fullColumns, '\t'));

    // Zero columns
    const zeroDirect = formatAnnotationsToTabular(annotations, [], '\t');
    const zeroFlat = flattenAnnotationData(annotations, []);
    assert.equal(zeroDirect.rowCount, zeroFlat.length);
    assert.equal(combineTabular(zeroDirect), formatToTabular(zeroFlat, [], '\t'));

    // Single top-level column
    const oneTop = [{ header: 'In', path: 'originalInput', isConsequenceLevel: false }];
    assert.equal(
      combineTabular(formatAnnotationsToTabular(annotations, oneTop, ',')),
      formatToTabular(flattenAnnotationData(annotations, oneTop), oneTop, ',')
    );

    // Multiple top-level columns only (collapsed into 1 top slot)
    const allTop = [
      { header: 'In', path: 'originalInput', isConsequenceLevel: false, defaultValue: '' },
      { header: 'Allele', path: 'allele_string', isConsequenceLevel: false, defaultValue: '' },
    ];
    assert.equal(
      combineTabular(formatAnnotationsToTabular(annotations, allTop, '\t')),
      formatToTabular(flattenAnnotationData(annotations, allTop), allTop, '\t')
    );

    // Single consequence-level column (CADD with fallback)
    const oneCsq = [
      {
        header: 'CADD',
        path: 'cadd_phred',
        isConsequenceLevel: true,
        defaultValue: '',
        formatter: (v, _c, ann) =>
          v !== undefined && v !== null && v !== '' ? v : (ann?.cadd_phred ?? ''),
      },
    ];
    assert.equal(
      combineTabular(formatAnnotationsToTabular(annotations, oneCsq, '\t')),
      formatToTabular(flattenAnnotationData(annotations, oneCsq), oneCsq, '\t')
    );
  });

  it('matches exactly across DirectBatch boundaries (255, 256, 257, 512, 513 rows)', () => {
    const cols = getDefaultColumnConfig();
    for (const rowCount of [1, 255, 256, 257, 512, 513]) {
      const annotations = Array.from({ length: rowCount }, (_, i) => ({
        originalInput: `1-${i + 1}-A-G`,
        input: `1 ${i + 1} . A G`,
        seq_region_name: '1',
        start: i + 1,
        end: i + 1,
        strand: 1,
        allele_string: 'A/G',
        most_severe_consequence: 'missense_variant',
        cadd_phred: i % 2 === 0 ? 20.5 : undefined,
        transcript_consequences:
          i % 10 === 0
            ? []
            : [
                {
                  impact: 'MODERATE',
                  gene_symbol: `G${i}`,
                  gene_id: `ENSG${i}`,
                  feature_type: 'Transcript',
                  transcript_id: `ENST${i}`,
                  consequence_terms: ['missense_variant'],
                },
              ],
      }));

      for (const delim of ['\t', ',']) {
        const direct = formatAnnotationsToTabular(annotations, cols, delim);
        const flat = flattenAnnotationData(annotations, cols);
        const viaFlat = formatToTabular(flat, cols, delim, true);
        assert.equal(direct.rowCount, rowCount);
        assert.equal(combineTabular(direct), viaFlat);

        // Also check formatToTabular without header across batch boundaries
        const noHeader = formatToTabular(flat, cols, delim, false);
        assert.equal(noHeader, direct.data);
      }
    }
  });

  it('handles malformed null/primitive consequence entries identically to flattenAnnotationData', () => {
    const cols = [
      { header: 'In', path: 'originalInput', isConsequenceLevel: false, defaultValue: '' },
      { header: 'Gene', path: 'gene_symbol', isConsequenceLevel: true, defaultValue: 'DEF' },
      { header: 'ZeroDef', path: 'score', isConsequenceLevel: true, defaultValue: 0 },
    ];
    const annotations = [
      {
        originalInput: 'v1',
        transcript_consequences: [{ gene_symbol: 'G1', score: 5 }, null, 'bad-entry'],
      },
    ];
    const direct = formatAnnotationsToTabular(annotations, cols, '\t');
    const flat = flattenAnnotationData(annotations, cols);
    assert.equal(combineTabular(direct), formatToTabular(flat, cols, '\t'));
    assert.deepEqual(direct.data.split('\n'), ['v1\tG1\t5', 'v1\tDEF\t', 'v1\tDEF\t']);
  });

  describe('extractField wildcard & nested edge cases', () => {
    it('supports nested wildcards, trailing wildcards, and non-object array elements', () => {
      const obj = {
        groups: [{ tags: [{ id: 'a' }, { id: 'b' }] }, { tags: [{ id: 'c' }] }],
        mixed: [{ v: 1 }, null, { v: null }, 'str'],
        nums: [10, 20],
        empty: [],
        notArray: { a: 1 },
      };

      assert.deepEqual(extractField(obj, { path: 'groups.*.tags.*.id', defaultValue: [] }), [
        ['a', 'b'],
        ['c'],
      ]);
      assert.deepEqual(extractField(obj, { path: 'nums.*', defaultValue: [] }), [10, 20]);
      assert.deepEqual(extractField(obj, { path: 'nums.*.', defaultValue: [] }), [10, 20]);
      assert.deepEqual(extractField(obj, { path: 'mixed.*.v', defaultValue: 0 }), [1, '', 0, '']);
      assert.deepEqual(extractField(obj, { path: 'empty.*.v', defaultValue: 'NONE' }), 'NONE');
      assert.deepEqual(extractField(obj, { path: 'notArray.*.a', defaultValue: 'NONE' }), 'NONE');
    });

    it('invokes formatter on missing simple paths but skips formatter on missing nested paths', () => {
      let simpleCalled = false;
      let nestedCalled = false;
      const simpleRes = extractField(
        {},
        {
          path: 'missing',
          defaultValue: 'DEF',
          formatter: (v) => {
            simpleCalled = true;
            return `fmt:${v}`;
          },
        }
      );
      const nestedRes = extractField(
        { a: null },
        {
          path: 'a.b',
          defaultValue: 'DEF',
          formatter: (v) => {
            nestedCalled = true;
            return `fmt:${v}`;
          },
        }
      );
      assert.equal(simpleCalled, true);
      assert.equal(simpleRes, 'fmt:DEF');
      assert.equal(nestedCalled, false);
      assert.equal(nestedRes, 'DEF');
    });
  });

  describe('serializeCell edge cases', () => {
    it('handles empty, null, undefined, finite/non-finite numbers, booleans, arrays, objects, and custom delimiters', () => {
      assert.equal(serializeCell('', '\t'), '');
      assert.equal(serializeCell(null, ','), '');
      assert.equal(serializeCell(undefined, '\t', { spreadsheetSafe: true }), '');
      assert.equal(serializeCell('', '', {}), '""');

      assert.equal(serializeCell(-0, ',', { spreadsheetSafe: true }), '0');
      assert.equal(serializeCell(-2.5, ',', { spreadsheetSafe: true }), '-2.5');
      assert.equal(serializeCell(-1.2e-7, '\t', { spreadsheetSafe: true }), '-1.2e-7');
      assert.equal(serializeCell(Number.NaN, ',', { spreadsheetSafe: true }), 'NaN');
      assert.equal(serializeCell(Infinity, ',', { spreadsheetSafe: true }), 'Infinity');
      assert.equal(serializeCell(-Infinity, ',', { spreadsheetSafe: true }), "'-Infinity");
      assert.equal(serializeCell(1.5, '.', {}), '"1.5"');

      assert.equal(serializeCell(true, '\t', { spreadsheetSafe: true }), 'true');
      assert.equal(serializeCell(false, ',', { spreadsheetSafe: true }), 'false');
      assert.equal(serializeCell(true, 't', {}), '"true"');

      assert.equal(serializeCell(['=a', 'b,c'], ',', { spreadsheetSafe: true }), `"'=a;b,c"`);
      assert.equal(serializeCell('\u00a0=1+1', ',', { spreadsheetSafe: true }), "'\u00a0=1+1");
      assert.equal(serializeCell('\t=1+1', '\t', { spreadsheetSafe: true }), "'\\t=1+1");
      assert.equal(serializeCell({ a: 1 }, '\t', {}), '{"a":1}');
      assert.equal(serializeCell({ a: 1 }, ',', {}), '"{""a"":1}"');
      assert.equal(serializeCell({ a: 'x,y' }, ',', {}), '"{""a"":""x,y""}"');
    });
  });

  describe('Chunked VCF/TSV/CSV piece generators & CLI file.js contracts', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const nock = require('nock');
    const sinon = require('sinon');
    const { filterAndFormatResults } = require('../src/variantLinkerProcessor');
    const { formatAnnotationsToVcf, formatAnnotationsToVcfPieces } = require('../src/vcfFormatter');
    const { vlCsqFormat } = require('../src/output/vcfFields');
    const { jsonPieces } = require('../src/output/pieces');
    const { processFileBased } = require('../src/cli/file');

    const collect = (out) => (typeof out === 'string' ? out : Array.from(out).join(''));
    const mockVep = (body) =>
      nock('https://rest.ensembl.org')
        .post('/vep/homo_sapiens/region')
        .query(true)
        .reply(200, body);
    const sampleVepItem = {
      input: '1 100 . A G . . .',
      seq_region_name: '1',
      start: 100,
      end: 100,
      strand: 1,
      allele_string: 'A/G',
      most_severe_consequence: 'missense_variant',
      transcript_consequences: [{ variant_allele: 'G', gene_symbol: 'G1', impact: 'MODERATE' }],
    };

    afterEach(() => nock.cleanAll());

    it('exports jsonPieces and matches TSV/CSV/VCF piece generators byte-for-byte', () => {
      const payload = { meta: { stepsPerformed: ['done'] }, annotationData: [sampleVepItem] };
      assert.equal(collect(jsonPieces(payload, true)), JSON.stringify(payload));
      assert.equal(collect(jsonPieces(payload, false)), JSON.stringify(payload, null, 2));

      const emptyCol = [{ header: 'M', path: 'nope', isConsequenceLevel: true, defaultValue: '' }];
      const batch513 = Array.from({ length: 513 }, (_, i) => ({
        originalInput: `1-${Math.floor(i / 2) + 100}-A-${i % 2 ? 'T' : 'G'}`,
        vcfString: `1-${Math.floor(i / 2) + 100}-A-${i % 2 ? 'T' : 'G'}`,
        variantKey: `1-${Math.floor(i / 2) + 100}-A-${i % 2 ? 'T' : 'G'}`,
        input: `1 ${i + 1} . A G`,
        seq_region_name: '1',
        start: i + 1,
        end: i + 1,
        strand: 1,
        allele_string: 'A/G',
        transcript_consequences: [
          {
            variant_allele: i % 2 ? 'T' : 'G',
            gene_symbol: `G${i}`,
            impact: i % 3 ? 'MODERATE' : 'HIGH',
          },
        ],
      }));
      const cases = [
        { annotations: [], columnConfig: undefined },
        { annotations: [{ transcript_consequences: [{}] }], columnConfig: emptyCol },
        { annotations: [{ transcript_consequences: [{}, {}] }], columnConfig: emptyCol },
        { annotations: [{ transcript_consequences: [{}] }], columnConfig: [] },
        { annotations: [{ transcript_consequences: [{}, {}, {}] }], columnConfig: [] },
        { annotations: buildEdgeCaseAnnotations(), columnConfig: undefined },
        { annotations: batch513, columnConfig: undefined },
      ];
      for (const fmt of ['TSV', 'CSV']) {
        for (const tc of cases) {
          const base = { annotationData: tc.annotations, meta: { stepsPerformed: [] } };
          const str = filterAndFormatResults(base, null, fmt, { columnConfig: tc.columnConfig });
          assert.equal(typeof str, 'string');
          const pieces = filterAndFormatResults(base, null, fmt, {
            columnConfig: tc.columnConfig,
            jsonPieces: true,
          });
          assert.notEqual(typeof pieces, 'string');
          assert.equal(collect(pieces), str);
        }
      }

      assert.equal(
        collect(formatAnnotationsToVcfPieces([], null, null, vlCsqFormat)),
        formatAnnotationsToVcf([], null, null, vlCsqFormat)
      );
      const vcfPieces = Array.from(formatAnnotationsToVcfPieces(batch513, null, null, vlCsqFormat));
      assert.ok(vcfPieces.length >= 2);
      assert.equal(vcfPieces.join(''), formatAnnotationsToVcf(batch513, null, null, vlCsqFormat));

      const base = { annotationData: batch513, meta: { stepsPerformed: [] } };
      const filter = { 'transcript_consequences.*.impact': { eq: 'HIGH' } };
      const fStr = filterAndFormatResults(base, filter, 'VCF');
      assert.equal(typeof fStr, 'string');
      assert.equal(
        collect(filterAndFormatResults(base, filter, 'VCF', { jsonPieces: true })),
        fStr
      );
    });

    it('emits single trailing stdout newline, atomic --save on mid-stream error, and Failed inputs: N', async () => {
      for (const output of ['VCF', 'TSV', 'JSON']) {
        mockVep([sampleVepItem]);
        const chunks = [];
        const stubWrite = sinon.stub(process.stdout, 'write').callsFake((chunk, cb) => {
          chunks.push(String(chunk));
          if (typeof cb === 'function') cb();
          return true;
        });
        try {
          await processFileBased({ variant: '1-100-A-G', output, cache: false });
          const text = chunks.join('');
          assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'), `${output} newline contract`);
        } finally {
          stubWrite.restore();
        }
      }

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-atomic-save-'));
      const targetPath = path.join(tmpDir, 'out.tsv');
      fs.writeFileSync(targetPath, 'ORIGINAL_GOOD_CONTENT\n');
      mockVep([sampleVepItem]);
      const boomCol = [
        {
          header: 'B',
          path: 'originalInput',
          isConsequenceLevel: false,
          formatter: () => {
            throw new Error('boom mid-stream');
          },
        },
      ];
      try {
        await assert.rejects(
          () =>
            processFileBased({
              variant: '1-100-A-G',
              output: 'TSV',
              save: targetPath,
              columnConfig: boomCol,
              cache: false,
            }),
          /boom mid-stream/
        );
        assert.equal(fs.readFileSync(targetPath, 'utf8'), 'ORIGINAL_GOOD_CONTENT\n');
        assert.deepEqual(
          fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp')),
          []
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      mockVep([sampleVepItem]);
      const prevExit = process.exitCode;
      const stderrLines = [];
      const stubErr = sinon
        .stub(console, 'error')
        .callsFake((...a) => stderrLines.push(a.join(' ')));
      const stubWrite = sinon.stub(process.stdout, 'write').callsFake((_c, cb) => {
        if (typeof cb === 'function') cb();
        return true;
      });
      try {
        process.exitCode = undefined;
        await processFileBased({ variants: '1-100-A-G,1-200-C-T', output: 'JSON', cache: false });
        assert.equal(process.exitCode, 1);
        assert.ok(stderrLines.some((l) => l.includes('Failed inputs: 1')));
      } finally {
        process.exitCode = prevExit;
        stubErr.restore();
        stubWrite.restore();
      }
    });
  });
});
