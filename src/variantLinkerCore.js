// src/variantLinkerCore.js
/**
 * @fileoverview Core logic for variant analysis.
 * This module encapsulates the processing steps so that it can be used both in the CLI
 * and via the web bundle.
 * @module variantLinkerCore
 */
'use strict';

const {
  detectInputFormat,
  hasTranscriptVersion,
  stripTranscriptVersion,
  formatVcfKey,
  errorMessage,
} = require('./core/input');
const { processSingleVariant } = require('./core/singleVariant');
const { processBatchVariants } = require('./core/batchVariants');
const { performLiftover } = require('./core/liftover');
const variantRecoder = require('./variantRecoder');
const variantRecoderPost = require('./variantRecoderPost');
const vepRegionsAnnotation = require('./vepRegionsAnnotation');
const { applyScoring } = require('./scoring');
const { mapOutputToSchemaOrg, validateSchemaOrgOutput } = require('./schemaMapper');
const { filterAndFormatResults, jsonApiFilter } = require('./variantLinkerProcessor');
const { annotateOverlaps } = require('./featureAnnotator');

const { alignResponses } = require('./core/responseMatching');
const debug = require('debug')('variant-linker:core');
const debugDetailed = require('debug')('variant-linker:detailed');

/** Apply pick-output and JSON API criteria directly to an AnalysisResult without stringify/parse.
 * @param {import('./analysisTypes').AnalysisResult} results
 * @param {import('./variantLinkerProcessor').Filter} filterParam
 * @param {import('./analysisTypes').AnalysisParams} params
 * @returns {import('./analysisTypes').AnalysisResult}
 */
function applyInMemoryFilters(results, filterParam, params) {
  /** @type {import('./analysisTypes').AnalysisResult} */
  let filtered = {
    ...results,
    meta: { ...results.meta, stepsPerformed: [...(results.meta?.stepsPerformed || [])] },
    annotationData: (results.annotationData || []).map((annotation) => ({ ...annotation })),
  };
  if (params.pickOutput === true) {
    const before = filtered.annotationData.reduce(
      (sum, ann) => sum + (ann.transcript_consequences?.length || 0),
      0
    );
    filtered.annotationData = filtered.annotationData.map((annotation) => {
      const picked = annotation.transcript_consequences?.find((tc) => tc.pick === 1);
      return { ...annotation, transcript_consequences: picked ? [picked] : [] };
    });
    const after = filtered.annotationData.reduce(
      (sum, ann) => sum + (ann.transcript_consequences?.length || 0),
      0
    );
    filtered.meta.stepsPerformed.push(
      `Picked consequence filtering applied: ${before} total consequences reduced to ${after}.`
    );
  }
  if (!filterParam) return filtered;
  if (typeof filterParam === 'function') {
    filtered = filterParam(filtered);
    if (Array.isArray(results.annotationData)) {
      const after = Array.isArray(filtered.annotationData) ? filtered.annotationData.length : 'N/A';
      filtered.meta.stepsPerformed.push(
        `Top-level filter applied: ${results.annotationData.length} annotations before, ${after} after filtering.`
      );
    }
    return filtered;
  }
  if (typeof filterParam !== 'object' || Array.isArray(filterParam)) {
    throw new Error('Filter parameter must be a function or a filter criteria object.');
  }
  /** @type {Record<string, Record<string, unknown>>} */
  const topLevelCriteria = {};
  /** @type {Record<string, Record<string, unknown>>} */
  const transcriptCriteria = {};
  for (const [key, value] of Object.entries(filterParam)) {
    if (key.startsWith('transcript_consequences')) {
      transcriptCriteria[key.replace(/^transcript_consequences\.(?:\*\.)?/, '')] = value;
    } else {
      topLevelCriteria[key] = value;
    }
  }
  let topLevelFiltered = filtered.annotationData;
  if (Object.keys(topLevelCriteria).length > 0) {
    topLevelFiltered = jsonApiFilter(filtered.annotationData, topLevelCriteria);
    filtered.meta.stepsPerformed.push(
      `Top-level filter applied: ${results.annotationData.length} before, ${topLevelFiltered.length} after filtering.`
    );
  }
  if (Object.keys(transcriptCriteria).length > 0) {
    let totalBefore = 0;
    let totalAfter = 0;
    topLevelFiltered.forEach((annotation) => {
      if (Array.isArray(annotation.transcript_consequences)) {
        totalBefore += annotation.transcript_consequences.length;
        annotation.transcript_consequences = jsonApiFilter(
          annotation.transcript_consequences,
          transcriptCriteria
        );
        totalAfter += annotation.transcript_consequences.length;
      }
    });
    filtered.meta.stepsPerformed.push(
      `Transcript consequences filter applied: ${totalBefore} consequences before filtering, ${totalAfter} after filtering.`
    );
    filtered.annotationData = topLevelFiltered.filter(
      (annotation) => annotation.transcript_consequences?.length
    );
  } else {
    filtered.annotationData = topLevelFiltered;
  }
  return filtered;
}

