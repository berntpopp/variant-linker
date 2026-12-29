// src/variantLinkerProcessor.js
'use strict';

/**
 * @fileoverview Processes variant linking by combining data from Variant Recoder
 * and VEP annotation calls, filters and formats the results, and outputs them.
 * Additionally, a JSON API–compatible filter function is provided for flexible filtering.
 * Filtering statistics (before/after) for annotations and transcript_consequences
 * are tracked in meta.stepsPerformed.
 * @module variantLinkerProcessor
 */

// Use fs only if in a Node environment with an actual writeFileSync implementation
// (webpack's fs:false stub resolves to an empty object in Web Workers).
/** @typedef {import('./dataTypes').Annotation} Annotation */
/** @typedef {Record<string,Record<string,unknown>>} Criteria */
/** @typedef {import('./analysisTypes').AnalysisResult} AnalysisResult */
/** @typedef {Criteria|((result:AnalysisResult)=>AnalysisResult)|null|undefined} Filter */
/** @type {typeof import('fs') | null} */
let fs = null;
try {
  const nodeFs = require('fs');
  if (typeof nodeFs?.writeFileSync === 'function') fs = nodeFs;
} catch {
  fs = null;
}
const debug = require('debug')('variant-linker:processor');
const { vlCsqFormat } = require('./output/vcfFields');
const {
  formatAnnotationsToTabular,
  getDefaultColumnConfig,
  detectScoringFields,
} = require('./dataExtractor');
const { hasUserFeatureOverlaps } = require('./featureAnnotator');
const { getValueByPath } = require('./utils/pathUtils');
const { formatAnnotationsToVcf } = require('./vcfFormatter');
const { mapOutputToSchemaOrg, validateSchemaOrgOutput } = require('./schemaMapper');

const STRUCTURAL_CONSEQUENCES = new Set(
  'feature_truncation feature_elongation transcript_ablation transcript_amplification regulatory_region_ablation regulatory_region_amplification TFBS_ablation TFBS_amplification'.split(
    ' '
  )
);
const STRUCTURAL_VARIANT_CLASSES = new Set(
  'CNV copy_number_variation copy_number_gain copy_number_loss duplication tandem_duplication inversion translocation structural_variant complex_structural_alteration'.split(
    ' '
  )
);
const SHORT_NUCLEOTIDE_ALLELE_RE = /^[ACGTN-]+(?:\/[ACGTN-]+)+$/i;

/** @param {Annotation} annotation @returns {boolean} */
function isOrdinaryShortVariant(annotation) {
  const allele = annotation.allele_string;
  if (
    typeof allele !== 'string' ||
    allele.length > 50 ||
    !SHORT_NUCLEOTIDE_ALLELE_RE.test(allele) ||
    annotation.svtype !== undefined ||
    (typeof annotation.most_severe_consequence === 'string' &&
      STRUCTURAL_CONSEQUENCES.has(annotation.most_severe_consequence)) ||
    (typeof annotation.variant_class === 'string' &&
      STRUCTURAL_VARIANT_CLASSES.has(annotation.variant_class))
  ) {
    return false;
  }
  if (annotation.start !== undefined && annotation.end !== undefined) {
    const span = Math.abs(Number(annotation.end) - Number(annotation.start));
    if (!Number.isFinite(span) || span >= 50) return false;
  }
  return true;
}

/**
 * Checks whether annotations contain CNV/SV data, fast-pathing ordinary short variants.
 * @param {Annotation[]} annotationData - Array of annotation objects
 * @returns {boolean} True if any annotation has CNV format or CNV-specific fields
 */
function hasCnvAnnotations(annotationData) {
  if (!Array.isArray(annotationData) || annotationData.length === 0) return false;
  for (let i = 0; i < annotationData.length; i++) {
    const annotation = annotationData[i];
    if (!annotation) continue;
    if (
      annotation.inputFormat === 'CNV' ||
      annotation.phenotypes !== undefined ||
      annotation.dosage_sensitivity !== undefined
    ) {
      return true;
    }
    const consequences = annotation.transcript_consequences;
    if (!Array.isArray(consequences) || consequences.length === 0) continue;
    const first = consequences[0];
    if (first && (first.bp_overlap !== undefined || first.percentage_overlap !== undefined)) {
      return true;
    }
    if (consequences.length === 1 || isOrdinaryShortVariant(annotation)) continue;
    for (let j = 1; j < consequences.length; j++) {
      const tc = consequences[j];
      if (tc && (tc.bp_overlap !== undefined || tc.percentage_overlap !== undefined)) return true;
    }
  }
  return false;
}

