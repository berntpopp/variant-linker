// src/inheritance/inheritanceAnalyzer.js
'use strict';

/**
 * @fileoverview Orchestrates inheritance pattern analysis for variants.
 * Integrates pattern deduction, segregation checking, prioritization, and
 * compound heterozygous analysis.
 * Replaces the old inheritanceCalculator.js module.
 * @module inheritanceAnalyzer
 */

const debug = require('debug')('variant-linker:inheritance:analyzer');
const debugDetailed = require('debug')('variant-linker:detailed');

// Import specialized modules
const patternDeducer = require('./patternDeducer');
const segregationChecker = require('./segregationChecker');
const patternPrioritizer = require('./patternPrioritizer');
const compoundHetAnalyzer = require('./compoundHetAnalyzer');
const { getChromosomeType, isMale } = require('./pedigreeUtils');

/**
 * @param {import('../dataTypes').Annotation} annotation - Annotation with a CHR-POS-REF-ALT variantKey.
 * @returns {{chrom: string, pos: number|string|undefined, assembly: unknown}} Variant position.
 * @private
 */
function _variantInfo(annotation) {
  const [chrom, pos] = String(annotation.variantKey).split('-');
  return {
    chrom: chrom || annotation.seq_region_name || annotation.chr || 'unknown',
    pos: pos || annotation.start,
    assembly: annotation.assembly_name,
  };
}

/**
 * Determines the index/proband sample ID based on available information.
 * Priority:
 * 1. Explicit sampleMap with 'index' or 'proband'.
 * 2. First affected ('2') sample found in pedigreeData, preferring samples with genotypes.
 * 3. Fallback to the first sample ID found in the first variant's genotype map.
 *
 * @param {Map<string, Map<string, string>>} genotypesMap - Map of variant keys to genotype maps.
 * @param {import('../dataTypes').Pedigree|null} pedigreeData - Optional pedigree data.
 * @param {import('../dataTypes').SampleMap|null} sampleMap - Optional sample role mapping.
 * @returns {string | null} The determined index sample ID or null if none could be found.
 * @private
 */
function _determineIndexSampleId(genotypesMap, pedigreeData, sampleMap) {
  debugDetailed(`--- Determining Index Sample ID ---`);
  let indexSampleId = null;

  // 1. Check sampleMap
  if (sampleMap) {
    if (sampleMap.index) {
      indexSampleId = sampleMap.index;
      debugDetailed(`  Index ID found in sampleMap.index: ${indexSampleId}`);
    } else if (sampleMap.proband) {
      // Allow 'proband' as well
      indexSampleId = sampleMap.proband;
      debugDetailed(`  Index ID found in sampleMap.proband: ${indexSampleId}`);
    }
  }

  // 2. Check pedigree for affected status '2' if index not found yet
  if (!indexSampleId && pedigreeData && pedigreeData.size > 0) {
    debugDetailed(`  Checking pedigree for affected status '2'...`);
    const genotyped = genotypesMap.values().next().value;
    const affected = [...pedigreeData]
      .filter(([, member]) => Number(member.affectedStatus) === 2)
      .map(([sampleId]) => sampleId);
    indexSampleId = affected.find((sampleId) => genotyped?.has(sampleId)) || affected[0] || null;
    if (!indexSampleId) debugDetailed(`  No affected ('2') sample found in PED.`);
  } else if (!indexSampleId) {
    debugDetailed(`  Skipping PED check (no PED data).`);
  }

  // 3. Fallback to first sample in genotype data if still not found
  if (!indexSampleId && genotypesMap && genotypesMap.size > 0) {
    const firstVariantKey = genotypesMap.keys().next().value;
    const firstGenotypes = firstVariantKey ? genotypesMap.get(firstVariantKey) : undefined;
    if (firstGenotypes && firstGenotypes.size > 0) {
      indexSampleId = firstGenotypes.keys().next().value || null;
      debugDetailed(`  Using fallback index (first sample from first variant): ${indexSampleId}`);
    }
  }

  if (!indexSampleId) {
    debug('Could not determine index sample ID for inheritance analysis.');
  }
  debugDetailed(`--- Final Index Sample ID: ${indexSampleId} ---`);
  return indexSampleId;
}

