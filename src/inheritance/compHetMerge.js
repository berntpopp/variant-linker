// src/inheritance/compHetMerge.js
'use strict';

/**
 * @fileoverview Gene grouping and compound heterozygous result merging helpers.
 * @module compHetMerge
 */

const debugDetailed = require('debug')('variant-linker:detailed');
const compoundHetAnalyzer = require('./compoundHetAnalyzer');
const { isVariant } = require('./genotypeUtils');

const WEAK_PATTERNS = new Set([
  'unknown',
  'reference',
  'dominant',
  'homozygous',
  'potential_x_linked',
  'non_mendelian',
  'autosomal_dominant',
  'x_linked_dominant',
  'autosomal_recessive_possible',
  'x_linked_recessive_possible',
  'x_linked_dominant_possible',
  'de_novo_candidate',
  'compound_heterozygous_possible',
  'compound_heterozygous_possible_missing_parents',
  'compound_heterozygous_possible_no_pedigree',
  'compound_heterozygous_possible_missing_parent_genotypes',
]);

/**
 * Groups variant annotations by gene symbol.
 * Extracts gene symbols from transcript consequences and top-level `gene_symbol`
 * (supporting both string and array forms produced by scoring models).
 *
 * @param {import('../dataTypes').Annotation[]} annotations - Variant annotation objects with `variantKey`.
 * @returns {Map<string, import('../dataTypes').Annotation[]>} Map of gene symbols to their variant annotations.
 */
function groupAnnotationsByGene(annotations) {
  debugDetailed(`--- Grouping ${annotations?.length || 0} annotations by gene ---`);
  /** @type {Map<string,import('../dataTypes').Annotation[]>} */
  const geneVariantsMap = new Map();
  /** @type {Map<string, Set<string>>} */
  const seenKeysByGene = new Map();

  if (!annotations || !Array.isArray(annotations)) {
    debugDetailed('  No annotations provided for gene grouping.');
    return geneVariantsMap;
  }

  for (const annotation of annotations) {
    if (!annotation?.variantKey) {
      debugDetailed('  Skipping annotation - missing variantKey');
      continue;
    }

    /** @type {Set<string>} */
    const genes = new Set();
    for (const cons of annotation.transcript_consequences || []) {
      const symbol = cons.gene_symbol || cons.gene_id;
      if (typeof symbol === 'string' && symbol) genes.add(symbol);
    }
    const topGene = /** @type {unknown} */ (annotation.gene_symbol);
    if (typeof topGene === 'string' && topGene) {
      genes.add(topGene);
    } else if (Array.isArray(topGene)) {
      for (const symbol of topGene) {
        if (typeof symbol === 'string' && symbol) genes.add(symbol);
      }
    }

    for (const geneSymbol of genes) {
      let seen = seenKeysByGene.get(geneSymbol);
      let group = geneVariantsMap.get(geneSymbol);
      if (!seen || !group) {
        seen = new Set();
        group = [];
        seenKeysByGene.set(geneSymbol, seen);
        geneVariantsMap.set(geneSymbol, group);
      }
      if (!seen.has(annotation.variantKey)) {
        seen.add(annotation.variantKey);
        group.push(annotation);
      }
    }
  }

  debugDetailed(`--- Finished grouping. Found ${geneVariantsMap.size} gene groups. ---`);
  return geneVariantsMap;
}

/**
 * Checks whether an unconfirmed compound-het candidate would overwrite a cleanly segregating
 * autosomal or X-linked dominant call supported by an affected parent with no unaffected carriers.
 *
 * @param {import('../dataTypes').InheritanceResult} currentResult
 * @param {string} variantKey
 * @param {{
 *   genotypesMap?: Map<string, Map<string, string>>,
 *   pedigreeData?: import('../dataTypes').Pedigree|null,
 *   indexSampleId?: string|null
 * }} [context]
 * @returns {boolean}
 * @private
 */
function _isProtectedDominant(currentResult, variantKey, context) {
  const pattern = currentResult.prioritizedPattern;
  if (pattern !== 'autosomal_dominant' && pattern !== 'x_linked_dominant') {
    return false;
  }
  if (currentResult.segregationStatus?.[pattern] !== 'segregates') {
    return false;
  }
  if (currentResult.possiblePatterns?.includes('incomplete_penetrance')) {
    return false;
  }
  const { genotypesMap, pedigreeData, indexSampleId } = context || {};
  if (!pedigreeData?.size || !indexSampleId || !genotypesMap) {
    return false;
  }
  const indexMember = pedigreeData.get(indexSampleId);
  const variantGenotypes = genotypesMap.get(variantKey);
  if (!indexMember || !variantGenotypes) {
    return false;
  }
  const hasAffectedCarrierParent = [indexMember.fatherId, indexMember.motherId].some((parentId) => {
    if (!parentId || parentId === '0') return false;
    const parent = pedigreeData.get(parentId);
    return (
      parent !== undefined &&
      Number(parent.affectedStatus) === 2 &&
      isVariant(variantGenotypes.get(parentId))
    );
  });
  if (!hasAffectedCarrierParent) {
    return false;
  }
  for (const [sampleId, member] of pedigreeData.entries()) {
    if (Number(member.affectedStatus) === 1 && isVariant(variantGenotypes.get(sampleId))) {
      return false;
    }
  }
  return true;
}