/**
 * Helper: Applies an operator to a value.
 *
 * @param {unknown} value - The value from the object.
 * @param {string} operator - The operator (eq, ne, gt, gte, lt, lte, in, nin).
 * @param {unknown} target - The target value for the comparison.
 * @returns {boolean} True if the condition is satisfied, false otherwise.
 * @throws {Error} If the operator is not supported.
 */
function applyOperator(value, operator, target) {
  switch (operator) {
    case 'eq':
      return value === target;
    case 'ne':
      return value !== target;
    case 'gt':
      if (typeof value !== 'number' || typeof target !== 'number') {
        console.warn(`Value is not numeric; cannot apply operator "gt".`);
        return false;
      }
      return value > target;
    case 'gte':
      if (typeof value !== 'number' || typeof target !== 'number') {
        console.warn(`Value is not numeric; cannot apply operator "gte".`);
        return false;
      }
      return value >= target;
    case 'lt':
      if (typeof value !== 'number' || typeof target !== 'number') {
        console.warn(`Value is not numeric; cannot apply operator "lt".`);
        return false;
      }
      return value < target;
    case 'lte':
      if (typeof value !== 'number' || typeof target !== 'number') {
        console.warn(`Value is not numeric; cannot apply operator "lte".`);
        return false;
      }
      return value <= target;
    case 'in':
      if (!Array.isArray(target)) {
        throw new Error(`Operator "in" expects an array.`);
      }
      return target.includes(value);
    case 'nin':
      if (!Array.isArray(target)) {
        throw new Error(`Operator "nin" expects an array.`);
      }
      return !target.includes(value);
    default:
      throw new Error(`Unsupported operator "${operator}"`);
  }
}

/**
 * Filters an array of objects based on JSON API filter criteria.
 *
 * The filter criteria should be an object where keys are field names (which can use dot‐notation
 * and wildcards) and values are objects specifying operators and target values.
 *
 * For example:
 *   {
 *     "transcript_consequences.*.impact": { eq: "MODERATE" }
 *   }
 *
 * @template {Record<string,unknown>} T
 * @param {T[]} data - The array of objects to filter.
 * @param {Criteria} criteria - The filtering criteria.
 * @returns {T[]} The filtered array.
 * @throws {Error} If an unsupported operator is used.
 */
function jsonApiFilter(data, criteria) {
  if (!Array.isArray(data)) {
    throw new Error('Data to be filtered must be an array.');
  }

  /**
   * Helper function to determine if an object matches all the specified filter criteria
   * @param {T} obj - The object to check against criteria
   * @returns {boolean} True if the object matches all criteria, false otherwise
   */
  function matchesCriteria(obj) {
    for (const field in criteria) {
      if (!Object.hasOwn(criteria, field)) continue;
      const conditions = criteria[field];
      // Use getValueByPath if the field contains a dot or wildcard.
      // Get field value with dot notation or wildcard support
      const fieldValue =
        field.includes('.') || field.includes('*') ? getValueByPath(obj, field) : obj[field];
      // Check if one element in array satisfies conditions
      // Check each operator in the conditions
      for (const operator in conditions) {
        if (!Object.hasOwn(conditions, operator)) continue;
        const target = conditions[operator];
        if (Array.isArray(fieldValue)) {
          const isNegation = operator === 'ne' || operator === 'nin';
          const matched = isNegation
            ? fieldValue.every((val) => applyOperator(val, operator, target))
            : fieldValue.some((val) => applyOperator(val, operator, target));
          if (!matched) {
            return false;
          }
        } else {
          if (!applyOperator(fieldValue, operator, target)) {
            return false;
          }
        }
      }
    }
    return true;
  }
  return data.filter(matchesCriteria);
}