/**
 * Restricts a pedigree to the family of the index sample, because one result per variant cannot
 * describe several families. Warns when this leaves out genotyped samples.
 *
 * @param {import('../dataTypes').Pedigree} pedigreeData - Parsed pedigree data.
 * @param {string|null} indexSampleId - Index sample ID.
 * @param {Map<string, Map<string, string>>} genotypesMap - Map of variant keys to genotype maps.
 * @returns {import('../dataTypes').Pedigree} Members of the index family.
 * @private
 */
function _selectIndexFamily(pedigreeData, indexSampleId, genotypesMap) {
  // An index that the pedigree does not list belongs to no family: use the pedigree's own index.
  const index = pedigreeData.has(indexSampleId || '')
    ? indexSampleId
    : _determineIndexSampleId(genotypesMap, pedigreeData, null);
  if (!index || !pedigreeData.has(index)) return pedigreeData;
  const familyId = pedigreeData.get(index)?.familyId;
  const family = new Map([...pedigreeData].filter(([, member]) => member.familyId === familyId));
  const genotyped = genotypesMap.values().next().value;
  const omitted = new Set(
    [...pedigreeData]
      .filter(([sampleId]) => !family.has(sampleId) && genotyped?.has(sampleId))
      .map(([, member]) => member.familyId)
  );
  if (omitted.size > 0) {
    console.warn(
      `Warning: inheritance was analyzed only for family "${familyId}" (index sample "${index}"). ` +
        `Not analyzed: ${omitted.size} other genotyped family(ies) in the pedigree. ` +
        'Run each family separately with its own PED file.'
    );
  }
  return family;
}

/**
 * Groups variant annotations by gene symbol.
 * Extracts the gene symbol from the first transcript consequence found,
 * with fallback to top-level gene_symbol if available.
 * Assigns a placeholder if no gene symbol can be determined.
 *
 * @param {import('../dataTypes').Annotation[]} annotations - Variant annotation objects with `variantKey`.
 * @returns {Map<string, import('../dataTypes').Annotation[]>} Map of gene symbols to their variant annotations.
 * @private
 */
function _groupAnnotationsByGene(annotations) {
  debugDetailed(`--- Grouping ${annotations?.length || 0} annotations by gene ---`);
  /** @type {Map<string,import('../dataTypes').Annotation[]>} */
  const geneVariantsMap = new Map();

  if (!annotations || !Array.isArray(annotations)) {
    debugDetailed('  No annotations provided for gene grouping.');
    return geneVariantsMap;
  }

  for (const annotation of annotations) {
    if (!annotation?.variantKey) {
      debugDetailed('  Skipping annotation - missing variantKey');
      continue;
    }

    const genes = new Set(
      (annotation.transcript_consequences || [])
        .map((cons) => cons.gene_symbol || cons.gene_id)
        .filter(Boolean)
    );
    if (annotation.gene_symbol) genes.add(annotation.gene_symbol);
    for (const geneSymbol of genes) {
      if (!geneSymbol) continue;
      if (!geneVariantsMap.has(geneSymbol)) geneVariantsMap.set(geneSymbol, []);
      const group = geneVariantsMap.get(geneSymbol) || [];
      if (!group.some((item) => item.variantKey === annotation.variantKey)) group.push(annotation);
    }
  }

  debugDetailed(`--- Finished grouping. Found ${geneVariantsMap.size} gene groups. ---`);
  return geneVariantsMap;
}

/**
 * Merges compound heterozygous results back into the main inheritance results map.
 * Updates the prioritized pattern and adds compHet details.
 *
 * @param {Map<string, import('../dataTypes').InheritanceResult>} inheritanceResults - Main results map (variantKey -> result).
 * @param {string} geneSymbol - The gene being processed.
 * @param {import('../dataTypes').CompoundHetResult} compHetResult - The result from analyzeCompoundHeterozygous.
 * @private
 */
