'use strict';

const assert = require('node:assert/strict');
const converter = require('../src/convertVcfToEnsemblFormat');
const { convertVcfToEnsemblFormat } = converter;

describe('convertVcfToEnsemblFormat', () => {
  it('converts SNVs and strips case-insensitive chr prefix', () => {
    assert.deepEqual(convertVcfToEnsemblFormat('chr1-12345-A-T'), {
      region: '1:12345-12345:1',
      allele: 'T',
    });
    assert.deepEqual(convertVcfToEnsemblFormat('CHRX-500-G-C'), {
      region: 'X:500-500:1',
      allele: 'C',
    });
  });

  it('converts standard anchored deletions and insertions', () => {
    assert.deepEqual(convertVcfToEnsemblFormat('chr20-2-TC-T'), {
      region: '20:3-3:1',
      allele: '-',
    });
    assert.deepEqual(convertVcfToEnsemblFormat('chr8-12600-C-CA'), {
      region: '8:12601-12600:1',
      allele: 'A',
    });
  });

  it('converts MNPs, padded insertions, and right-aligned deletions', () => {
    assert.deepEqual(convertVcfToEnsemblFormat('chr1-100-AT-GC'), {
      region: '1:100-101:1',
      allele: 'GC',
    });
    assert.deepEqual(convertVcfToEnsemblFormat('1-100-AT-ATT'), {
      region: '1:102-101:1',
      allele: 'T',
    });
    assert.deepEqual(convertVcfToEnsemblFormat('1-100-TA-A'), {
      region: '1:100-100:1',
      allele: '-',
    });
  });

  it('trims common prefix and suffix on anchored complex indels for both region and allele', () => {
    assert.deepEqual(convertVcfToEnsemblFormat('1-100-CAT-CG'), {
      region: '1:101-102:1',
      allele: 'G',
    });
    assert.deepEqual(convertVcfToEnsemblFormat('1-100-CATG-CCG'), {
      region: '1:101-102:1',
      allele: 'C',
    });
    assert.deepEqual(convertVcfToEnsemblFormat('1-100-AT-GGC'), {
      region: '1:100-101:1',
      allele: 'GGC',
    });
  });

  it('rejects invalid inputs and does not export dead stub convertEnsemblToVcfFormat', () => {
    assert.throws(() => convertVcfToEnsemblFormat(''), /non-empty string/);
    assert.throws(() => convertVcfToEnsemblFormat('1-100-A'), /expected "chrom-pos-ref-alt"/);
    assert.throws(() => convertVcfToEnsemblFormat('1-abc-A-T'), /Invalid position/);
    assert.equal('convertEnsemblToVcfFormat' in converter, false);
  });
});
