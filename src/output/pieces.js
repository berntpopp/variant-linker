'use strict';

/**
 * @fileoverview Piece generators and format dispatchers for chunked JSON, TSV/CSV,
 * and VCF serialization without materializing monolithic output strings.
 * @module output/pieces
 */

const debug = require('debug')('variant-linker:processor');
const { vlCsqFormat } = require('./vcfFields');
const {
  countFlattenedRows,
  detectScoringFields,
  formatAnnotationsToTabular,
  formatAnnotationsToTabularPieces,
  getDefaultColumnConfig,
} = require('../dataExtractor');
const { hasUserFeatureOverlaps } = require('../featureAnnotator');
const { formatAnnotationsToVcf, formatAnnotationsToVcfPieces } = require('../vcfFormatter');

/** @typedef {import('../dataTypes').Annotation} Annotation */
/** @typedef {import('../analysisTypes').AnalysisResult} AnalysisResult */
/** @typedef {import('../analysisTypes').AnalysisParams & {includeClinicalColumns?: boolean, clinicalColumns?: boolean}} ExtendedAnalysisParams */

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
 * Format filtered results as TSV or CSV (string, streaming chunk, or piece generator).
 * @param {AnalysisResult} filteredResults
 * @param {string} format
 * @param {ExtendedAnalysisParams} params
 * @param {(annotations: Annotation[]) => boolean} hasCnvAnnotations
 * @returns {string | {header: string, data: string} | Iterable<string>}
 */
function formatTabularOutput(filteredResults, format, params, hasCnvAnnotations) {
  const delimiter = format.toUpperCase() === 'CSV' ? ',' : '\t';
  const annotationToUse = Array.isArray(filteredResults.annotationData)
    ? filteredResults.annotationData
    : [];

  const includeInheritanceCols = Boolean(filteredResults.meta?.inheritanceCalculated);
  const includeClinicalColumns = Boolean(params.includeClinicalColumns || params.clinicalColumns);
  const columnConfig =
    params.columnConfig ||
    getDefaultColumnConfig({
      includeInheritance: includeInheritanceCols,
      includeUserFeatures: hasUserFeatureOverlaps(annotationToUse),
      includeCnv: hasCnvAnnotations(annotationToUse),
      includeClinicalColumns,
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

  const inheritanceMsg = includeInheritanceCols ? ' with inheritance columns' : '';

  if (params.jsonPieces && !params.isStreaming) {
    const rowCount = countFlattenedRows(annotationToUse);
    filteredResults.meta.stepsPerformed.push(
      `Formatted output as ${format.toUpperCase()}${inheritanceMsg} using flatten-by-consequence strategy` +
        ` with ${rowCount} rows`
    );
    return formatAnnotationsToTabularPieces(annotationToUse, columnConfig, delimiter, params);
  }

  const tabular = formatAnnotationsToTabular(annotationToUse, columnConfig, delimiter, params);
  filteredResults.meta.stepsPerformed.push(
    `Formatted output as ${format.toUpperCase()}${inheritanceMsg} using flatten-by-consequence strategy` +
      ` with ${tabular.rowCount} rows`
  );

  if (params.isStreaming) {
    return { header: tabular.header, data: tabular.data };
  }
  return tabular.data ? `${tabular.header}\n${tabular.data}` : tabular.header;
}

/**
 * Format filtered results as VCF (string or batched piece generator).
 * @param {AnalysisResult} filteredResults
 * @param {unknown} filterParam
 * @param {ExtendedAnalysisParams} params
 * @returns {string | Iterable<string>}
 */
function formatVcfOutput(filteredResults, filterParam, params) {
  debug(
    `Processing VCF output format. Has vcfRecordMap: ${Boolean(filteredResults.vcfRecordMap)},
        Has vcfHeaderLines: ${Boolean(filteredResults.vcfHeaderLines)}`
  );
  let selectedRecords = filteredResults.vcfRecordMap;
  if (filterParam && selectedRecords) {
    const keys = new Set(
      filteredResults.annotationData.map(
        (annotation) => annotation.originalVariantKey || annotation.variantKey
      )
    );
    selectedRecords = new Map([...selectedRecords].filter(([key]) => keys.has(key)));
  }

  filteredResults.meta.stepsPerformed.push(
    `Formatted output as VCF with annotations added as VL_CSQ INFO field`
  );

  if (params.jsonPieces && !params.isStreaming) {
    return formatAnnotationsToVcfPieces(
      filteredResults.annotationData,
      selectedRecords,
      filteredResults.vcfHeaderLines,
      vlCsqFormat
    );
  }

  return formatAnnotationsToVcf(
    filteredResults.annotationData,
    selectedRecords,
    filteredResults.vcfHeaderLines,
    vlCsqFormat
  );
}

module.exports = {
  jsonPieces,
  formatTabularOutput,
  formatVcfOutput,
};
