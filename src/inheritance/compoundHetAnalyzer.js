// src/inheritance/compoundHetAnalyzer.js
'use strict';

/**
 * @fileoverview Analyzes variants within a gene for potential compound heterozygous inheritance.
 * @module compoundHetAnalyzer
 */

const debugDetailed = require('debug')('variant-linker:detailed');
const { isHet, isHomAlt, isVariant, isRef, isMissing } = require('./genotypeUtils');

/**
 * Analyzes a set of variants within the same gene (for a specific index sample)
 * to detect potential compound heterozygous inheritance patterns.
 * Requires pedigree data with parental genotypes for confirmation.
 *
 * @param {import('../dataTypes').Annotation[]} geneVariants - Array of variant annotation objects for a gene.
 *   Each object must have a `variantKey`.
 * @param {Map<string, Map<string, string>>} genotypesMap - Maps variants to genotypes
 * @param {import('../dataTypes').Pedigree|null} pedigreeData - Parsed pedigree data. Required for CompHet.
 * @param {string} indexSampleId - The ID of the index/proband sample.
 * @returns {import('../dataTypes').CompoundHetResult|null} Result of compound heterozygous analysis,
 *   or null if not applicable, including when all variants come from the same parent.
 *   Result object structure:
 *   {
 *     isCompHet: boolean, // True if confirmed with parental data
 *     isPossible: boolean, // True if het variants found but parents inconclusive
 *     pattern: string, // 'compound_heterozygous' or 'possible'
 *     variantKeys: Array<string>, // Het variants in index
 *     paternalVariantKeys?: Array<string>, // Variants likely inherited from father
 *     maternalVariantKeys?: Array<string>, // Variants likely inherited from mother
 *     ambiguousVariantKeys?: Array<string> // Variants with unclear parent of origin
 *   }
 */
