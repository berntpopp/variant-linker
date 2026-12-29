'use strict';
const assert = require('node:assert/strict');
const { deduceInheritancePatterns: deduce } = require('../src/inheritance/patternDeducer');
const { prioritizePattern } = require('../src/inheritance/patternPrioritizer');
const { checkSegregation } = require('../src/inheritance/segregationChecker');
const { isMale, isFemale } = require('../src/inheritance/pedigreeUtils');
const { analyzeCompoundHeterozygous } = require('../src/inheritance/compoundHetAnalyzer');
const sinon = require('sinon');
const { parsePedigreeText } = require('../src/pedReader');
const { analyzeInheritanceForSample } = require('../src/inheritance/inheritanceAnalyzer');

const roles = { index: 'child', mother: 'mother', father: 'father' };
const trio = (child, mother, father) => new Map(Object.entries({ child, mother, father }));
const pedigree = new Map([
  ['child', { affectedStatus: 2, fatherId: 'father', motherId: 'mother', sex: 1 }],
  ['mother', { affectedStatus: 1, sex: 2 }],
  ['father', { affectedStatus: 1, sex: 1 }],
]);

describe('Inheritance family contracts', () => {
  it('distinguishes pedigree evidence when affected genotypes or disease status are absent', () => {
    assert.deepEqual(deduce(trio('./.', '0/1', '0/0'), pedigree, null, { chrom: '1' }), [
      'unknown_no_affected_with_genotype',
    ]);
    assert.deepEqual(
      deduce(new Map([['mother', '0/1']]), new Map([['mother', { affectedStatus: 1 }]]), null, {
        chrom: '1',
      }),
      ['unknown_no_affected_with_genotype']
    );
    const referenceAffected = deduce(trio('0/0', '0/1', '0/0'), pedigree, null, { chrom: '1' });
    assert.ok(referenceAffected.includes('incomplete_segregation'));
    assert.deepEqual(deduce(trio('0/0', '0/0', '0/0'), pedigree, null, { chrom: '1' }), [
      'reference',
    ]);
  });
  for (const [child, mother, father, expected] of [
    ['0/1', '0/0', '0/0', 'de_novo'],
    ['0/1', '0/0', './.', 'de_novo_candidate'],
    ['0/1', './.', '0/0', 'de_novo_candidate'],
    ['1/1', '0/1', '0/1', 'autosomal_recessive'],
    ['1/1', '0/1', './.', 'autosomal_recessive_possible'],
    ['1/1', './.', '0/1', 'autosomal_recessive_possible'],
    ['0/1', '0/1', '0/0', 'autosomal_dominant'],
    ['0/0', '0/1', '0/1', 'reference'],
    ['0/1', './.', './.', 'unknown_with_missing_data'],
    ['0/1', '1/1', '1/1', 'autosomal_dominant'],
    ['./.', '0/0', '0/0', 'unknown_missing_genotype'],
  ]) {
    it(`deduces ${expected} for child ${child}, mother ${mother}, father ${father}`, () => {
      assert.ok(
        deduce(trio(child, mother, father), null, roles, { chrom: '1' }).includes(expected)
      );
    });
  }

  it('reports a possible X-linked origin with unknown sex and maternal transmission', () => {
    const result = deduce(trio('1', '0/1', '0'), null, roles, { chrom: 'chrX' });
    assert.ok(result.includes('x_linked_recessive_possible'));
  });

  for (const [call, expected] of [
    ['0/1', 'dominant'],
    ['1/1', 'homozygous'],
    ['0', 'reference'],
    ['./.', 'unknown_missing_genotype'],
  ]) {
    it(`classifies a single sample ${call} as ${expected}`, () => {
      assert.deepEqual(deduce(new Map([['child', call]]), null, null, { chrom: '1' }), [expected]);
    });
  }

  it('uses the documented default trio order and detects missing explicit members', () => {
    assert.deepEqual(deduce(trio('0/1', '0/0', '0/0'), null, null, { chrom: '1' }), ['de_novo']);
    assert.deepEqual(
      deduce(trio('0/1', '0/0', '0/0'), null, { ...roles, father: 'absent' }, { chrom: '1' }),
      ['unknown_missing_trio_genotype']
    );
    assert.deepEqual(deduce(new Map(), null, null, { chrom: '1' }), ['unknown_missing_genotypes']);
  });

  it('distinguishes unavailable pedigrees, absent affected individuals and reference calls', () => {
    assert.equal(
      checkSegregation('autosomal_dominant', new Map(), pedigree),
      'unknown_missing_data'
    );
    assert.equal(
      checkSegregation('autosomal_dominant', trio('0/1', '0/0', '0/0'), new Map()),
      'unknown_missing_data'
    );
    assert.equal(
      checkSegregation('autosomal_dominant', trio('./.', '0/0', '0/0'), pedigree),
      'unknown_missing_data'
    );
    assert.equal(
      checkSegregation('autosomal_dominant', trio('0/0', '0/1', '0/1'), pedigree),
      'does_not_segregate'
    );
    assert.equal(
      checkSegregation(
        'autosomal_dominant',
        new Map([['mother', '0/1']]),
        new Map([['mother', { affectedStatus: 1 }]])
      ),
      'unknown_no_affected'
    );
  });

  it('prioritizes established segregation evidence and handles unsupported patterns', () => {
    assert.equal(prioritizePattern([], null), 'unknown');
    assert.equal(
      prioritizePattern(
        ['autosomal_dominant', 'de_novo'],
        new Map([['de_novo', 'does_not_segregate']])
      ),
      'autosomal_dominant'
    );
    assert.equal(
      prioritizePattern(
        ['autosomal_dominant', 'de_novo'],
        new Map([
          ['de_novo', 'does_not_segregate'],
          ['autosomal_dominant', 'does_not_segregate'],
        ])
      ),
      'de_novo'
    );
    assert.equal(prioritizePattern(['novel', 'autosomal_dominant'], null), 'autosomal_dominant');
  });

  it('reads known sex codes without mistaking unknown sex for a known code', () => {
    assert.equal(isMale('child', pedigree), true);
    assert.equal(isFemale('mother', pedigree), true);
    assert.equal(isFemale('child', pedigree), false);
    assert.equal(isMale('absent', pedigree), false);
    assert.equal(isFemale('absent', pedigree), false);
  });

  it('keeps compound pairs possible when parents or genotype evidence are unavailable', () => {
    const variants = [{ variantKey: 'a' }, { variantKey: 'b' }];
    const genotypes = new Map([
      ['a', trio('0/1', '0/1', '0/0')],
      ['b', trio('0/1', '0/0', '0/1')],
    ]);
    assert.equal(
      analyzeCompoundHeterozygous(variants, genotypes, null, 'child').pattern,
      'compound_heterozygous_possible_no_pedigree'
    );
    assert.equal(
      analyzeCompoundHeterozygous(variants, genotypes, new Map([['child', {}]]), 'child').pattern,
      'compound_heterozygous_possible_missing_parents'
    );
    genotypes.get('a').delete('father');
    assert.equal(
      analyzeCompoundHeterozygous(variants, genotypes, pedigree, 'child').pattern,
      'compound_heterozygous_possible_missing_parent_genotypes'
    );
    assert.equal(analyzeCompoundHeterozygous([], genotypes, pedigree, 'child'), null);
    assert.equal(
      analyzeCompoundHeterozygous([{ variantKey: 'absent' }, {}], genotypes, pedigree, 'child'),
      null
    );
  });

  const paternal = ['0/1', '0/0', '0/1'];
  const maternal = ['0/1', '0/1', '0/0'];
  const bothParents = ['0/1', '0/1', '0/1'];
  const deNovo = ['0/1', '0/0', '0/0'];
  const motherMissing = ['0/1', './.', '0/1'];
  for (const [name, variants, partners, confirmed] of [
    ['two paternal variants in cis', [paternal, paternal], [null, null], []],
    ['two maternal variants in cis', [maternal, maternal], [null, null], []],
    ['a trans pair', [paternal, maternal], [[1], [0]], [0, 1]],
    [
      'a trans pair beside a cis variant',
      [paternal, paternal, maternal],
      [[2], [2], [0, 1]],
      [0, 1, 2],
    ],
    [
      'cis variants beside an unphased one',
      [paternal, paternal, bothParents],
      [[2], [2], [0, 1]],
      [],
    ],
    ['two variants carried by both parents', [bothParents, bothParents], [[1], [0]], []],
    ['a de novo and an inherited variant', [deNovo, paternal], [[1], [0]], []],
    ['a missing mother', [motherMissing, paternal], [[1], [0]], []],
    [
      'a trans pair beside an unphased variant',
      [paternal, maternal, motherMissing],
      [[1], [0], [0, 1]],
      [0, 1],
    ],
  ]) {
    it(`lists only valid compound partners for ${name}`, () => {
      const keys = variants.map((_, index) => `1-${index + 1}00-A-C`);
      const annotations = keys.map((variantKey) => ({ variantKey, gene_symbol: 'GENE' }));
      const genotypes = new Map(keys.map((key, index) => [key, trio(...variants[index])]));
      for (const [ped, map] of [
        [pedigree, null],
        [null, roles],
      ]) {
        const results = analyzeInheritanceForSample(annotations, genotypes, ped, map);
        keys.forEach((key, index) => {
          const { compHetDetails, possiblePatterns } = results.get(key);
          assert.deepEqual(
            compHetDetails?.partnerVariantKeys ?? null,
            partners[index]?.map((partner) => keys[partner]) ?? null
          );
          assert.equal(Boolean(compHetDetails?.isCandidate), confirmed.includes(index));
          assert.equal(
            possiblePatterns.some((pattern) => pattern.startsWith('compound')),
            partners[index] !== null
          );
        });
      }
    });
  }

  describe('pedigrees with several families', () => {
    const first = 'F1 child father mother 1 2\nF1 father 0 0 1 1\nF1 mother 0 0 2 1\n';
    const second = 'F2 other 0 0 1 2\n';
    const key = '1-100-A-C';
    const analyze = (ped, extra = {}, map = null) =>
      analyzeInheritanceForSample(
        [{ variantKey: key }],
        new Map([[key, new Map([...trio('1/1', '0/1', '0/1'), ...Object.entries(extra)])]]),
        parsePedigreeText(ped),
        map
      ).get(key).prioritizedPattern;
    let warn;
    beforeEach(() => {
      warn = sinon.stub(console, 'warn');
    });
    afterEach(() => warn.restore());

    it('analyzes only the index family and warns about other genotyped families', () => {
      assert.equal(analyze(first + second, { other: '0/0' }), 'autosomal_recessive');
      assert.equal(warn.callCount, 1);
      assert.match(warn.firstCall.args[0], /only for family "F1"/);
      assert.equal(analyze(second + first, { other: '0/0' }, roles), 'autosomal_recessive');
      assert.equal(
        analyze(first + second, { other: '0/1' }, { index: 'other' }),
        'autosomal_dominant'
      );
      assert.equal(
        analyze(first + second, { other: '0/0' }, { index: 'unlisted' }),
        'autosomal_recessive'
      );
    });

    it('chooses a genotyped index and stays silent about families without genotypes', () => {
      const variants = [key, '1-200-A-C'].map((variantKey) => ({ variantKey, gene_symbol: 'G' }));
      const genotypes = new Map([
        [key, trio('0/1', '0/1', '0/0')],
        ['1-200-A-C', trio('0/1', '0/0', '0/1')],
      ]);
      const results = analyzeInheritanceForSample(
        variants,
        genotypes,
        parsePedigreeText(second + first),
        null
      );
      assert.equal(results.get(key).prioritizedPattern, 'compound_heterozygous');
      assert.equal(warn.callCount, 0);
    });

    it('rejects a sample ID used by two families', () => {
      assert.throws(() => parsePedigreeText(`${first}F2 child 0 0 2 1\n`), /"F1" and "F2"/);
    });
  });

  it('accounts for absent genotype keys and can use genotype sample order without pedigree', () => {
    assert.equal(analyzeInheritanceForSample([], new Map(), null, null).size, 0);
    const annotations = [
      { variantKey: '1-100-A-C', transcript_consequences: [{ gene_symbol: 'GENE' }] },
    ];
    assert.equal(
      analyzeInheritanceForSample(annotations, new Map(), null, null).get('1-100-A-C')
        .prioritizedPattern,
      'unknown_missing_genotypes'
    );
    const genotypes = new Map([['1-100-A-C', new Map([['child', '0/1']])]]);
    assert.equal(
      analyzeInheritanceForSample(annotations, genotypes, null, null).get('1-100-A-C')
        .prioritizedPattern,
      'dominant'
    );
  });

  describe('clinical pedigree and scoring regression contracts', () => {
    it('handles array annotation.gene_symbol written by scoring (e.g. nephro_variant_score)', () => {
      const annotations = [
        { variantKey: '1-100-A-G', gene_symbol: ['ABCA4', 'GENE2'] },
        { variantKey: '1-200-C-T', gene_symbol: ['ABCA4'] },
      ];
      const genotypes = new Map([
        ['1-100-A-G', trio('0/1', '0/0', '0/1')],
        ['1-200-C-T', trio('0/1', '0/1', '0/0')],
      ]);
      const results = analyzeInheritanceForSample(annotations, genotypes, pedigree, null);
      assert.equal(results.get('1-100-A-G').prioritizedPattern, 'compound_heterozygous');
      assert.equal(results.get('1-200-C-T').prioritizedPattern, 'compound_heterozygous');
      assert.equal(results.get('1-100-A-G').compHetDetails.geneSymbol, 'ABCA4');
    });

    it('rejects autosomal_recessive when an unaffected sibling is homozygous ALT', () => {
      const ped = parsePedigreeText(
        'F1 dad 0 0 1 1\nF1 mom 0 0 2 1\nF1 child dad mom 1 2\nF1 sib dad mom 2 1\n'
      );
      const callMap = new Map([
        ['dad', '0/1'],
        ['mom', '0/1'],
        ['child', '1/1'],
        ['sib', '1/1'],
      ]);
      assert.equal(checkSegregation('autosomal_recessive', callMap, ped), 'does_not_segregate');
      const result = analyzeInheritanceForSample(
        [{ variantKey: '1-100-A-G' }],
        new Map([['1-100-A-G', callMap]]),
        ped,
        null
      ).get('1-100-A-G');
      assert.notEqual(result.prioritizedPattern, 'autosomal_recessive');
      assert.ok(!result.possiblePatterns.includes('autosomal_recessive'));
    });

    it('is PED-order independent for de_novo when another affected sibling lacks the variant', () => {
      const pedA = parsePedigreeText(
        'F1 dad 0 0 1 1\nF1 mom 0 0 2 1\nF1 c1 dad mom 1 2\nF1 c2 dad mom 2 2\n'
      );
      const pedB = parsePedigreeText(
        'F1 dad 0 0 1 1\nF1 mom 0 0 2 1\nF1 c2 dad mom 2 2\nF1 c1 dad mom 1 2\n'
      );
      const callMap = new Map([
        ['dad', '0/0'],
        ['mom', '0/0'],
        ['c1', '0/1'],
        ['c2', '0/0'],
      ]);
      const resA = analyzeInheritanceForSample(
        [{ variantKey: '1-100-A-G' }],
        new Map([['1-100-A-G', callMap]]),
        pedA,
        null
      ).get('1-100-A-G');
      const resB = analyzeInheritanceForSample(
        [{ variantKey: '1-100-A-G' }],
        new Map([['1-100-A-G', callMap]]),
        pedB,
        null
      ).get('1-100-A-G');
      assert.deepEqual(resA, resB);
      assert.equal(resA.prioritizedPattern, 'incomplete_segregation');
      assert.ok(!resA.possiblePatterns.includes('de_novo'));
    });

    it('rejects compound_heterozygous when an unaffected sibling carries both alleles or a parent is 1/1', () => {
      const ped = parsePedigreeText(
        'F1 dad 0 0 1 1\nF1 mom 0 0 2 1\nF1 c1 dad mom 1 2\nF1 unaffSib dad mom 2 1\n'
      );
      const anns = [
        { variantKey: '1-100-A-G', gene_symbol: 'ABCA4' },
        { variantKey: '1-200-C-T', gene_symbol: 'ABCA4' },
      ];
      const gtTransUnaff = new Map([
        [
          '1-100-A-G',
          new Map([
            ['dad', '0/1'],
            ['mom', '0/0'],
            ['c1', '0/1'],
            ['unaffSib', '0/1'],
          ]),
        ],
        [
          '1-200-C-T',
          new Map([
            ['dad', '0/0'],
            ['mom', '0/1'],
            ['c1', '0/1'],
            ['unaffSib', '0/1'],
          ]),
        ],
      ]);
      const resUnaff = analyzeInheritanceForSample(anns, gtTransUnaff, ped, null);
      assert.notEqual(resUnaff.get('1-100-A-G').prioritizedPattern, 'compound_heterozygous');
      assert.equal(resUnaff.get('1-100-A-G').compHetDetails, undefined);

      const gtHomParent = new Map([
        ['1-100-A-G', trio('0/1', '0/0', '1/1')],
        ['1-200-C-T', trio('0/1', '0/1', '0/0')],
      ]);
      const resHomParent = analyzeInheritanceForSample(anns, gtHomParent, pedigree, null);
      assert.notEqual(resHomParent.get('1-100-A-G').prioritizedPattern, 'compound_heterozygous');
      assert.equal(resHomParent.get('1-100-A-G').compHetDetails, undefined);
    });

    it('does not mark compound_heterozygous as segregating candidate when another affected sibling is 0/0', () => {
      const ped = parsePedigreeText(
        'F1 dad 0 0 1 1\nF1 mom 0 0 2 1\nF1 c1 dad mom 1 2\nF1 c2 dad mom 2 2\n'
      );
      const anns = [
        { variantKey: '1-100-A-G', gene_symbol: 'ABCA4' },
        { variantKey: '1-200-C-T', gene_symbol: 'ABCA4' },
      ];
      const gt = new Map([
        [
          '1-100-A-G',
          new Map([
            ['dad', '0/1'],
            ['mom', '0/0'],
            ['c1', '0/1'],
            ['c2', '0/0'],
          ]),
        ],
        [
          '1-200-C-T',
          new Map([
            ['dad', '0/0'],
            ['mom', '0/1'],
            ['c1', '0/1'],
            ['c2', '0/0'],
          ]),
        ],
      ]);
      const res = analyzeInheritanceForSample(anns, gt, ped, null).get('1-100-A-G');
      assert.equal(res.prioritizedPattern, 'incomplete_segregation');
      assert.notEqual(res.segregationStatus.compound_heterozygous, 'segregates');
      assert.notEqual(res.compHetDetails?.isCandidate, true);
    });

    it('uses the resolved pedigree index for Pass 2 when sampleMap.index is unlisted', () => {
      const anns = [
        { variantKey: '1-100-A-G', gene_symbol: 'ABCA4' },
        { variantKey: '1-200-C-T', gene_symbol: 'ABCA4' },
      ];
      const gt = new Map([
        ['1-100-A-G', trio('0/1', '0/0', '0/1')],
        ['1-200-C-T', trio('0/1', '0/1', '0/0')],
      ]);
      const res = analyzeInheritanceForSample(anns, gt, pedigree, { index: 'unlisted' });
      assert.equal(res.get('1-100-A-G').prioritizedPattern, 'compound_heterozygous');
      assert.equal(res.get('1-200-C-T').prioritizedPattern, 'compound_heterozygous');
    });

    it('keeps autosomal_dominant when affected father transmits A and unaffected mother transmits benign SNP B', () => {
      const ped = parsePedigreeText(
        'F1 child father mother 1 2\nF1 father 0 0 1 2\nF1 mother 0 0 2 1\n'
      );
      const anns = [
        { variantKey: '1-100-A-G', gene_symbol: 'PKD1' },
        { variantKey: '1-200-C-T', gene_symbol: 'PKD1' },
      ];
      const gt = new Map([
        ['1-100-A-G', trio('0/1', '0/0', '0/1')],
        ['1-200-C-T', trio('0/1', '0/1', '0/0')],
      ]);
      const res = analyzeInheritanceForSample(anns, gt, ped, null);
      assert.equal(res.get('1-100-A-G').prioritizedPattern, 'autosomal_dominant');
      assert.equal(res.get('1-100-A-G').compHetDetails, undefined);
      assert.equal(res.get('1-200-C-T').prioritizedPattern, 'incomplete_segregation');
    });

    it('keeps autosomal_dominant when affected father transmits A and a benign SNP B is carried by both parents', () => {
      const ped = parsePedigreeText(
        'F1 child father mother 1 2\nF1 father 0 0 1 2\nF1 mother 0 0 2 1\n'
      );
      const anns = [
        { variantKey: '1-100-A-G', gene_symbol: 'PKD1' },
        { variantKey: '1-200-C-T', gene_symbol: 'PKD1' },
      ];
      const gt = new Map([
        ['1-100-A-G', trio('0/1', '0/0', '0/1')],
        ['1-200-C-T', trio('0/1', '0/1', '0/1')],
      ]);
      const res = analyzeInheritanceForSample(anns, gt, ped, null);
      assert.equal(res.get('1-100-A-G').prioritizedPattern, 'autosomal_dominant');
      assert.equal(res.get('1-100-A-G').compHetDetails?.isCandidate, false);
    });

    it('retains possible compound_heterozygous in an affected singleton without parents', () => {
      const ped = parsePedigreeText('F1 child 0 0 1 2\n');
      const anns = [
        { variantKey: '1-100-A-G', gene_symbol: 'ABCA4' },
        { variantKey: '1-200-C-T', gene_symbol: 'ABCA4' },
      ];
      const gt = new Map([
        ['1-100-A-G', new Map([['child', '0/1']])],
        ['1-200-C-T', new Map([['child', '0/1']])],
      ]);
      const res = analyzeInheritanceForSample(anns, gt, ped, null);
      assert.equal(
        res.get('1-100-A-G').prioritizedPattern,
        'compound_heterozygous_possible_missing_parents'
      );
      assert.equal(
        res.get('1-200-C-T').prioritizedPattern,
        'compound_heterozygous_possible_missing_parents'
      );
    });

    it('still prioritizes confirmed compound_heterozygous when unaffected carrier parents transmit trans variants', () => {
      const anns = [
        { variantKey: '1-100-A-G', gene_symbol: 'ABCA4' },
        { variantKey: '1-200-C-T', gene_symbol: 'ABCA4' },
      ];
      const gt = new Map([
        ['1-100-A-G', trio('0/1', '0/0', '0/1')],
        ['1-200-C-T', trio('0/1', '0/1', '0/0')],
      ]);
      const res = analyzeInheritanceForSample(anns, gt, pedigree, null);
      assert.equal(res.get('1-100-A-G').prioritizedPattern, 'compound_heterozygous');
      assert.equal(res.get('1-200-C-T').prioritizedPattern, 'compound_heterozygous');
      assert.equal(res.get('1-100-A-G').compHetDetails?.isCandidate, true);
    });

    it('rejects x_linked_dominant on non-PAR X when affected son has unaffected variant father and ref mother', () => {
      const ped = parsePedigreeText(
        'F1 father 0 0 1 1\nF1 mother 0 0 2 1\nF1 child father mother 1 2\n'
      );
      const res = analyzeInheritanceForSample(
        [{ variantKey: 'X-50000000-A-G' }],
        new Map([['X-50000000-A-G', trio('1', '0/0', '1')]]),
        ped,
        null
      ).get('X-50000000-A-G');
      assert.ok(!res.possiblePatterns.includes('x_linked_dominant'));
      assert.equal(res.prioritizedPattern, 'de_novo');
    });
  });
});