/**
 * Processes the variant linking by obtaining data from the Variant Recoder and VEP HGVS annotation.
 *
 * This function calls the provided variantRecoder and vepHgvsAnnotation functions to obtain
 * variant recoding data and VEP annotation data respectively. It then extracts a selected HGVS
 * notation (assumed to be found in variantData[0].T.hgvsc[0]) and uses it for the VEP call.
 *
 * @param {string} variant - The genetic variant to be analyzed.
 * @param {(variant:string, options:Record<string,string>)=>Promise<Record<string,{hgvsc?:string[]}>[]>} variantRecoder - A function that recodes the variant.
 * @param {(hgvs:string, transcript:string, options:Record<string,string>)=>Promise<Annotation[]>} vepHgvsAnnotation - A function that retrieves VEP annotations for a given HGVS.
 * @param {Record<string,string>} recoderOptions - Optional parameters for the Variant Recoder API.
 * @param {Record<string,string>} vepOptions - Optional parameters for the VEP API.
 * @returns {Promise<{variantData: Object, annotationData: Object}>} A promise that resolves
 * with an object containing variant recoder data and annotation data.
 * @throws {Error} If no data is returned from either API call.
 */
async function processVariantLinking(
  variant,
  variantRecoder,
  vepHgvsAnnotation,
  recoderOptions,
  vepOptions
) {
  try {
    debug('Starting variant linking process');
    const variantData = await variantRecoder(variant, recoderOptions);
    debug('Variant Recoder data received: %O', variantData);

    if (!variantData || variantData.length === 0) {
      throw new Error('No data returned from Variant Recoder');
    }

    // Extract HGVS notation and transcript ID.
    // This logic assumes the structure: variantData[0].T.hgvsc is an array.
    const selectedHgvs =
      variantData[0].T && Array.isArray(variantData[0].T.hgvsc)
        ? variantData[0].T.hgvsc[0]
        : undefined;

    if (!selectedHgvs) {
      throw new Error('No valid HGVS notation found in Variant Recoder response');
    }

    const selectedTranscript = selectedHgvs.split(':')[0];
    debug(`Selected HGVS: ${selectedHgvs}, Selected Transcript: ${selectedTranscript}`);

    const annotationData = await vepHgvsAnnotation(selectedHgvs, selectedTranscript, vepOptions);
    debug('VEP annotation data received: %O', annotationData);

    if (!annotationData || annotationData.length === 0) {
      throw new Error('No annotation data returned from VEP');
    }

    debug('Variant linking process completed successfully');
    return { variantData, annotationData };
  } catch (error) {
    debug('Error in variant linking process: %s', error);
    throw error;
  }
}

/**
 * Filters annotation data to include only VEP-picked consequences.
 * For each annotation, finds the transcript consequence with pick === 1
 * and creates a new annotation with only that consequence.
 *
 * @param {Annotation[]} annotationData - Array of annotation objects.
 * @returns {Annotation[]} Array of annotations with only picked consequences.
 * @private
 */
function _pickConsequences(annotationData) {
  debug('Applying --pick-output filtering to annotations');

  if (!Array.isArray(annotationData)) {
    debug('No annotation data provided for pick filtering');
    return [];
  }

  return annotationData.map((annotation) => {
    const newAnnotation = { ...annotation };

    // Find the picked consequence
    const pickedConsequence = annotation.transcript_consequences?.find((tc) => tc.pick === 1);

    if (pickedConsequence) {
      // Set consequences array to contain only the picked one
      newAnnotation.transcript_consequences = [pickedConsequence];
      debug(`Found picked consequence for variant ${annotation.variantKey || annotation.input}`);
    } else {
      // Set consequences array to be empty if no pick found
      newAnnotation.transcript_consequences = [];
      debug(`No picked consequence found for variant ${annotation.variantKey || annotation.input}`);
    }

    return newAnnotation;
  });
}

/**
 * Yield compact or pretty JSON one annotation at a time, because V8 limits
 * a single string to about 512 MB.
 * @param {AnalysisResult} results
 * @param {boolean} [compact]
 * @returns {Generator<string>}
 */
