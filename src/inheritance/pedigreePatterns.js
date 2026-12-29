'use strict';
const debug = require('debug')('variant-linker:inheritance:pedigree');
const debugDetailed = require('debug')('variant-linker:detailed');
const genotypeUtils = require('./genotypeUtils');
const pedigreeUtils = require('./pedigreeUtils');

/** @type {Record<string, string>} One copy in every affected individual, by chromosome type. */
const SINGLE_COPY_PATTERN = {
  autosomal: 'autosomal_dominant',
  X: 'x_linked_dominant',
  Y: 'y_linked',
  MT: 'mitochondrial',
};

/**
 * Lists the parents who can transmit an allele to this sample.
 * @param {string} sampleId
 * @param {string|undefined} gt - Genotype of the sample.
 * @param {import('../dataTypes').Pedigree} pedigreeData
 * @param {'autosomal'|'X'|'Y'|'MT'} chromosomeType
 * @returns {Array<string|undefined>} Parent sample IDs; '0' or undefined when not recorded.
 * @private
 */
function _transmittingParents(sampleId, gt, pedigreeData, chromosomeType) {
  const { motherId, fatherId } = pedigreeData.get(sampleId) || {};
  if (chromosomeType === 'MT') return [motherId];
  if (chromosomeType === 'Y') {
    return pedigreeUtils.isFemale(sampleId, pedigreeData) ? [] : [fatherId];
  }
  if (chromosomeType === 'X' && _isHemizygous(sampleId, gt, pedigreeData)) return [motherId];
  return [motherId, fatherId];
}

/**
 * On X, a male is hemizygous whether the caller wrote 1, 1/1 or 0/1. A haploid call identifies
 * a male when the pedigree does not record the sex.
 * @param {string} sampleId
 * @param {string|undefined} gt
 * @param {import('../dataTypes').Pedigree} pedigreeData
 * @returns {boolean}
 * @private
 */
function _isHemizygous(sampleId, gt, pedigreeData) {
  return (
    pedigreeUtils.isMale(sampleId, pedigreeData) ||
    (!pedigreeUtils.isFemale(sampleId, pedigreeData) &&
      genotypeUtils.parseGenotype(gt).alleles.length === 1)
  );
}

/**
 * Deduces inheritance patterns using complete pedigree information.
 * This version focuses on checking consistency with major patterns and
 * identifying potential de novo variants.
 * @param {Map<string, string>} genotypes - Map of sampleId to genotype string.
 * @param {import('../dataTypes').Pedigree} pedigreeData - Parsed pedigree data.
 * @param {'autosomal'|'X'|'Y'|'MT'} chromosomeType - How the variant position is transmitted.
 * @returns {Array<string>} Array of possible patterns.
 * @private
 */
