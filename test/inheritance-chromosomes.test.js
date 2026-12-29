'use strict';
const assert = require('node:assert/strict');
const { deduceInheritancePatterns: deduce } = require('../src/inheritance/patternDeducer');
const { getChromosomeType } = require('../src/inheritance/pedigreeUtils');
const { analyzeInheritanceForSample } = require('../src/inheritance/inheritanceAnalyzer');

const roles = { index: 'child', mother: 'mother', father: 'father' };
const NON_PAR = { X: 'X-50000000-A-G', Y: 'chrY-7000000-A-G', MT: 'chrM-3243-A-G' };
const calls = (child, mother, father) => new Map(Object.entries({ child, mother, father }));
const pedigree = (sex, motherStatus = 1, fatherStatus = 1) =>
  new Map([
    ['child', { affectedStatus: 2, fatherId: 'father', motherId: 'mother', sex }],
    ['mother', { affectedStatus: motherStatus, sex: 2 }],
    ['father', { affectedStatus: fatherStatus, sex: 1 }],
  ]);
const label = (variantKey, genotypes, ped, map = null, assembly_name = undefined) =>
  analyzeInheritanceForSample(
    [{ variantKey, assembly_name }],
    new Map([[variantKey, genotypes]]),
    ped,
    map
  ).get(variantKey);