function* jsonPieces(results, compact = false) {
  if (compact) {
    const record = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (results));
    let prefix = '{';
    let hasProperty = false;
    for (const key of Object.keys(record)) {
      if (key === 'annotationData' && Array.isArray(results.annotationData)) {
        yield `${prefix}${hasProperty ? ',' : ''}"annotationData":[`;
        for (let i = 0; i < results.annotationData.length; i++) {
          const serialized = JSON.stringify(results.annotationData[i]);
          yield (i ? ',' : '') + (serialized === undefined ? 'null' : serialized);
        }
        prefix = ']';
        hasProperty = true;
        continue;
      }
      const serialized = JSON.stringify(record[key]);
      if (serialized === undefined) continue;
      prefix += `${hasProperty ? ',' : ''}${JSON.stringify(key)}:${serialized}`;
      hasProperty = true;
    }
    yield prefix + '}';
    return;
  }
  // Strings escape newlines, so this text can only match the top-level key.
  const key = '\n  "annotationData": [';
  const [head, tail] = JSON.stringify({ ...results, annotationData: [] }, null, 2).split(key);
  yield head + key;
  let separator = '\n    ';
  for (const annotation of results.annotationData) {
    yield separator + JSON.stringify(annotation, null, 2).replaceAll('\n', '\n    ');
    separator = ',\n    ';
  }
  yield (results.annotationData.length ? '\n  ' : '') + tail;
}

/**
 * Applies `--pick-output` and filter criteria (function or JSON API criteria object) to an
 * AnalysisResult without mutating the caller's object or annotations.
 *
 * @param {AnalysisResult} results
 * @param {Filter} filterParam
 * @param {import('./analysisTypes').AnalysisParams} [params]
 * @returns {AnalysisResult}
 */
function applyFilters(results, filterParam, params = {}) {
  const needsMutation = Boolean(filterParam || params.pickOutput === true);
  const needsDeepTcClone = typeof filterParam === 'function';
  /** @type {AnalysisResult} */
  let filteredResults = {
    ...results,
    meta: { ...results.meta, stepsPerformed: [...(results.meta?.stepsPerformed || [])] },
    annotationData: !needsMutation
      ? results.annotationData || []
      : (results.annotationData || []).map((annotation) => ({
          ...annotation,
          ...(needsDeepTcClone && annotation.transcript_consequences
            ? {
                transcript_consequences: annotation.transcript_consequences.map((tc) => ({
                  ...tc,
                })),
              }
            : {}),
        })),
  };

  // Apply --pick-output filtering FIRST, before any other filtering
  if (params.pickOutput === true) {
    const originalConsequences = filteredResults.annotationData.reduce(
      (sum, ann) => sum + (ann.transcript_consequences?.length || 0),
      0
    );

    filteredResults.annotationData = _pickConsequences(filteredResults.annotationData);

    const pickedConsequences = filteredResults.annotationData.reduce(
      (sum, ann) => sum + (ann.transcript_consequences?.length || 0),
      0
    );

    filteredResults.meta.stepsPerformed.push(
      `Picked consequence filtering applied: ${originalConsequences} total consequences ` +
        `reduced to ${pickedConsequences}.`
    );

    debug(
      `Pick filtering: ${originalConsequences} consequences -> ${pickedConsequences} consequences`
    );
  }

  if (filterParam) {
    if (typeof filterParam === 'function') {
      filteredResults = filterParam(filteredResults);
      // In this branch we only count the top-level annotationData.
      if (Array.isArray(results.annotationData)) {
        const originalCount = results.annotationData.length;
        const newCount = Array.isArray(filteredResults.annotationData)
          ? filteredResults.annotationData.length
          : 'N/A';
        filteredResults.meta.stepsPerformed.push(
          `Top-level filter applied: ${originalCount} annotations before,` +
            ` ${newCount} after filtering.`
        );
      }
    } else if (typeof filterParam === 'object' && !Array.isArray(filterParam)) {
      // Separate top-level criteria from transcript_consequences criteria.
      /** @type {Criteria} */
      const topLevelCriteria = {};
      /** @type {Criteria} */
      const transcriptCriteria = {};
      for (const key in filterParam) {
        if (Object.prototype.hasOwnProperty.call(filterParam, key)) {
          if (key.startsWith('transcript_consequences')) {
            const newKey = key.replace(/^transcript_consequences\.(?:\*\.)?/, '');
            transcriptCriteria[newKey] = filterParam[key];
          } else {
            topLevelCriteria[key] = filterParam[key];
          }
        }
      }
      const topLevelOriginalCount = results.annotationData.length;
      let topLevelFiltered = filteredResults.annotationData;
      if (Object.keys(topLevelCriteria).length > 0) {
        topLevelFiltered = jsonApiFilter(filteredResults.annotationData, topLevelCriteria);
        filteredResults.meta.stepsPerformed.push(
          `Top-level filter applied: ${topLevelOriginalCount} before,` +
            ` ${topLevelFiltered.length} after filtering.`
        );
      }
      let totalTCBefore = 0;
      let totalTCAfter = 0;
      topLevelFiltered.forEach((annotation) => {
        if (
          annotation.transcript_consequences &&
          Array.isArray(annotation.transcript_consequences) &&
          Object.keys(transcriptCriteria).length > 0
        ) {
          const originalTC = annotation.transcript_consequences.length;
          totalTCBefore += originalTC;
          annotation.transcript_consequences = jsonApiFilter(
            annotation.transcript_consequences,
            transcriptCriteria
          );
          const newTC = annotation.transcript_consequences.length;
          totalTCAfter += newTC;
        }
      });
      // Only add transcript filtering statistics if we applied transcript criteria
      if (Object.keys(transcriptCriteria).length > 0) {
        filteredResults.meta.stepsPerformed.push(
          `Transcript consequences filter applied: ${totalTCBefore} consequences` +
            ` before filtering, ${totalTCAfter} after filtering.`
        );
      }
      filteredResults.annotationData =
        Object.keys(transcriptCriteria).length > 0
          ? topLevelFiltered.filter((annotation) => annotation.transcript_consequences?.length)
          : topLevelFiltered;
    } else {
      throw new Error('Filter parameter must be a function or a filter criteria object.');
    }
    // Log filtered results with detailed information
    debug('Filtered results: %O', filteredResults);
  }

  return filteredResults;
}

