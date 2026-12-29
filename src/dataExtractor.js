/**
 * @fileoverview Helper module for extracting and formatting data from variant annotation objects.
 * This module provides functions for flattening nested annotation data into tabular format.
 * @module dataExtractor
 */

'use strict';

const debug = require('debug')('variant-linker:data-extractor');
const { getDefaultColumnConfig } = require('./output/columns');
const { formatVcfCsqString } = require('./output/csq');
const { formatToTabular, serializeCell } = require('./output/tabular');

// Standard VEP and internal metadata fields excluded from detected scoring columns.
const STANDARD_ANNOTATION_FIELDS = new Set([
  'input',
  'originalInput',
  'inputFormat',
  'variantKey',
  'originalVariantKey',
  'seq_region_name',
  'start',
  'end',
  'strand',
  'allele_string',
  'most_severe_consequence',
  'transcript_consequences',
  'colocated_variants',
  'regulatory_feature_consequences',
  'motif_feature_consequences',
  'intergenic_consequences',
  'id',
  'assembly_name',
  'ancestral',
  'minor_allele',
  'minor_allele_freq',
  'pubmed',
  'failed',
  'somatic',
  'frequencies',
  'existing_variation',
  'error',
  'warning',
  'deducedInheritancePattern',
  'recoderData',
  'allele',
  'vcfString',
  'vcfInfo',
  'liftedFrom',
  'cadd_phred',
  'gene_symbol',
  'phenotypes',
  'dosage_sensitivity',
  'userFeatureOverlaps',
  'user_feature_overlap',
]);

/**
 * Detects scoring fields present in annotation data.
 * Scoring fields are those that don't exist in the standard VEP output
 * and are typically added by the scoring module.
 *
 * @param {import('./dataTypes').Annotation[]} annotationData - Array of annotation objects
 * @returns {Array<string>} Array of scoring field names found
 */
function detectScoringFields(annotationData) {
  if (!Array.isArray(annotationData) || annotationData.length === 0) {
    return [];
  }

  const scoringFields = new Set();

  // Check first few annotations for scoring fields; failed annotations carry no scores
  const samples = annotationData.filter((annotation) => !annotation?.error).slice(0, 3);
  for (const annotation of samples) {
    if (annotation && typeof annotation === 'object') {
      Object.keys(annotation).forEach((key) => {
        if (!STANDARD_ANNOTATION_FIELDS.has(key) && !key.startsWith('_')) {
          scoringFields.add(key);
        }
      });
    }
  }

  return Array.from(scoringFields).sort();
}

/**
 * Extracts a field value from an object based on field configuration.
 * Supports dot notation paths and custom formatting.
 *
 * @param {unknown} dataObject - The object to extract data from
 * @param {Pick<import('./analysisTypes').Column,'path'|'defaultValue'|'formatter'>} fieldConfig - Configuration for the field to extract
 * @param {import('./dataTypes').Annotation} [parent] - Optional parent annotation for consequence-level fallbacks
 * @returns {unknown} The extracted and formatted value
 */
function extractField(dataObject, fieldConfig, parent) {
  if (!dataObject || typeof dataObject !== 'object' || !fieldConfig || !fieldConfig.path) {
    return fieldConfig?.defaultValue || '';
  }

  const source = /** @type {Record<string,unknown>} */ (dataObject);
  // Handle simple paths without dots
  if (!fieldConfig.path.includes('.')) {
    const value = source[fieldConfig.path];
    if (value === undefined || value === null) {
      return fieldConfig.formatter
        ? fieldConfig.formatter(fieldConfig.defaultValue, source, parent)
        : fieldConfig.defaultValue;
    }
    return fieldConfig.formatter ? fieldConfig.formatter(value, source, parent) : value;
  }

  // Handle nested paths with dot notation
  const parts = fieldConfig.path.split('.');
  /** @type {unknown} */
  let current = dataObject;
  let wildcardMode = false;
  /** @type {unknown[]} */
  let results = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];

    // Handle wildcards for array traversal
    if (part === '*') {
      wildcardMode = true;
      if (!Array.isArray(current)) {
        return fieldConfig.defaultValue;
      }

      const subpath = parts.slice(i + 1).join('.');
      if (!subpath) {
        results = current;
        break;
      }

      for (const item of current) {
        const subConfig = {
          path: subpath,
          defaultValue: fieldConfig.defaultValue,
        };
        results.push(extractField(item, subConfig, parent));
      }
      break;
    }

    if (current === undefined || current === null || typeof current !== 'object') {
      return fieldConfig.defaultValue;
    }

    current = /** @type {Record<string,unknown>} */ (current)[part];
  }

  if (wildcardMode) {
    if (results.length === 0) {
      return fieldConfig.defaultValue;
    }
    return fieldConfig.formatter ? fieldConfig.formatter(results, source, parent) : results;
  }

  if (current === undefined || current === null) {
    return fieldConfig.defaultValue;
  }

  return fieldConfig.formatter ? fieldConfig.formatter(current, source, parent) : current;
}

/**
 * Partition columns once into top-level and consequence-level arrays with their indices.
 * @param {import('./analysisTypes').Column[]} columnConfig
 */