/** @param {import('./analysisTypes').AnalysisParams} params
 * @returns {Promise<import('./analysisTypes').AnalysisResult|string>} */
async function analyzeVariant(params) {
  const explicitAssembly =
    params.assembly === 'hg19tohg38' ? 'hg38' : params.assembly || params.requestOptions?.assembly;
  params = {
    ...params,
    requestOptions: {
      ...params.requestOptions,
      ...(explicitAssembly ? { assembly: explicitAssembly } : {}),
    },
  };
  debug('Starting variant analysis process');

  if (debugDetailed.enabled) {
    debugDetailed(
      `Received variants (${params.variants?.length || 0}): ${JSON.stringify(params.variants)}`
    );
    debugDetailed(
      `analyzeVariant received params.vcfRecordMap size: ${params.vcfRecordMap ? params.vcfRecordMap.size : 'N/A'}`
    );
    debugDetailed(
      `analyzeVariant received params.pedigreeData keys: ${params.pedigreeData ? JSON.stringify(Array.from(params.pedigreeData.keys())) : 'N/A'}`
    );
    debugDetailed(
      `analyzeVariant received params.calculateInheritance: ${params.calculateInheritance}`
    );
  }

  const processStartTime = new Date();
  const stepsPerformed = [];

  /** @type {string[]} */
  let variants = [];
  if (Array.isArray(params.variants)) {
    variants = params.variants;
  } else if (params.variant) {
    variants = [params.variant];
  }

  if (variants.length === 0) {
    throw new Error(
      'No variants provided. Use --variant, --variants, --variants-file, or --vcf-input.'
    );
  }

  const batchProcessing = variants.length > 1 || Boolean(params.vcfInput);

  if (params.assembly === 'hg19tohg38') {
    stepsPerformed.push('Starting liftover from hg19 to hg38');
    const { liftedVariants, liftoverMeta, originalToLiftedMap } = await performLiftover(
      variants,
      params.cache,
      params.requestOptions,
      params.proxyConfig
    );
    variants = liftedVariants;
    if (variants.length === 0)
      throw new Error('No variants could be lifted to the target assembly');
    params.liftoverMeta = liftoverMeta;
    params.originalToLiftedMap = originalToLiftedMap;
    debug(`Liftover completed: ${liftedVariants.length} variants successfully lifted to GRCh38`);
    stepsPerformed.push(`Successfully lifted ${liftedVariants.length} variants to GRCh38`);
  }

  /** @type {import('./analysisTypes').ProcessingResult} */
  let result;
  let inheritanceCalculated = false;

  if (params.vcfInput) {
    stepsPerformed.push(`Processing ${variants.length} variants from VCF file`);
    /** @type {{key: string, input: string, error?: string}[]} */
    const requests = variants.map((key) => {
      try {
        return { key, input: formatVcfKey(key) };
      } catch (error) {
        return { key, input: key, error: errorMessage(error) };
      }
    });
    const uniqueVepInput = [
      ...new Set(requests.filter(({ error }) => !error).map(({ input }) => input)),
    ];
    const vepAnnotations = uniqueVepInput.length
      ? await vepRegionsAnnotation(
          uniqueVepInput,
          params.vepOptions,
          params.cache,
          params.proxyConfig,
          params.requestOptions
        )
      : [];
    const annotationsByInput = new Map(
      alignResponses(vepAnnotations, uniqueVepInput).map((entry, index) => [
        uniqueVepInput[index],
        entry,
      ])
    );
    // Spread response first so validated VCF identities cannot be overwritten by upstream fields.
    result = {
      annotationData: requests.map(({ key, input, error }) => ({
        ...(error ? { error, transcript_consequences: [] } : annotationsByInput.get(input)),
        originalInput: key,
        inputFormat: 'VCF',
        input,
        variantKey: key,
      })),
    };
  } else if (batchProcessing) {
    stepsPerformed.push(`Processing ${variants.length} variants in batch mode`);
    result = await processBatchVariants(variants, params, {
      variantRecoderPost,
      vepRegionsAnnotation,
    });
  } else {
    stepsPerformed.push('Processing single variant');
    result = await processSingleVariant(variants[0], params, {
      variantRecoder,
      vepRegionsAnnotation,
    });
  }

  if (debugDetailed.enabled)
    debugDetailed(
      `analyzeVariant: Annotation data BEFORE scoring/inheritance ` +
        `(count=${result.annotationData?.length}): ${JSON.stringify(result.annotationData?.slice(0, 2))}...`
    );

  // Preserve original record/genotype identity and user hg19 input in a single pass.
  if (params.originalToLiftedMap) {
    const liftedMap = params.originalToLiftedMap;
    result.annotationData = result.annotationData.map((annotation) => {
      const liftedVariant = annotation.variantKey || annotation.input;
      const originalForLifted = liftedVariant ? liftedMap[liftedVariant] : undefined;
      return {
        ...annotation,
        originalVariantKey:
          (annotation.variantKey ? liftedMap[annotation.variantKey] : undefined) ||
          annotation.variantKey,
        ...(originalForLifted
          ? { originalInput: originalForLifted, liftedFrom: liftedVariant }
          : {}),
      };
    });
  }

  if (params.scoringConfig) {
    result.annotationData = applyScoring(result.annotationData, params.scoringConfig);
    stepsPerformed.push('Applied scoring to annotation data (using provided scoringConfig).');
  } else if (params.scoringConfigPath) {
    if (typeof require === 'function') {
      const { readScoringConfigFromFiles } = require('./scoring');
      const scoringConfig = readScoringConfigFromFiles(params.scoringConfigPath);
      result.annotationData = applyScoring(result.annotationData, scoringConfig);
      stepsPerformed.push('Applied scoring to annotation data (using scoringConfigPath).');
    } else {
      console.warn(
        'Scoring from file path is not supported in this environment (requires Node.js).'
      );
      stepsPerformed.push('Skipped scoring from file path (not supported in this environment).');
    }
  }

  if (params.calculateInheritance) {
    debug('Calculating inheritance patterns for variant annotations');
    inheritanceCalculated = true;
    const genotypesMap = new Map();

    if (params.vcfRecordMap && params.vcfRecordMap.size > 0) {
      const liftedByOriginal = new Map(
        Object.entries(params.originalToLiftedMap || {}).map(([lifted, original]) => [
          original,
          lifted,
        ])
      );
      for (const [key, recordData] of params.vcfRecordMap.entries()) {
        if (recordData.genotypes && recordData.genotypes.size > 0) {
          genotypesMap.set(key, recordData.genotypes);
          const lifted = liftedByOriginal.get(key);
          if (lifted) genotypesMap.set(lifted, recordData.genotypes);
        } else {
          debugDetailed(` -> No genotype data found in VCF record map entry for variant ${key}`);
        }
      }
    } else if (Array.isArray(result?.annotationData)) {
      for (const annotation of result.annotationData) {
        const key = annotation.variantKey;
        if (key && annotation.genotypes instanceof Map && annotation.genotypes.size > 0) {
          genotypesMap.set(key, annotation.genotypes);
        }
      }
    }

    if (genotypesMap.size > 0) {
      debug(`Found genotype data for ${genotypesMap.size} variants`);
      let inheritance;
      try {
        inheritance = require('./inheritance');
      } catch (requireError) {
        console.error('Failed to require inheritance module:', requireError);
        stepsPerformed.push('CRITICAL ERROR: Failed to load inheritance module.');
        inheritance = null;
        inheritanceCalculated = false;
      }

      if (inheritance && inheritance.analyzeInheritanceForSample) {
        try {
          const inheritanceResults = inheritance.analyzeInheritanceForSample(
            result.annotationData,
            genotypesMap,
            params.pedigreeData || null,
            params.sampleMap || null
          );
          let calculatedPatternsCount = 0;
          if (inheritanceResults instanceof Map) {
            for (const annotation of result.annotationData) {
              const keyToLookup = annotation.variantKey;
              if (keyToLookup && inheritanceResults.has(keyToLookup)) {
                annotation.deducedInheritancePattern = inheritanceResults.get(keyToLookup);
                calculatedPatternsCount++;
              } else {
                annotation.deducedInheritancePattern = {
                  prioritizedPattern: 'unknown_not_processed',
                  possiblePatterns: [],
                  segregationStatus: {},
                };
              }
            }
            if (calculatedPatternsCount > 0) {
              stepsPerformed.push(
                `Analyzed inheritance for ${calculatedPatternsCount} variants (including compound heterozygous).`
              );
            } else if (result.annotationData.length > 0) {
              stepsPerformed.push(
                'Inheritance patterns calculated, but no results matched annotations.'
              );
            }
          } else {
            stepsPerformed.push(
              'Error: Inheritance analysis function returned unexpected data type.'
            );
            inheritanceCalculated = false;
            for (const annotation of result.annotationData) {
              annotation.deducedInheritancePattern = {
                prioritizedPattern: 'error_unexpected_result_type',
                possiblePatterns: [],
                segregationStatus: {},
              };
            }
          }
        } catch (analysisError) {
          console.error('Error during inheritance analysis:', analysisError);
          stepsPerformed.push('Error during inheritance pattern analysis.');
          inheritanceCalculated = false;
          for (const annotation of result.annotationData) {
            annotation.deducedInheritancePattern = {
              prioritizedPattern: 'error_analysis_failed',
              possiblePatterns: [],
              segregationStatus: {},
            };
          }
        }
      } else if (inheritance) {
        stepsPerformed.push('CRITICAL ERROR: Inheritance analysis function missing.');
        inheritanceCalculated = false;
      }
    } else {
      stepsPerformed.push('No inheritance patterns could be calculated (missing genotype data).');
      inheritanceCalculated = false;
    }
  }

  if (params.features) {
    debug('Annotating overlaps with user-provided features');
    stepsPerformed.push('Annotating overlaps with user-provided features.');
    result.annotationData = annotateOverlaps(result.annotationData, params.features);
    debug('Feature overlap annotation completed');
  }

  const processEndTime = new Date();
  /** @type {import('./analysisTypes').Metadata} */
  const metaInfo = {
    inputFormat: result.inputFormat || (params.vcfInput ? 'VCF' : 'mixed'),
    // Empty inputs fail before recoding but carry the default HGVS format.
    recoderCalled: result.annotationData.some(
      (annotation) => annotation.inputFormat === 'HGVS' && Boolean(annotation.originalInput)
    ),
    input: batchProcessing ? variants : variants[0],
    batchSize: variants.length,
    stepsPerformed,
    startTime: processStartTime.toISOString(),
    endTime: processEndTime.toISOString(),
    durationMs: processEndTime.getTime() - processStartTime.getTime(),
    batchProcessing,
    inheritanceCalculated,
  };

  const { transcriptVersionFallback, ...resultWithoutFallback } = result;
  /** @type {import('./analysisTypes').AnalysisResult} */
  let finalOutput = {
    ...resultWithoutFallback,
    meta: metaInfo,
  };
  finalOutput.annotationData = finalOutput.annotationData || [];

  if (params.liftoverMeta) {
    finalOutput.meta.liftoverMeta = params.liftoverMeta;
  }
  if (transcriptVersionFallback) {
    finalOutput.meta.transcriptVersionFallback = transcriptVersionFallback;
  }
  if (params.vcfRecordMap && params.vcfHeaderLines) {
    finalOutput.vcfRecordMap = params.vcfRecordMap;
    finalOutput.vcfHeaderLines = params.vcfHeaderLines;
  }
  if (params.pedigreeData) {
    /** @type {Record<string, import('./dataTypes').PedigreeMember>} */
    const pedigreeObject = {};
    params.pedigreeData.forEach((value, key) => {
      pedigreeObject[key] = value;
    });
    finalOutput.pedigreeData = pedigreeObject;
  }

  if (params.output && params.output.toUpperCase() === 'SCHEMA') {
    finalOutput = mapOutputToSchemaOrg(finalOutput);
    validateSchemaOrgOutput(finalOutput, '../schema/variant_annotation.schema.json');
    stepsPerformed.push('Schema.org output validated successfully.');
  }

  let filterParam;
  if (params.filter) {
    try {
      filterParam = JSON.parse(params.filter);
    } catch (err) {
      throw new Error(`Invalid filter JSON string: ${String(err)}`, { cause: err });
    }
    stepsPerformed.push('Applied filtering to results.');
  }

  const outputFormat = params.output ? params.output.toUpperCase() : 'JSON';
  if (['CSV', 'TSV', 'VCF'].includes(outputFormat) && !params.isStreaming) {
    const formatted = filterAndFormatResults(finalOutput, filterParam, outputFormat, params);
    if (typeof formatted !== 'string') throw new Error('Expected complete formatted output');
    return formatted;
  } else if (['JSON', 'SCHEMA'].includes(outputFormat) && (filterParam || params.pickOutput)) {
    finalOutput = applyInMemoryFilters(finalOutput, filterParam, params);
  }

  return finalOutput;
}

module.exports = {
  analyzeVariant,
  detectInputFormat,
  hasTranscriptVersion,
  stripTranscriptVersion,
};