/**
 * Filters and formats the results from the variant processing.
 *
 * An optional filter can be provided to transform the results before formatting.
 * The filter parameter can be either a function or a JSON API–compatible filter criteria object.
 * When a criteria object is provided, filtering is applied to:
 *   1. The top-level annotationData array.
 *   2. And, if criteria keys start with "transcript_consequences", the nested
 *      transcript_consequences arrays are filtered accordingly.
 * Additionally, statistics on the number of annotations (and transcript consequences)
 * before and after filtering are added to meta.stepsPerformed.
 *
 * @param {AnalysisResult} results - The results object from variant processing.
 * @param {Filter} filterParam - An optional filter function or filter criteria object.
 * @param {string} format - The desired output format (e.g., 'JSON').
 * @param {import('./analysisTypes').AnalysisParams} [params] - Additional parameters including pickOutput flag.
 * @returns {string|{header:string,data:string}|Iterable<string>} The serialized result, tabular
 *   stream chunk, or with params.jsonPieces the pieces of the JSON text.
 * @throws {Error} If an unsupported format is specified or if filtering fails.
 */
function filterAndFormatResults(results, filterParam, format, params = {}) {
  debug('Starting results filtering and formatting');
  let filteredResults = applyFilters(results, filterParam, params);

  let formattedResults;
  switch (format.toUpperCase()) {
    case 'JSON':
      formattedResults = params.jsonPieces
        ? jsonPieces(filteredResults, Boolean(params.compactJson))
        : params.isStreaming || params.compactJson
          ? JSON.stringify(filteredResults)
          : JSON.stringify(filteredResults, null, 2);
      break;
    case 'CSV':
    case 'TSV': {
      const delimiter = format.toUpperCase() === 'CSV' ? ',' : '\t';

      // Ensure we're working with clean filtered data before flattening
      const annotationToUse = Array.isArray(filteredResults.annotationData)
        ? filteredResults.annotationData
        : [];

      const includeInheritanceCols = Boolean(filteredResults.meta?.inheritanceCalculated);
      const columnConfig =
        params.columnConfig ||
        getDefaultColumnConfig({
          includeInheritance: includeInheritanceCols,
          includeUserFeatures: hasUserFeatureOverlaps(annotationToUse),
          includeCnv: hasCnvAnnotations(annotationToUse),
          scoringFields: detectScoringFields(annotationToUse),
          transcriptScoringFields: params.scoringConfig
            ? [
                ...new Set(
                  (params.scoringConfig.formulas?.transcriptLevel || []).flatMap((formula) =>
                    Object.keys(formula)
                  )
                ),
              ]
            : [],
        });

      const tabular = formatAnnotationsToTabular(annotationToUse, columnConfig, delimiter, params);

      if (params.isStreaming) {
        formattedResults = { header: tabular.header, data: tabular.data };
      } else {
        formattedResults = tabular.data ? `${tabular.header}\n${tabular.data}` : tabular.header;
      }

      // Update meta message
      const inheritanceMsg = includeInheritanceCols ? ' with inheritance columns' : '';
      filteredResults.meta.stepsPerformed.push(
        `Formatted output as ${format.toUpperCase()}${inheritanceMsg} using flatten-by-consequence strategy` +
          ` with ${tabular.rowCount} rows`
      );
      break;
    }
    case 'VCF': {
      debug(
        `Processing VCF output format. Has vcfRecordMap: ${Boolean(results.vcfRecordMap)},
        Has vcfHeaderLines: ${Boolean(results.vcfHeaderLines)}`
      );
      // Format results as VCF using the dedicated formatter module
      // Pass the annotation data, VCF record map, and header lines from filtered results
      let selectedRecords = filteredResults.vcfRecordMap;
      if (filterParam && selectedRecords) {
        const keys = new Set(
          filteredResults.annotationData.map(
            (annotation) => annotation.originalVariantKey || annotation.variantKey
          )
        );
        selectedRecords = new Map([...selectedRecords].filter(([key]) => keys.has(key)));
      }
      formattedResults = formatAnnotationsToVcf(
        filteredResults.annotationData,
        selectedRecords,
        filteredResults.vcfHeaderLines,
        vlCsqFormat
      );

      filteredResults.meta.stepsPerformed.push(
        `Formatted output as VCF with annotations added as VL_CSQ INFO field`
      );
      break;
    }
    case 'SCHEMA':
      filteredResults = mapOutputToSchemaOrg(filteredResults);
      validateSchemaOrgOutput(filteredResults);
      formattedResults = params.jsonPieces
        ? jsonPieces(filteredResults, Boolean(params.compactJson))
        : params.isStreaming || params.compactJson
          ? JSON.stringify(filteredResults)
          : JSON.stringify(filteredResults, null, 2);
      break;
    default:
      throw new Error(
        `Unsupported format: ${format}. Valid formats are JSON, CSV, TSV, VCF, and SCHEMA`
      );
  }
  return formattedResults;
}

/**
 * Outputs the results either to the console or writes them to a file.
 *
 * In a browser environment, file writing is not supported.
 *
 * @param {string} results - The results string to output.
 * @param {string} [filename] - An optional filename; if provided, results are saved to this file.
 */
function outputResults(results, filename) {
  debug('Starting results output');
  // Quick validation for VCF output
  if (filename && filename.toLowerCase().endsWith('.vcf') && !results.includes('#CHROM')) {
    console.warn('Warning: The generated VCF output appears to be invalid (missing #CHROM line)');
  }
  if (filename) {
    if (!fs) {
      console.warn('File output is not supported in a browser environment.');
    } else {
      fs.writeFileSync(filename, results);
      debug(`Results saved to file: ${filename}`);
    }
  } else {
    console.log(results);
  }
}

module.exports = {
  processVariantLinking,
  applyFilters,
  filterAndFormatResults,
  outputResults,
  jsonApiFilter, // Exported in case standalone use is desired.
  hasCnvAnnotations,
};