function _mergeCompHetResults(inheritanceResults, geneSymbol, compHetResult) {
  if (!compHetResult || !(compHetResult.isCompHet || compHetResult.isPossible)) {
    return; // Nothing to merge
  }

  // ** Added more detailed logging **
  debugDetailed(
    `  Merging CompHet for ${geneSymbol}:
     Confirmed=${compHetResult.isCompHet}, Possible=${compHetResult.isPossible},
     Pattern=${compHetResult.pattern}`
  );

  for (const variantKey of compHetResult.variantKeys) {
    if (inheritanceResults.has(variantKey)) {
      const currentResult = inheritanceResults.get(variantKey);
      if (!currentResult) continue;
      const confirmedForVariant =
        compHetResult.isCompHet && !compHetResult.ambiguousVariantKeys.includes(variantKey);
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
      const strongPatterns = [
        'de_novo',
        'autosomal_recessive',
        'x_linked_recessive',
        'compound_heterozygous', // Confirmed CompHet itself is strong
      ];
      const weakPatterns = [
        'unknown', // Covers many unknown_* states
        'reference',
        'dominant',
        'homozygous',
        'potential_x_linked',
        'non_mendelian',
        'autosomal_dominant', // Can be overridden by confirmed CompHet
        'x_linked_dominant', // Same, for two X variants in a female
        // Add other potential initial patterns if needed
        'autosomal_dominant_possible',
        'autosomal_recessive_possible',
        'x_linked_recessive_possible',
        'x_linked_dominant_possible',
        'de_novo_candidate',
        // Explicitly add possible CompHet patterns as weak so confirmed can override
        'compound_heterozygous_possible',
        'compound_heterozygous_possible_missing_parents',
        'compound_heterozygous_possible_no_pedigree',
        'compound_heterozygous_possible_missing_parent_genotypes',
      ];

      const isCurrentWeak =
        weakPatterns.includes(currentResult.prioritizedPattern) ||
        currentResult.prioritizedPattern.startsWith('unknown_');
      const isCurrentStrong = strongPatterns.includes(currentResult.prioritizedPattern);

      debugDetailed(
        `    Variant ${variantKey}:
         isCurrentWeak=${isCurrentWeak}, isCurrentStrong=${isCurrentStrong}`
      );

      if (confirmedForVariant) {
        // Confirmed CompHet overrides weak patterns and autosomal_dominant, but not other strong patterns
        if (isCurrentWeak || currentResult.prioritizedPattern === 'autosomal_dominant') {
          debugDetailed(
            `    -> Overriding '${newPrioritizedPattern}' with confirmed 'compound_heterozygous'`
          );
          newPrioritizedPattern = 'compound_heterozygous';
        } else {
          debugDetailed(
            `    -> Keeping strong pattern '${newPrioritizedPattern}' despite confirmed CompHet`
          );
        }
      } else if (compHetResult.isPossible) {
        // isPossible = true, isCompHet = false
        // Possible CompHet overrides only weak or unknown patterns
        if (isCurrentWeak) {
          debugDetailed(
            `    -> Overriding weak pattern '${newPrioritizedPattern}' with possible CompHet ` +
              `'${compHetPattern}'`
          );
          // Use the specific 'possible' pattern from the compHetResult
          newPrioritizedPattern = compHetPattern;
        } else {
          debugDetailed(
            `    -> Keeping non-weak pattern '${newPrioritizedPattern}' despite possible CompHet`
          );
        }
      }

      // Add CompHet details
      const compHetDetails = {
        isCandidate: confirmedForVariant, // isCandidate true only if confirmed
        isPossible: compHetResult.isPossible,
        geneSymbol,
        // List partners involved in this specific CompHet finding
        partnerVariantKeys: compoundHetAnalyzer.getPartnerKeys(compHetResult, variantKey),
        // Include PoO info if available from compHetResult
        likelyPaternalKeys: compHetResult.paternalVariantKeys, // Keep original keys here
        likelyMaternalKeys: compHetResult.maternalVariantKeys,
        ambiguousKeys: compHetResult.ambiguousVariantKeys,
      };

      // Update the result object
      const enhancedResult = {
        ...currentResult,
        prioritizedPattern: newPrioritizedPattern, // Use the potentially updated pattern
        possiblePatterns: [...new Set([...(currentResult.possiblePatterns || []), compHetPattern])],
        // Add/overwrite segregation status for comphet patterns
        segregationStatus: {
          ...currentResult.segregationStatus,
          ...(confirmedForVariant && { compound_heterozygous: 'segregates' }), // Assume segregates if confirmed
          ...(compHetResult.isPossible && !confirmedForVariant && { [compHetPattern]: 'unknown' }), // Status for possible is unknown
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

/**
 * Analyzes inheritance patterns for a list of variant annotations.
 * This is the main entry point for the inheritance analysis workflow.
 *
 * @param {import('../dataTypes').Annotation[]} annotations - Variant objects with required properties.
 *                                      Each must have a 'variantKey' property in CHR-POS-REF-ALT format.
 * @param {Map<string, Map<string, string>>} genotypesMap - Variant genotype maps, keyed by CHR-POS-REF-ALT.
 * @param {import('../dataTypes').Pedigree|null} pedigreeData - Optional parsed pedigree data.
 * @param {import('../dataTypes').SampleMap|null} sampleMap - Optional role to sample ID mapping.
 * @returns {Map<string, import('../dataTypes').InheritanceResult>} Map of variantKeys (CHR-POS-REF-ALT) to inheritance results.
 */
function analyzeInheritanceForSample(annotations, genotypesMap, pedigreeData, sampleMap) {
  debugDetailed(`--- Entering analyzeInheritanceForSample ---`);
  debugDetailed(
    `  Input: ann=${annotations?.length}, gen=${genotypesMap?.size}, ped=${pedigreeData?.size}`
  );

  // Map: variantKey -> { prioritizedPattern, possiblePatterns, segregationStatus, compHetDetails }
  /** @type {Map<string,import('../dataTypes').InheritanceResult>} */
  const results = new Map();

  if (!Array.isArray(annotations) || !annotations.length) {
    debug('No valid annotations for analysis.');
    debugDetailed('--- Exiting: No annotations ---');
    return results;
  }
  if (!genotypesMap?.size) {
    debug('No genotype data provided for inheritance analysis.');
    // Populate results with error state for each annotation key if possible
    for (const ann of annotations) {
      // Use the variantKey if already present, otherwise try to generate it
      const key =
        ann.variantKey ||
        (() => {
          const chrom = ann.seq_region_name || ann.chr || '';
          const pos = ann.start || '';
          const alleleParts = ann.allele_string ? ann.allele_string.split('/') : [];
          const ref = alleleParts[0] || '';
          const alt = alleleParts[1] || '';
          // Use standardized hyphenated key format here as well
          return chrom && pos && ref && alt ? `${chrom}-${pos}-${ref}-${alt}` : null;
        })();

      if (key) {
        ann.variantKey = key; // Ensure variantKey is set
        results.set(key, {
          prioritizedPattern: 'unknown_missing_genotypes',
          possiblePatterns: ['unknown_missing_genotypes'],
          segregationStatus: {},
          error: 'Genotype map was empty or not provided.',
        });
      } else {
        debugDetailed(
          ` Cannot generate variantKey for annotation to report missing genotype error:
           ${JSON.stringify(ann, null, 2)}`
        );
      }
    }
    debugDetailed(`--- Exiting analyzeInheritanceForSample: No genotypes ---`);
    return results;
  }

  // Determine the index sample ID (crucial for CompHet analysis)
  const indexSampleId = _determineIndexSampleId(genotypesMap, pedigreeData, sampleMap);
  if (pedigreeData?.size) {
    pedigreeData = _selectIndexFamily(pedigreeData, indexSampleId, genotypesMap);
  }

  // --- Pass 1: Initial Pattern Deduction, Segregation, and Prioritization per Variant ---
  debugDetailed(`--- Pass 1: Initial Analysis (${annotations.length} variants) ---`);
  for (const annotation of annotations) {
    // Use the variantKey already assigned in variantLinkerCore
    const variantKey = annotation.variantKey;

    if (!variantKey) {
      debugDetailed(
        `  SKIPPING - Annotation is missing variantKey. OriginalInput: ${annotation.originalInput || annotation.input}`
      );
      continue; // Skip processing this annotation if key is missing
    }

    debugDetailed(
      `\nProcessing Annotation:
       Key=${variantKey}
       Input=${annotation.originalInput || annotation.input}`
    );

    // *** FIX: Use the correct variantKey (CHR-POS-REF-ALT) for genotype lookup ***
    const genotypes = genotypesMap.get(annotation.originalVariantKey || variantKey);

    if (!genotypes) {
      // This log message is now more accurate if genotypesMap is correct but key is wrong
      debugDetailed(`  SKIPPING - No genotypes found for key ${variantKey} in genotypesMap.`);
      results.set(variantKey, {
        prioritizedPattern: 'unknown_missing_genotypes',
        possiblePatterns: ['unknown_missing_genotypes'],
        segregationStatus: {},
        error: `Genotype data not found in map for this variant key ('${variantKey}')`,
      });
      continue;
    }

    try {
      // 1. Deduce Patterns
      debugDetailed(`  --> Calling patternDeducer.deduceInheritancePatterns for ${variantKey}...`);
      const possiblePatterns = patternDeducer.deduceInheritancePatterns(
        genotypes,
        pedigreeData,
        sampleMap,
        _variantInfo(annotation)
      );
      debugDetailed(`  <-- deduceInheritancePatterns result: ${JSON.stringify(possiblePatterns)}`);

      // 2. Check Segregation (if pedigree data available)
      let segregationResults = null;
      if (pedigreeData && pedigreeData.size > 0 && possiblePatterns.length > 0) {
        debugDetailed(`  --> Checking segregation for ${possiblePatterns.length} patterns...`);
        segregationResults = new Map();
        for (const pattern of possiblePatterns) {
          // ** Refined list of patterns to skip segregation check for **
          const patternsToSkipSegCheck = [
            'unknown',
            'reference',
            'dominant',
            'homozygous',
            'potential_x_linked',
            'non_mendelian',
            'autosomal_dominant_possible',
            'autosomal_recessive_possible',
            'x_linked_recessive_possible',
            'x_linked_dominant_possible',
            'compound_heterozygous_possible', // Also skip possible CompHet patterns
            'de_novo_candidate',
          ];

          // Check if pattern itself or starts with a skippable prefix (e.g., unknown_, error_)
          const shouldSkip =
            patternsToSkipSegCheck.includes(pattern) ||
            pattern.startsWith('error_') ||
            pattern.startsWith('unknown_') ||
            pattern.startsWith('compound_heterozygous_possible'); // Catch all possible CompHet variants

          if (shouldSkip) {
            debugDetailed(`    Skipping segregation check for non-definitive pattern: ${pattern}`);
            continue;
          }

          try {
            debugDetailed(
              `    ---> Calling segregationChecker.checkSegregation for pattern: ${pattern}...`
            );
            const status = segregationChecker.checkSegregation(pattern, genotypes, pedigreeData);
            segregationResults.set(pattern, status);
            debugDetailed(`    <--- checkSegregation result: ${status}`);
          } catch (segError) {
            if (!(segError instanceof Error)) throw segError;
            debugDetailed(`    !!! ERROR checking segregation for ${pattern}: ${segError.message}`);
            segregationResults.set(pattern, 'error_checking_segregation');
          }
        }
        debugDetailed(
          `  <-- Segregation checks complete. Results map size: ${segregationResults.size}`
        );
      } else {
        debugDetailed(`  Skipping segregation check (No PED data or no patterns).`);
      }

      // 3. Prioritize Pattern
      debugDetailed(`  --> Calling patternPrioritizer.prioritizePattern...`);
      const prioritizedPattern = patternPrioritizer.prioritizePattern(
        possiblePatterns,
        segregationResults
      );
      debugDetailed(`  <-- prioritizePattern result: ${prioritizedPattern}`);

      // Store initial result using the correct variantKey
      results.set(variantKey, {
        prioritizedPattern,
        possiblePatterns,
        segregationStatus: segregationResults ? Object.fromEntries(segregationResults) : {},
        // compHetDetails will be added in Pass 2 if applicable
      });
      debugDetailed(`  Stored initial inheritance result for key ${variantKey}.`);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      debug(`!!! ERROR analyzing inheritance for variant ${variantKey}: ${error.message} !!!`);
      debugDetailed(`Stack trace: ${error.stack}`);
      // Store error using the correct variantKey
      results.set(variantKey, {
        prioritizedPattern: 'error_analysis_failed',
        possiblePatterns: ['error_analysis_failed'],
        segregationStatus: {},
        error: `Analysis failed: ${error.message}`,
      });
    }
  } // End Pass 1 loop

  // --- Pass 2: Compound Heterozygous Analysis ---
  debugDetailed(`--- Starting Pass 2: Compound Heterozygous Analysis ---`);
  if (!indexSampleId) {
    debug(
      'Skipping Compound Heterozygous analysis because Index Sample ID could not be determined.'
    );
    debugDetailed(`--- Exiting analyzeInheritanceForSample (Skipped CompHet) ---`);
    return results; // Return results from Pass 1
  }

  // Two variants can only be in trans where the index has two homologous chromosomes.
  const indexIsMale = !!pedigreeData && isMale(indexSampleId, pedigreeData);
  // An explicit trio names the parents, which is all the phasing needs.
  const { mother, father } = sampleMap || {};
  const family =
    !pedigreeData?.size && mother && father
      ? new Map([
          [indexSampleId, { motherId: mother, fatherId: father }],
          [mother, {}],
          [father, {}],
        ])
      : pedigreeData;
  const geneVariantsMap = _groupAnnotationsByGene(
    annotations.filter((annotation) => {
      const type = getChromosomeType(_variantInfo(annotation));
      return type === 'autosomal' || (type === 'X' && !indexIsMale);
    })
  );

  if (geneVariantsMap.size === 0) {
    debugDetailed('No gene groups found for compound heterozygous analysis.');
  } else {
    debugDetailed(`Analyzing ${geneVariantsMap.size} gene groups for compound heterozygosity...`);
    for (const [geneSymbol, geneVariants] of geneVariantsMap.entries()) {
      // ** Skip placeholder gene groups **
      if (geneSymbol.startsWith('NO_GENE_')) {
        debugDetailed(`  Skipping placeholder gene group ${geneSymbol} for CompHet.`);
        continue;
      }

      if (geneVariants.length < 2) {
        debugDetailed(`  Skipping gene ${geneSymbol} - only ${geneVariants.length} variant(s).`);
        continue;
      }

      // Only attempt CompHet analysis if pedigree data is available (needed for confirmation)
      // The analyzer handles missing PED internally now, but log remains useful.
      if (!family?.size) {
        debugDetailed(
          `  Proceeding with CompHet analysis for ${geneSymbol}
           without PED data (will yield 'possible_no_pedigree').`
        );
      }

      debugDetailed(`  Analyzing gene ${geneSymbol} (${geneVariants.length} variants)...`);
      try {
        // Ensure compoundHetAnalyzer also receives the correct genotypesMap keyed by CHR-POS-REF-ALT
        const compHetResult = compoundHetAnalyzer.analyzeCompoundHeterozygous(
          geneVariants,
          genotypesMap, // Pass the map keyed by CHR-POS-REF-ALT
          family, // PED data or explicit trio, analyzer handles null/missing case
          indexSampleId // Crucial parameter
        );

        if (compHetResult) {
          debugDetailed(`  --> Merging CompHet results for ${geneSymbol}...`);
          // Ensure _mergeCompHetResults uses the correct hyphenated keys
          _mergeCompHetResults(results, geneSymbol, compHetResult);
          debugDetailed(`  <-- Finished merging CompHet results for ${geneSymbol}.`);
        } else {
          debugDetailed(`  No applicable CompHet pattern found for ${geneSymbol}.`);
        }
      } catch (compHetError) {
        if (!(compHetError instanceof Error)) throw compHetError;
        debug(`!!! CompHet error for ${geneSymbol}: ${compHetError.message} !!!`);
        debugDetailed(`Stack trace: ${compHetError.stack}`);
        // Optionally mark involved variants with an error status
        for (const variant of geneVariants) {
          // Use the correct key to update the results map
          if (variant.variantKey && results.has(variant.variantKey)) {
            const currentResult = results.get(variant.variantKey);
            if (!currentResult) continue;
            results.set(variant.variantKey, {
              ...currentResult,
              compHetDetails: { error: `CompHet analysis failed: ${compHetError.message}` },
            });
          }
        }
      }
    }
  } // End Pass 2

  debugDetailed(`--- Completed inheritance analysis. Final results map size: ${results.size} ---`);
  return results;
}

// --- Exports ---

module.exports = {
  // Core function
  analyzeInheritanceForSample,
  // Do not export internal helper functions
  // (_determineIndexSampleId, _groupAnnotationsByGene, _mergeCompHetResults)
};