function _deducePedBasedPatterns(genotypes, pedigreeData, chromosomeType) {
  debugDetailed(`--- Entering _deducePedBasedPatterns ---`);
  debugDetailed(
    `  Args:
      genotypes size=${genotypes?.size}
      pedigreeData size=${pedigreeData?.size}
      type=${chromosomeType}`
  );

  if (!pedigreeData || pedigreeData.size === 0 || !genotypes || genotypes.size === 0) {
    debugDetailed(`Exiting _deducePedBasedPatterns early: Missing PED data or genotypes.`);
    return ['unknown_missing_ped_or_genotypes'];
  }

  // --- Identify Affected and Unaffected Individuals with Genotypes ---
  const affectedIndividuals = new Map(); // sampleId -> { pedData, genotype }
  const unaffectedIndividuals = new Map(); // sampleId -> { pedData, genotype }
  let hasAffected = false;
  let allAreReference = true; // Flag to check if everyone is 0/0
  let nonMissingCount = 0; // Count individuals with actual genotype data

  for (const [sampleId, pedInfo] of pedigreeData.entries()) {
    if (genotypes.has(sampleId)) {
      const gt = genotypes.get(sampleId);
      // Only consider individuals with non-missing genotypes for pattern consistency checks
      if (!genotypeUtils.isMissing(gt)) {
        nonMissingCount++; // Increment count of samples with genotype data
        const data = { pedData: pedInfo, genotype: gt };
        // Check affected status (string '2' or number 2)
        if (pedInfo.affectedStatus === '2' || pedInfo.affectedStatus === 2) {
          affectedIndividuals.set(sampleId, data);
          hasAffected = true;
        } else if (pedInfo.affectedStatus === '1' || pedInfo.affectedStatus === 1) {
          unaffectedIndividuals.set(sampleId, data);
        }
        // Check if this individual is NOT reference homozygous
        if (!genotypeUtils.isRef(gt)) {
          allAreReference = false;
        }
      } else {
        debugDetailed(
          `  PED Mode: Sample ${sampleId} has missing genotype, excluded from consistency checks.`
        );
      }
    } else {
      debugDetailed(`  PED Mode: Sample ${sampleId} skipped (no genotype).`);
    }
  }

  debugDetailed(
    `  PED Mode: ${affectedIndividuals.size} affected, ${unaffectedIndividuals.size} unaffected`
  );

  // ** FIX: Add early return for 'reference' if applicable **
  // Only return 'reference' if we actually checked samples and they were all ref
  if (nonMissingCount > 0 && allAreReference) {
    debugDetailed(`  PED Mode: All non-missing samples are reference homozygous.`);
    debugDetailed(`--- Exiting _deducePedBasedPatterns. Result: ["reference"] ---`);
    return ['reference'];
  }

  if (!hasAffected) {
    debug(
      'No affected individuals found with non-missing genotypes, cannot deduce pattern using PED.'
    );
    debugDetailed(
      `--- Exiting _deducePedBasedPatterns. Result: ["unknown_no_affected_with_genotype"] ---`
    );
    return ['unknown_no_affected_with_genotype'];
  }

  // --- Check Patterns for Consistency ---
  const consistentPatterns = [];

  // Initialize flags/variables used across pattern checks
  let affectedWithoutVariant = false;
  for (const affectedData of affectedIndividuals.values()) {
    if (!genotypeUtils.isVariant(affectedData.genotype)) {
      affectedWithoutVariant = true;
      break;
    }
  }
  let unaffectedWithVariant = false;
  let xlrConsistent = false; // Assume not consistent unless X-linked checks run and pass

  let singleCopyPattern = SINGLE_COPY_PATTERN[chromosomeType];

  // 1. Check De Novo consistency (requires all genotyped affected individuals to carry the variant,
  //    all affected individuals to have ref transmitting parents, and no inheritance from a parent)
  if (!affectedWithoutVariant) {
    const allAffectedHaveRefParents = [...affectedIndividuals].every(
      ([affectedId, { genotype }]) => {
        const parents = _transmittingParents(affectedId, genotype, pedigreeData, chromosomeType);
        return (
          parents.length > 0 &&
          parents.every(
            (id) => id && pedigreeData.has(id) && genotypeUtils.isRef(genotypes.get(id))
          )
        );
      }
    );
    if (allAffectedHaveRefParents) {
      consistentPatterns.push('de_novo');
      debugDetailed("  PED Mode: 'de_novo' is consistent.");
    }
  }

  // 2. Check X-linked recessive consistency: hemizygous males, females with two copies
  if (chromosomeType === 'X') {
    let sexUncertain = false;
    xlrConsistent = true;
    for (const [affectedId, { genotype, pedData }] of affectedIndividuals.entries()) {
      const motherGT = genotypes.get(pedData.motherId);
      const fatherGT = genotypes.get(pedData.fatherId);
      if (!genotypeUtils.isVariant(genotype) || genotypeUtils.isRef(motherGT)) {
        xlrConsistent = false;
      } else if (!_isHemizygous(affectedId, genotype, pedigreeData)) {
        const isFemale = pedigreeUtils.isFemale(affectedId, pedigreeData);
        if (genotypeUtils.isHet(genotype) || (isFemale && genotypeUtils.isRef(fatherGT))) {
          xlrConsistent = false;
        } else if (!isFemale) {
          sexUncertain = true; // 1/1 is a hemizygous male or a homozygous female
        }
      }
    }
    for (const [unaffectedId, { genotype }] of unaffectedIndividuals.entries()) {
      if (
        genotypeUtils.isVariant(genotype) &&
        (_isHemizygous(unaffectedId, genotype, pedigreeData) || !genotypeUtils.isHet(genotype))
      ) {
        xlrConsistent = false;
        debugDetailed(`XLR Fail: Unaffected ${unaffectedId} has no reference allele.`);
      }
    }
    if (xlrConsistent) {
      if (sexUncertain) singleCopyPattern = 'x_linked_dominant_possible';
      consistentPatterns.push(sexUncertain ? 'x_linked_recessive_possible' : 'x_linked_recessive');
      debugDetailed("  PED Mode: 'x_linked_recessive' is consistent.");
    }
  }

  // 3. Check the pattern that needs one copy: autosomal or X-linked dominant, Y or mtDNA
  // A female has no Y chromosome, so her phenotype rules Y linkage out and her Y calls are noise.
  // On non-PAR X, father-to-son transmission (affected hemizygous son with ref mother and affected
  // variant father) rules out X-linked dominant inheritance.
  const onY = chromosomeType === 'Y';
  let singleCopyConsistent =
    !affectedWithoutVariant &&
    !(
      onY &&
      [...pedigreeData].some(
        ([id, { affectedStatus }]) =>
          Number(affectedStatus) === 2 && pedigreeUtils.isFemale(id, pedigreeData)
      )
    );
  if (singleCopyConsistent && chromosomeType === 'X') {
    for (const [affectedId, { genotype, pedData }] of affectedIndividuals.entries()) {
      if (
        _isHemizygous(affectedId, genotype, pedigreeData) &&
        genotypeUtils.isRef(genotypes.get(pedData.motherId)) &&
        pedData.fatherId &&
        affectedIndividuals.has(pedData.fatherId) &&
        genotypeUtils.isVariant(genotypes.get(pedData.fatherId))
      ) {
        singleCopyConsistent = false;
        debugDetailed(`  PED Check: Male-to-male X transmission for ${affectedId}. XLD fails.`);
        break;
      }
    }
  }
  if (singleCopyConsistent) {
    unaffectedWithVariant = [...unaffectedIndividuals].some(
      ([id, { genotype }]) =>
        genotypeUtils.isVariant(genotype) && !(onY && pedigreeUtils.isFemale(id, pedigreeData))
    );
    // Unaffected carrier mothers are expected in X-linked recessive families.
    if (xlrConsistent && unaffectedWithVariant) {
      unaffectedWithVariant = false;
    } else {
      consistentPatterns.push(singleCopyPattern);
      debugDetailed(`  PED Mode: '${singleCopyPattern}' is consistent.`);
      if (unaffectedWithVariant) consistentPatterns.push('incomplete_penetrance');
    }
  }

  if (chromosomeType === 'autosomal') {
    // 4. Check Autosomal Recessive consistency
    let arConsistent = true;
    for (const [affectedId, affectedData] of affectedIndividuals.entries()) {
      if (!genotypeUtils.isHomAlt(affectedData.genotype)) {
        arConsistent = false;
        debugDetailed(`  PED AR Check: Affected ${affectedId} is not HomAlt.`);
        break;
      }
    }
    if (arConsistent) {
      for (const [, affectedData] of affectedIndividuals.entries()) {
        const { motherId, fatherId } = affectedData.pedData;
        const motherGT =
          motherId && motherId !== '0' && genotypes.has(motherId)
            ? genotypes.get(motherId)
            : undefined;
        const fatherGT =
          fatherId && fatherId !== '0' && genotypes.has(fatherId)
            ? genotypes.get(fatherId)
            : undefined;

        if (motherGT !== undefined && !genotypeUtils.isMissing(motherGT)) {
          const motherIsAffected = affectedIndividuals.has(motherId);
          if (
            !genotypeUtils.isHet(motherGT) &&
            !(motherIsAffected && genotypeUtils.isHomAlt(motherGT))
          ) {
            arConsistent = false;
            debugDetailed(
              `  PED AR Check: Parent ${motherId} GT ${motherGT} incompatible. AR inconsistent.`
            );
            break;
          }
        }
        if (fatherGT !== undefined && !genotypeUtils.isMissing(fatherGT)) {
          const fatherIsAffected = affectedIndividuals.has(fatherId);
          if (
            !genotypeUtils.isHet(fatherGT) &&
            !(fatherIsAffected && genotypeUtils.isHomAlt(fatherGT))
          ) {
            arConsistent = false;
            debugDetailed(
              `  PED AR Check: Parent ${fatherId} GT ${fatherGT} incompatible. AR inconsistent.`
            );
            break;
          }
        }
        if (!arConsistent) break;
      }
    }
    if (arConsistent) {
      for (const [unaffectedId, { genotype }] of unaffectedIndividuals.entries()) {
        if (genotypeUtils.isHomAlt(genotype)) {
          arConsistent = false;
          debugDetailed(`  PED AR Check: Unaffected ${unaffectedId} is HomAlt. AR inconsistent.`);
          break;
        }
      }
    }
    if (arConsistent) {
      consistentPatterns.push('autosomal_recessive');
      debugDetailed("  PED Mode: 'autosomal_recessive' is consistent.");
    }
  }

  // Check for overall segregation issues AFTER all pattern checks
  if (affectedWithoutVariant) {
    consistentPatterns.push('incomplete_segregation');
    debugDetailed(
      `  Status check - Affected without variant: ${affectedWithoutVariant}, ` +
        `Unaffected with variant: ${unaffectedWithVariant}`
    );
  } else if (unaffectedWithVariant && !consistentPatterns.includes('incomplete_penetrance')) {
    // Add general incomplete penetrance if not added by the single-copy check
    consistentPatterns.push('incomplete_penetrance');
    debugDetailed("  PED Mode: Added 'incomplete_penetrance' (unaffected have variant).");
  }

  // Final fallback
  if (consistentPatterns.length === 0) {
    debugDetailed(`  PED Mode: No specific patterns identified as consistent after checks.`);
    let anyAffectedHasVariant = false;
    for (const [, affectedData] of affectedIndividuals.entries()) {
      if (genotypeUtils.isVariant(affectedData.genotype)) {
        anyAffectedHasVariant = true;
        break;
      }
    }
    if (!anyAffectedHasVariant) {
      consistentPatterns.push('non_causative_or_no_affected');
    } else {
      consistentPatterns.push('non_mendelian');
    }
  }

  // Remove duplicates and return
  const uniquePatterns = [...new Set(consistentPatterns)];

  if (debugDetailed.enabled) {
    debugDetailed(
      `--- Exiting _deducePedBasedPatterns. Result: ${JSON.stringify(uniquePatterns)} ---`
    );
  }
  return uniquePatterns;
}

module.exports = { deducePedBasedPatterns: _deducePedBasedPatterns };