describe('Inheritance on X, Y and mitochondrial DNA', () => {
  for (const [chrom, child, mother, father, expected] of [
    ['X', '1', '0/1', '0', 'x_linked_recessive_possible'],
    ['X', '1/1', '0/1', '0/0', 'x_linked_recessive_possible'],
    ['X', '1/1', '0/1', '1/1', 'x_linked_recessive_possible'],
    ['X', '0/1', '0/1', '0/0', 'x_linked_dominant'],
    ['X', '0/1', '0/0', '1', 'x_linked_dominant'],
    ['X', '0/1', '0/0', '0', 'de_novo'],
    ['X', '0/1', '0/0', '.', 'de_novo_candidate'],
    ['X', '0/1', './.', '.', 'unknown_with_missing_data'],
    ['X', '1', '0/0', '1', 'de_novo'],
    ['X', '1', '0/0', '.', 'de_novo'],
    ['X', '1/1', '0/0', '1/1', 'de_novo_candidate'],
    ['X', '1', './.', '0', 'potential_x_linked'],
    ['Y', '1', './.', '1', 'y_linked'],
    ['Y', '1/1', '0/0', '1/1', 'y_linked'],
    ['Y', '1', './.', '0', 'de_novo'],
    ['MT', '1', '1', '0', 'mitochondrial'],
    ['MT', '1/1', '0/1', '0/0', 'mitochondrial'],
    ['MT', '1/1', '0/0', '1/1', 'de_novo'],
    ['MT', '1', '.', '0', 'mitochondrial'],
  ]) {
    it(`trio ${chrom}: child ${child}, mother ${mother}, father ${father} is ${expected}`, () => {
      const result = label(NON_PAR[chrom], calls(child, mother, father), null, roles);
      assert.equal(result.prioritizedPattern, expected);
    });
  }

  for (const [chrom, sex, child, mother, father, motherStatus, fatherStatus, expected] of [
    ['X', 1, '1/1', '0/1', '1/1', 1, 2, 'x_linked_recessive'], // The affected father is irrelevant.
    ['X', 1, '1', '0/1', '0', 1, 1, 'x_linked_recessive'],
    ['X', 1, '1', '0/0', '1', 1, 1, 'de_novo'],
    ['X', 1, '1', '0/0', '.', 1, 1, 'de_novo'],
    ['X', 2, '0/1', '0/1', '0', 2, 1, 'x_linked_dominant'],
    ['X', 2, '0/1', '0/1', '0', 1, 1, 'x_linked_dominant'],
    ['X', 2, '1/1', '0/1', '1', 1, 2, 'x_linked_recessive'],
    ['X', 2, '0/1', '0/0', '0', 1, 1, 'de_novo'],
    ['X', 0, '1/1', '0/1', '0/0', 1, 1, 'x_linked_recessive_possible'],
    ['X', 0, '1', '0/1', '0', 1, 1, 'x_linked_recessive'],
    ['Y', 1, '1', './.', '1', 1, 2, 'y_linked'],
    ['Y', 1, '1', './.', '0', 1, 1, 'de_novo'],
    ['Y', 2, '0/1', '0/0', '1', 1, 1, 'non_mendelian'],
    ['MT', 2, '1', '1', '0', 2, 1, 'mitochondrial'],
    ['MT', 1, '0/1', '0/1', '0/0', 1, 1, 'mitochondrial'],
    ['MT', 1, '1/1', '0/0', '1/1', 1, 1, 'de_novo'],
  ]) {
    it(`pedigree ${chrom}: sex ${sex} ${child}, mother ${mother} (${motherStatus}), father ${father} (${fatherStatus}) is ${expected}`, () => {
      const result = label(
        NON_PAR[chrom],
        calls(child, mother, father),
        pedigree(sex, motherStatus, fatherStatus)
      );
      assert.equal(result.prioritizedPattern, expected);
      assert.ok(!result.possiblePatterns.some((pattern) => pattern.startsWith('autosomal')));
    });
  }

  it('gives a hemizygous single sample one label however the caller writes it', () => {
    for (const [chrom, expected] of [
      ['X', 'potential_x_linked'],
      ['chrY', 'y_linked'],
      ['chrM', 'mitochondrial'],
      ['MT', 'mitochondrial'],
    ])
      for (const gt of ['1', '1/1'])
        assert.deepEqual(deduce(new Map([['child', gt]]), null, null, { chrom, pos: 7000000 }), [
          expected,
        ]);
  });

  it('treats pseudoautosomal positions as autosomal for the annotated assembly', () => {
    const genotypes = calls('1/1', '0/1', '0/1');
    const at = (assembly) =>
      label('X-2750000-A-G', genotypes, pedigree(1), null, assembly).prioritizedPattern;
    assert.equal(at('GRCh38'), 'autosomal_recessive');
    assert.equal(at('GRCh37'), 'x_linked_dominant');
    for (const [chrom, pos, assembly, expected] of [
      ['X', 2781479, 'GRCh38', 'autosomal'],
      ['X', 2781480, 'GRCh38', 'X'],
      ['chrX', 155000000, 'GRCh37', 'autosomal'],
      ['chrX', 155000000, 'GRCh38', 'X'],
      ['Y', 2649521, 'GRCh37', 'Y'],
      ['X', 1000000, undefined, 'autosomal'],
      ['X', 2750000, undefined, 'X'],
    ])
      assert.equal(getChromosomeType({ chrom, pos, assembly }), expected);
  });

  it('rejects father-to-son transmission on non-PAR chrX as de_novo or x_linked_dominant', () => {
    const ped = new Map([
      ['father', { affectedStatus: 2, fatherId: '0', motherId: '0', sex: 1 }],
      ['mother', { affectedStatus: 1, fatherId: '0', motherId: '0', sex: 2 }],
      ['son', { affectedStatus: 2, fatherId: 'father', motherId: 'mother', sex: 1 }],
    ]);
    const result = label(
      NON_PAR.X,
      new Map([
        ['son', '1'],
        ['mother', '0/0'],
        ['father', '1'],
      ]),
      ped
    );
    assert.equal(result.prioritizedPattern, 'non_mendelian');
    assert.ok(!result.possiblePatterns.includes('de_novo'));
    assert.ok(!result.possiblePatterns.includes('x_linked_dominant'));
  });

  it('does not pair variants of one haploid chromosome as compound heterozygous', () => {
    for (const [first, second, sex] of [
      ['MT-3243-A-G', 'MT-3300-A-G', 2],
      ['Y-7000000-A-G', 'Y-7000100-A-G', 1],
      ['X-50000000-A-G', 'X-50000100-A-G', 1],
    ]) {
      const annotations = [first, second].map((variantKey) => ({
        variantKey,
        transcript_consequences: [{ gene_symbol: 'GENE' }],
      }));
      const genotypes = new Map([
        [first, calls('0/1', '0/1', '0/0')],
        [second, calls('0/1', '0/0', '0/1')],
      ]);
      for (const result of analyzeInheritanceForSample(
        annotations,
        genotypes,
        pedigree(sex),
        null
      ).values())
        assert.equal(result.compHetDetails, undefined);
    }
  });
});