function analyzeCompoundHeterozygous(geneVariants, genotypesMap, pedigreeData, indexSampleId) {
  const geneSymbol = geneVariants?.[0]?.transcript_consequences?.[0]?.gene_symbol || 'Unknown Gene';
  debugDetailed(`--- Entering analyzeCompoundHeterozygous for gene ${geneSymbol} ---`);
  debugDetailed(`  Args: variant count=${geneVariants?.length}, index=${indexSampleId}`);

  // --- Preconditions ---
  if (!geneVariants || geneVariants.length < 2 || !indexSampleId || !genotypesMap) {
    debugDetailed(
      `  CompHet: Invalid args - Variants=${geneVariants?.length}, ` +
        `Index=${indexSampleId}, GenotypesMap=${!!genotypesMap}`
    );
    debugDetailed(`--- Exiting: Not enough het variants in index ---`);
    return null;
  }

  // Collect unaffected family members (used to exclude recessive variants that are hom-alt
  // or trans-compound-het in an unaffected individual) and other affected family members
  // (used to exclude candidate het variants where a genotyped affected relative is hom-ref,
  // preventing benign parental SNPs from pairing against a vertical dominant variant; caveat:
  // assumes locus homogeneity and does not model rare intrafamilial phenocopies).
  /** @type {string[]} */
  const unaffectedIds = [];
  /** @type {string[]} */
  const affectedIds = [];
  if (pedigreeData && pedigreeData.size > 0) {
    for (const [sampleId, member] of pedigreeData.entries()) {
      if (sampleId === indexSampleId) continue;
      if (Number(member.affectedStatus) === 1) {
        unaffectedIds.push(sampleId);
      } else if (Number(member.affectedStatus) === 2) {
        affectedIds.push(sampleId);
      }
    }
  }

  // --- Find Heterozygous Variants in Index ---
  /** @type {string[]} */
  const hetVariantKeys = [];
  for (const variant of geneVariants) {
    const variantKey = variant.variantKey; // Assuming variantKey is added during processing
    if (!variantKey) {
      debugDetailed(
        `  CompHet: Skipping variant - missing variantKey. ` +
          `OriginalInput: ${variant.originalInput}`
      );
      continue;
    }

    const variantGenotypes = genotypesMap.get(variantKey);
    if (!variantGenotypes) {
      debugDetailed(`  CompHet: No genotypes found in map for variant ${variantKey}`);
      continue;
    }

    if (!variantGenotypes.has(indexSampleId)) {
      debugDetailed(`  CompHet: No genotype for index ${indexSampleId} in variant ${variantKey}`);
      continue;
    }

    const indexGt = variantGenotypes.get(indexSampleId);
    if (isHet(indexGt)) {
      if (unaffectedIds.some((id) => isHomAlt(variantGenotypes.get(id)))) {
        debugDetailed(
          `  CompHet: Skipping ${variantKey} - an unaffected family member is homozygous ALT.`
        );
        continue;
      }
      if (affectedIds.some((id) => isRef(variantGenotypes.get(id)))) {
        debugDetailed(
          `  CompHet: Skipping ${variantKey} - an affected family member is homozygous REF.`
        );
        continue;
      }
      debugDetailed(
        `  CompHet: Index ${indexSampleId} is Het ('${indexGt}') for variant ${variantKey}`
      );
      hetVariantKeys.push(variantKey);
    } else {
      debugDetailed(
        `  CompHet: Index ${indexSampleId} not het ('${indexGt}') for variant ${variantKey}`
      );
    }
  }

  // Need at least two heterozygous variants in index for CompHet
  if (hetVariantKeys.length < 2) {
    debugDetailed(`--- Exiting: Not enough het variants (${hetVariantKeys.length})`);
    return null;
  }
  debugDetailed(`  CompHet: Found ${hetVariantKeys.length} het variants.`);

  // --- Initialize Result Object ---
  /** @type {import('../dataTypes').CompoundHetResult} */
  const result = {
    isCompHet: false,
    isPossible: true, // It's possible if we have >= 2 het variants in index
    pattern: 'compound_heterozygous_possible', // Default to possible
    variantKeys: hetVariantKeys,
    paternalVariantKeys: [],
    maternalVariantKeys: [],
    ambiguousVariantKeys: [],
  };

  // --- Check Parental Inheritance (Requires Pedigree) ---
  if (!pedigreeData || pedigreeData.size === 0) {
    debugDetailed(`  CompHet: No pedigree data. Cannot confirm. Marking as 'possible'.`);
    result.pattern = 'compound_heterozygous_possible_no_pedigree';
    if (debugDetailed.enabled) {
      debugDetailed(`--- Exiting: ${geneSymbol}, Result: ${JSON.stringify(result)} ---`);
    }
    return result;
  }

  const indexData = pedigreeData.get(indexSampleId);
  const fatherId = indexData?.fatherId;
  const motherId = indexData?.motherId;

  // Check for valid parent IDs in PED and existence in genotypesMap
  const hasValidParents =
    fatherId &&
    fatherId !== '0' &&
    pedigreeData.has(fatherId) &&
    motherId &&
    motherId !== '0' &&
    pedigreeData.has(motherId);

  if (!fatherId || !motherId || !hasValidParents) {
    debugDetailed(`  CompHet: No valid parent info for index ${indexSampleId}.`);
    result.pattern = 'compound_heterozygous_possible_missing_parents';
    if (debugDetailed.enabled) {
      debugDetailed(`--- Exiting: ${geneSymbol}, Result: ${JSON.stringify(result)} ---`);
    }
    return result;
  }

  // Check if parents have genotypes available (check first variant for presence)
  const firstVariantKey = hetVariantKeys[0];
  const firstVariantGenotypes = genotypesMap.get(firstVariantKey);
  const fatherHasGenotype = firstVariantGenotypes?.has(fatherId);
  const motherHasGenotype = firstVariantGenotypes?.has(motherId);

  if (!fatherHasGenotype || !motherHasGenotype) {
    debugDetailed(`  CompHet: Missing parent genotype data.`);
    result.pattern = 'compound_heterozygous_possible_missing_parent_genotypes';
    if (debugDetailed.enabled) {
      debugDetailed(`--- Exiting: ${geneSymbol}, Result: ${JSON.stringify(result)} ---`);
    }
    return result;
  }

  // --- Determine Parent of Origin for Each Het Variant ---
  debugDetailed(
    `  CompHet: Parents found - Father=${fatherId}, Mother=${motherId}. Checking inheritance...`
  );
  /** @type {Set<string>} */
  const paternalSet = new Set();
  /** @type {Set<string>} */
  const maternalSet = new Set();
  /** @type {Set<string>} */
  const ambiguousSet = new Set();

  for (const variantKey of hetVariantKeys) {
    const variantGenotypes = genotypesMap.get(variantKey); // Should exist
    if (!variantGenotypes) continue;

    const fatherGt = variantGenotypes.get(fatherId);
    const motherGt = variantGenotypes.get(motherId);
    debugDetailed(
      `    CompHet Check: Variant ${variantKey}: Father GT='${fatherGt}', Mother GT='${motherGt}'`
    );

    const fatherIsVariant = isVariant(fatherGt);
    const motherIsVariant = isVariant(motherGt);
    const fatherIsRef = isRef(fatherGt);
    const motherIsRef = isRef(motherGt);

    // Determine Parent of Origin (PoO)
    if (fatherIsVariant && motherIsRef) {
      debugDetailed(`      -> Variant ${variantKey} from father (pat variant, mat ref).`);
      paternalSet.add(variantKey);
    } else if (motherIsVariant && fatherIsRef) {
      debugDetailed(`      -> Variant ${variantKey} from mother (mat variant, pat ref).`);
      maternalSet.add(variantKey);
    } else {
      debugDetailed(`      -> ${variantKey} unclear.`);
      ambiguousSet.add(variantKey);
      if (debugDetailed.enabled) {
        const fatherIsMissing = isMissing(fatherGt);
        const motherIsMissing = isMissing(motherGt);
        if (fatherIsVariant && motherIsMissing) {
          debugDetailed(`      -> Variant ${variantKey} likely from father (mat GT missing).`);
        } else if (motherIsVariant && fatherIsMissing) {
          debugDetailed(`      -> Variant ${variantKey} likely from mother (pat GT missing).`);
        } else if (fatherIsVariant && motherIsVariant) {
          debugDetailed('         Both parents have variant.');
        } else if (fatherIsRef && motherIsRef) {
          debugDetailed('         No variants in parents.');
        } else if (fatherIsMissing && motherIsMissing) {
          debugDetailed('         Both parents missing GT.');
        } else if ((fatherIsRef && motherIsMissing) || (fatherIsMissing && motherIsRef)) {
          debugDetailed('         One ref, one missing.');
        }
      }
    }
  }

  result.paternalVariantKeys = [...paternalSet];
  result.maternalVariantKeys = [...maternalSet];
  result.ambiguousVariantKeys = [...ambiguousSet];

  // Exclude trans pairs co-carried by an unaffected family member (e.g., unaffected sibling).
  const nonParentUnaffected = unaffectedIds.filter((id) => id !== fatherId && id !== motherId);
  if (
    nonParentUnaffected.length > 0 &&
    result.paternalVariantKeys.length > 0 &&
    result.maternalVariantKeys.length > 0
  ) {
    const validPaternal = new Set();
    const validMaternal = new Set();
    for (const patKey of result.paternalVariantKeys) {
      const patGts = genotypesMap.get(patKey);
      for (const matKey of result.maternalVariantKeys) {
        const matGts = genotypesMap.get(matKey);
        const carriedByUnaffected = nonParentUnaffected.some(
          (id) => isVariant(patGts?.get(id)) && isVariant(matGts?.get(id))
        );
        if (!carriedByUnaffected) {
          validPaternal.add(patKey);
          validMaternal.add(matKey);
        }
      }
    }
    if (validPaternal.size === 0 && result.ambiguousVariantKeys.length === 0) {
      debugDetailed(
        `--- Exiting: ${geneSymbol}, all trans pairs are also carried by an unaffected member ---`
      );
      return null;
    }
    result.paternalVariantKeys = result.paternalVariantKeys.filter((k) => validPaternal.has(k));
    result.maternalVariantKeys = result.maternalVariantKeys.filter((k) => validMaternal.has(k));
    result.variantKeys = [
      ...new Set([
        ...result.paternalVariantKeys,
        ...result.maternalVariantKeys,
        ...result.ambiguousVariantKeys,
      ]),
    ];
  }

  debugDetailed(
    `  PoO: Pat=${result.paternalVariantKeys.length}, ` +
      `Mat=${result.maternalVariantKeys.length}, Amb=${result.ambiguousVariantKeys.length}`
  );

  // --- Determine Final CompHet Status ---
  // Confirmed CompHet requires at least one variant from each parent.
  if (result.paternalVariantKeys.length > 0 && result.maternalVariantKeys.length > 0) {
    debugDetailed(`  CompHet: Confirmed compound heterozygous in ${geneSymbol}.`);
    result.isCompHet = true;
    result.pattern = 'compound_heterozygous';
  } else if (result.ambiguousVariantKeys.length === 0) {
    debugDetailed(`--- Exiting: ${geneSymbol}, all variants are in cis on one parental allele ---`);
    return null;
  }

  if (debugDetailed.enabled) {
    debugDetailed(`--- Exiting: ${geneSymbol}, Result: ${JSON.stringify(result)} ---`);
  }
  return result;
}

