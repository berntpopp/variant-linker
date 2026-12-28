// src/inheritance/pedigreeUtils.js
'use strict';

/**
 * @fileoverview Utility functions related to pedigree data.
 * @module pedigreeUtils
 */

/**
 * Determines if a sample is male based on sex information in pedigree data.
 * Handles both string ('1') and number (1) representations.
 *
 * @param {string} sampleId - The sample ID to check.
 * @param {import('../dataTypes').Pedigree} pedigreeData - Map of sampleId to pedigree info objects.
 *                                             Each object should have a 'sex' property.
 * @returns {boolean} True if the sample is found and sex is 1, false otherwise.
 */
function isMale(sampleId, pedigreeData) {
  if (!pedigreeData || !sampleId || !pedigreeData.has(sampleId)) {
    return false;
  }
  const sample = pedigreeData.get(sampleId);
  // Check for both string '1' and number 1
  return !!sample && (sample.sex === '1' || sample.sex === 1);
}

/**
 * Determines if a sample is female based on sex information in pedigree data.
 * Handles both string ('2') and number (2) representations.
 *
 * @param {string} sampleId - The sample ID to check.
 * @param {import('../dataTypes').Pedigree} pedigreeData - Map of sampleId to pedigree info objects.
 *                                             Each object should have a 'sex' property.
 * @returns {boolean} True if the sample is found and sex is 2, false otherwise.
 */
function isFemale(sampleId, pedigreeData) {
  if (!pedigreeData || !sampleId || !pedigreeData.has(sampleId)) {
    return false;
  }
  const sample = pedigreeData.get(sampleId);
  // Check for both string '2' and number 2
  return !!sample && (sample.sex === '2' || sample.sex === 2);
}

/**
 * Pseudoautosomal regions, which are inherited like autosomes (1-based, inclusive).
 * https://www.ensembl.org/info/genome/genebuild/human_PARS.html
 * @type {Record<string, Record<string, number[][]>>}
 */
const PAR = {
  GRCh37: {
    X: [
      [60001, 2699520],
      [154931044, 155260560],
    ],
    Y: [
      [10001, 2649520],
      [59034050, 59363566],
    ],
  },
  GRCh38: {
    X: [
      [10001, 2781479],
      [155701383, 156030895],
    ],
    Y: [
      [10001, 2781479],
      [56887903, 57217415],
    ],
  },
};

/**
 * Classifies a position by how it is transmitted. Without a known assembly a position counts
 * as pseudoautosomal only when GRCh37 and GRCh38 agree.
 *
 * @param {{chrom?: string, pos?: number|string, assembly?: unknown}|null|undefined} variantInfo
 * @returns {'autosomal'|'X'|'Y'|'MT'}
 */
function getChromosomeType(variantInfo) {
  const chrom = String(variantInfo?.chrom ?? '')
    .toUpperCase()
    .replace(/^CHR/, '');
  if (chrom === 'M' || chrom === 'MT') return 'MT';
  if (chrom !== 'X' && chrom !== 'Y') return 'autosomal';
  const pos = Number(variantInfo?.pos);
  const known = PAR[String(variantInfo?.assembly)];
  const inPar = (known ? [known] : Object.values(PAR)).every((regions) =>
    regions[chrom].some(([start, end]) => pos >= start && pos <= end)
  );
  return inPar ? 'autosomal' : chrom;
}

module.exports = {
  getChromosomeType,
  isMale,
  isFemale,
};