function partitionColumns(columnConfig) {
  /** @type {{index: number, config: import('./analysisTypes').Column}[]} */
  const topColumns = [];
  /** @type {{index: number, config: import('./analysisTypes').Column}[]} */
  const consequenceColumns = [];
  for (let i = 0; i < columnConfig.length; i++) {
    const config = columnConfig[i];
    if (config.isConsequenceLevel) consequenceColumns.push({ index: i, config });
    else topColumns.push({ index: i, config });
  }
  return { topColumns, consequenceColumns };
}

/**
 * Resolve default consequence value, preserving CADD top-level fallback when no consequences exist.
 * @param {import('./analysisTypes').Column} config
 * @param {import('./dataTypes').Annotation} annotation
 * @returns {unknown}
 */
function fallbackConsequenceValue(config, annotation) {
  if (config.path === 'cadd_phred' && annotation.cadd_phred !== undefined) {
    return annotation.cadd_phred;
  }
  return config.defaultValue;
}

/**
 * Flattens annotation data into rows based on a "flatten by consequence" strategy.
 * Each row represents a single transcript consequence, with variant-level information repeated.
 *
 * @param {import('./dataTypes').Annotation[]} annotationData - Array of variant annotation objects
 * @param {import('./analysisTypes').Column[]} columnConfig - Configuration for columns to extract
 * @returns {Record<string,unknown>[]} Flattened array of row objects
 */
function flattenAnnotationData(annotationData, columnConfig = getDefaultColumnConfig()) {
  if (!Array.isArray(annotationData)) {
    debug('Warning: annotationData is not an array');
    return [];
  }

  const { topColumns, consequenceColumns } = partitionColumns(columnConfig);
  const flatRows = [];
  debug(`Flattening ${annotationData.length} annotation(s)`);

  for (let a = 0; a < annotationData.length; a++) {
    const annotation = annotationData[a];
    /** @type {Record<string,unknown>} */
    const topLevelData = {};

    for (let i = 0; i < topColumns.length; i++) {
      const config = topColumns[i].config;
      topLevelData[config.header] = extractField(annotation, config);
    }

    const consequences = annotation.transcript_consequences;
    if (Array.isArray(consequences) && consequences.length > 0) {
      for (let c = 0; c < consequences.length; c++) {
        const consequence = consequences[c];
        const rowData = { ...topLevelData };
        for (let i = 0; i < consequenceColumns.length; i++) {
          const config = consequenceColumns[i].config;
          rowData[config.header] = extractField(consequence, config, annotation);
        }
        flatRows.push(rowData);
      }
    } else {
      const rowData = { ...topLevelData };
      for (let i = 0; i < consequenceColumns.length; i++) {
        const config = consequenceColumns[i].config;
        rowData[config.header] = fallbackConsequenceValue(config, annotation);
      }
      flatRows.push(rowData);
    }
  }

  debug(`Flattened to ${flatRows.length} row(s)`);
  return flatRows;
}

/**
 * Formats annotations directly to CSV/TSV lines without materializing intermediate row objects,
 * pre-serializing annotation-level cells once per variant.
 *
 * @param {import('./dataTypes').Annotation[]} annotationData
 * @param {import('./analysisTypes').Column[]} columnConfig
 * @param {string} delimiter
 * @param {import('./output/tabular').TabularOptions} [options]
 * @returns {{header: string, data: string, rowCount: number}}
 */
function formatAnnotationsToTabular(
  annotationData,
  columnConfig = getDefaultColumnConfig(),
  delimiter = ',',
  options = {}
) {
  const colCount = columnConfig.length;
  const headerCells = new Array(colCount);
  for (let i = 0; i < colCount; i++) {
    headerCells[i] = serializeCell(columnConfig[i].header, delimiter, options);
  }
  const header = headerCells.join(delimiter);

  if (!Array.isArray(annotationData) || annotationData.length === 0) {
    return { header, data: '', rowCount: 0 };
  }

  const { topColumns, consequenceColumns } = partitionColumns(columnConfig);
  const dataLines = [];
  const rowCells = new Array(colCount);

  for (let a = 0; a < annotationData.length; a++) {
    const annotation = annotationData[a];
    for (let i = 0; i < topColumns.length; i++) {
      const { index, config } = topColumns[i];
      rowCells[index] = serializeCell(extractField(annotation, config), delimiter, options);
    }

    const consequences = annotation.transcript_consequences;
    if (Array.isArray(consequences) && consequences.length > 0) {
      for (let c = 0; c < consequences.length; c++) {
        const consequence = consequences[c];
        for (let i = 0; i < consequenceColumns.length; i++) {
          const { index, config } = consequenceColumns[i];
          rowCells[index] = serializeCell(
            extractField(consequence, config, annotation),
            delimiter,
            options
          );
        }
        dataLines.push(rowCells.join(delimiter));
      }
    } else {
      for (let i = 0; i < consequenceColumns.length; i++) {
        const { index, config } = consequenceColumns[i];
        rowCells[index] = serializeCell(
          fallbackConsequenceValue(config, annotation),
          delimiter,
          options
        );
      }
      dataLines.push(rowCells.join(delimiter));
    }
  }

  return { header, data: dataLines.join('\n'), rowCount: dataLines.length };
}

module.exports = {
  extractField,
  flattenAnnotationData,
  formatAnnotationsToTabular,
  formatToTabular,
  formatVcfCsqString,
  getDefaultColumnConfig,
  detectScoringFields,
};