/**
 * Merges compound heterozygous results back into the main inheritance results map.
 * Updates the prioritized pattern and adds compHet details.
 *
 * @param {Map<string, import('../dataTypes').InheritanceResult>} inheritanceResults - Main results map (variantKey -> result).
 * @param {string} geneSymbol - The gene being processed.
 * @param {import('../dataTypes').CompoundHetResult} compHetResult - The result from analyzeCompoundHeterozygous.
 * @param {{
 *   genotypesMap?: Map<string, Map<string, string>>,
 *   pedigreeData?: import('../dataTypes').Pedigree|null,
 *   indexSampleId?: string|null
 * }} [context] - Optional pedigree and genotype context for protecting segregating AD/XLD calls.
 */
function mergeCompHetResults(inheritanceResults, geneSymbol, compHetResult, context) {
  if (!compHetResult || !(compHetResult.isCompHet || compHetResult.isPossible)) {
    return; // Nothing to merge
  }

  debugDetailed(
    `  Merging CompHet for ${geneSymbol}:
     Confirmed=${compHetResult.isCompHet}, Possible=${compHetResult.isPossible},
     Pattern=${compHetResult.pattern}`
  );

  const paternalSet = new Set(compHetResult.paternalVariantKeys);
  const maternalSet = new Set(compHetResult.maternalVariantKeys);
  const ambiguousSet = new Set(compHetResult.ambiguousVariantKeys);
  const partnerSets = { paternalSet, maternalSet };

  for (const variantKey of compHetResult.variantKeys) {
    if (inheritanceResults.has(variantKey)) {
      const currentResult = inheritanceResults.get(variantKey);
      if (!currentResult) continue;
      const failedSegregation =
        currentResult.prioritizedPattern === 'incomplete_segregation' ||
        Object.values(currentResult.segregationStatus || {}).includes('does_not_segregate');
      const confirmedForVariant =
        !failedSegregation && compHetResult.isCompHet && !ambiguousSet.has(variantKey);
      const compHetPattern = confirmedForVariant
        ? compHetResult.pattern
        : compHetResult.pattern.replace(
            /^compound_heterozygous$/,
            'compound_heterozygous_possible'
          );
      debugDetailed(
        `    Variant ${variantKey}: Current Pattern='${currentResult.prioritizedPattern}'`
      );

      // Determine if CompHet pattern should override the current pattern
      let newPrioritizedPattern = currentResult.prioritizedPattern;
      const isCurrentWeak =
        WEAK_PATTERNS.has(currentResult.prioritizedPattern) ||
        currentResult.prioritizedPattern.startsWith('unknown_');

      if (!failedSegregation && confirmedForVariant) {
        if (isCurrentWeak) {
          debugDetailed(
            `    -> Overriding '${newPrioritizedPattern}' with confirmed 'compound_heterozygous'`
          );
          newPrioritizedPattern = 'compound_heterozygous';
        } else {
          debugDetailed(
            `    -> Keeping strong pattern '${newPrioritizedPattern}' despite confirmed CompHet`
          );
        }
      } else if (!failedSegregation && compHetResult.isPossible) {
        if (isCurrentWeak && !_isProtectedDominant(currentResult, variantKey, context)) {
          debugDetailed(
            `    -> Overriding weak pattern '${newPrioritizedPattern}' with possible CompHet ` +
              `'${compHetPattern}'`
          );
          newPrioritizedPattern = compHetPattern;
        } else {
          debugDetailed(
            `    -> Keeping non-weak or segregating dominant pattern '${newPrioritizedPattern}' ` +
              `despite possible CompHet`
          );
        }
      }

      // Add CompHet details
      const compHetDetails = {
        isCandidate: confirmedForVariant,
        isPossible: !failedSegregation && compHetResult.isPossible,
        geneSymbol,
        partnerVariantKeys: compoundHetAnalyzer.getPartnerKeys(
          compHetResult,
          variantKey,
          partnerSets
        ),
        likelyPaternalKeys: compHetResult.paternalVariantKeys,
        likelyMaternalKeys: compHetResult.maternalVariantKeys,
        ambiguousKeys: compHetResult.ambiguousVariantKeys,
      };

      const compHetSegregation = failedSegregation
        ? { [compHetPattern]: 'does_not_segregate' }
        : confirmedForVariant
          ? { compound_heterozygous: 'segregates' }
          : compHetResult.isPossible
            ? { [compHetPattern]: 'unknown' }
            : {};

      const enhancedResult = {
        ...currentResult,
        prioritizedPattern: newPrioritizedPattern,
        possiblePatterns: [...new Set([...(currentResult.possiblePatterns || []), compHetPattern])],
        segregationStatus: {
          ...currentResult.segregationStatus,
          ...compHetSegregation,
        },
        compHetDetails:
          currentResult.compHetDetails?.isCandidate && !confirmedForVariant
            ? currentResult.compHetDetails
            : compHetDetails,
        compHetByGene: { ...currentResult.compHetByGene, [geneSymbol]: compHetDetails },
      };

      inheritanceResults.set(variantKey, enhancedResult);
      debugDetailed(
        `    Updated inheritance result for variant ${variantKey} with CompHet info. ` +
          `Final Pattern: ${newPrioritizedPattern}`
      );
    } else {
      debugDetailed(
        `    Warning: Variant key ${variantKey} from CompHet analysis not found in main results.`
      );
    }
  }
}

module.exports = {
  WEAK_PATTERNS,
  groupAnnotationsByGene,
  mergeCompHetResults,
};