/**
 * Lists the variants that can be in trans with this one: those from the other parent, or, if
 * there are none, those of unknown origin. Two variants from the same parent are in cis.
 * @param {import('../dataTypes').CompoundHetResult} result - Gene result.
 * @param {string} variantKey - One of result.variantKeys.
 * @param {{paternalSet?: Set<string>, maternalSet?: Set<string>}} [sets] - Optional O(1) lookup sets.
 * @returns {string[]} Partner variant keys; all confirmed or all possible.
 */
function getPartnerKeys(result, variantKey, sets) {
  const { paternalVariantKeys, maternalVariantKeys, ambiguousVariantKeys } = result;
  const isPaternal = sets
    ? Boolean(sets.paternalSet?.has(variantKey))
    : paternalVariantKeys.includes(variantKey);
  const isMaternal = sets
    ? Boolean(sets.maternalSet?.has(variantKey))
    : maternalVariantKeys.includes(variantKey);
  if (!isPaternal && !isMaternal) {
    return result.variantKeys.filter((key) => key !== variantKey);
  }
  const otherParent = isPaternal ? maternalVariantKeys : paternalVariantKeys;
  return otherParent.length > 0 ? otherParent : ambiguousVariantKeys;
}

module.exports = {
  getPartnerKeys,
  analyzeCompoundHeterozygous,
};
