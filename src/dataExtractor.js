/**
 * @fileoverview Helper module for extracting and formatting data from variant annotation objects.
 * This module provides functions for flattening nested annotation data into tabular format.
 * @module dataExtractor
 */

'use strict';

const debug = require('debug')('variant-linker:data-extractor');
const { getDefaultColumnConfig } = require('./output/columns');
const { formatVcfCsqString } = require('./output/csq');
const {
  createAnnotationTabularFormatters,
  formatToTabular,
  serializeCellWithMode,
} = require('./output/tabular');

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
  'transcriptVersionFallback',
]);

// Hot consequence-level single-segment keys mapped to static switch IDs so V8
// uses monomorphic property loads instead of megamorphic keyed lookups.
const KNOWN_CSQ_FIELD_IDS = new Map([
  ['impact', 1],
  ['gene_symbol', 2],
  ['gene_id', 3],
  ['feature_type', 4],
  ['transcript_id', 5],
  ['consequence_terms', 6],
  ['mane_select', 7],
  ['hgvsc', 8],
  ['hgvsp', 9],
  ['protein_start', 10],
  ['amino_acids', 11],
  ['codons', 12],
  ['cadd_phred', 13],
  ['sift_prediction', 14],
  ['polyphen_prediction', 15],
  ['bp_overlap', 16],
  ['percentage_overlap', 17],
  ['exon', 18],
  ['variant_allele', 19],
]);

const KIND_EMPTY = 0;
const KIND_SIMPLE = 1;
const KIND_SIMPLE_FMT = 2;
const KIND_NESTED = 3;
const KIND_WILDCARD = 4;

/**
 * @typedef {import('./output/tabular').ColumnFormatter} ColumnFormatter
 * @typedef {import('./output/tabular').CompiledColumn} CompiledColumn
 */

/**
 * Reads a single-segment property using a static monomorphic property access
 * for hot VEP consequence fields, falling back to keyed access for custom fields.
 * @param {Record<string,unknown>} source
 * @param {number} fieldId
 * @param {string} key
 * @returns {unknown}
 */
function readSimpleField(source, fieldId, key) {
  switch (fieldId) {
    case 1:
      return source.impact;
    case 2:
      return source.gene_symbol;
    case 3:
      return source.gene_id;
    case 4:
      return source.feature_type;
    case 5:
      return source.transcript_id;
    case 6:
      return source.consequence_terms;
    case 7:
      return source.mane_select;
    case 8:
      return source.hgvsc;
    case 9:
      return source.hgvsp;
    case 10:
      return source.protein_start;
    case 11:
      return source.amino_acids;
    case 12:
      return source.codons;
    case 13:
      return source.cadd_phred;
    case 14:
      return source.sift_prediction;
    case 15:
      return source.polyphen_prediction;
    case 16:
      return source.bp_overlap;
    case 17:
      return source.percentage_overlap;
    case 18:
      return source.exon;
    case 19:
      return source.variant_allele;
    default:
      return source[key];
  }
}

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
 * Traverses a pre-split dot-notation path (supporting `*` array wildcards)
 * without re-splitting or joining subpaths per array element.
 *
 * @param {Record<string,unknown>} source
 * @param {readonly string[]} parts
 * @param {number} startIndex
 * @param {unknown} defaultValue
 * @param {ColumnFormatter | null} formatter
 * @param {import('./dataTypes').Annotation} [parent]
 * @returns {unknown}
 */
function extractNestedByParts(source, parts, startIndex, defaultValue, formatter, parent) {
  /** @type {unknown} */
  let current = source;
  for (let i = startIndex; i < parts.length; i++) {
    const part = parts[i];
    if (part === '*') {
      if (!Array.isArray(current)) return defaultValue;
      const nextIndex = i + 1;
      const hasSubpath =
        nextIndex < parts.length && !(nextIndex === parts.length - 1 && parts[nextIndex] === '');
      if (current.length === 0) return defaultValue;
      if (!hasSubpath) return formatter ? formatter(current, source, parent) : current;
      const results = new Array(current.length);
      const isSingleSubpart = nextIndex === parts.length - 1;
      const subKey = parts[nextIndex];
      for (let j = 0; j < current.length; j++) {
        const item = current[j];
        if (!item || typeof item !== 'object') {
          results[j] = defaultValue || '';
        } else if (isSingleSubpart) {
          const val = /** @type {Record<string,unknown>} */ (item)[subKey];
          results[j] = val === undefined || val === null ? defaultValue : val;
        } else {
          results[j] = extractNestedByParts(
            /** @type {Record<string,unknown>} */ (item),
            parts,
            nextIndex,
            defaultValue,
            null,
            parent
          );
        }
      }
      return formatter ? formatter(results, source, parent) : results;
    }

    if (current === undefined || current === null || typeof current !== 'object') {
      return defaultValue;
    }
    current = /** @type {Record<string,unknown>} */ (current)[part];
  }

  if (current === undefined || current === null) return defaultValue;
  return formatter ? formatter(current, source, parent) : current;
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
  const path = fieldConfig.path;
  const formatter = fieldConfig.formatter || null;

  if (!path.includes('.')) {
    const value = source[path];
    if (value === undefined || value === null) {
      return formatter
        ? formatter(fieldConfig.defaultValue, source, parent)
        : fieldConfig.defaultValue;
    }
    return formatter ? formatter(value, source, parent) : value;
  }

  return extractNestedByParts(
    source,
    path.split('.'),
    0,
    fieldConfig.defaultValue,
    formatter,
    parent
  );
}

/**
 * Compile a single column definition once so path splitting, wildcard detection,
 * field ID lookup, and default serialization are never repeated per row.
 *
 * @param {import('./analysisTypes').Column} config
 * @param {number} slotIndex
 * @param {boolean} withSerializedDefaults
 * @param {number} mode
 * @param {string} delimiter
 * @param {boolean} spreadsheetSafe
 * @returns {CompiledColumn}
 */
function compileColumn(
  config,
  slotIndex,
  withSerializedDefaults,
  mode,
  delimiter,
  spreadsheetSafe
) {
  const header = config ? config.header : '';
  const path = config && typeof config.path === 'string' ? config.path : '';
  const defaultValue = config ? config.defaultValue : undefined;
  const formatter = config && typeof config.formatter === 'function' ? config.formatter : null;
  const serDefault = withSerializedDefaults
    ? serializeCellWithMode(defaultValue, mode, delimiter, spreadsheetSafe)
    : '';
  const serInvalid = withSerializedDefaults
    ? serializeCellWithMode(defaultValue || '', mode, delimiter, spreadsheetSafe)
    : '';

  if (!path) {
    return {
      kind: KIND_EMPTY,
      slotIndex,
      header,
      key: '',
      fieldId: 0,
      parts: null,
      defaultValue,
      formatter: null,
      serDefault: serInvalid,
      serInvalid,
      isCadd: false,
    };
  }

  if (!path.includes('.')) {
    return {
      kind: formatter ? KIND_SIMPLE_FMT : KIND_SIMPLE,
      slotIndex,
      header,
      key: path,
      fieldId: KNOWN_CSQ_FIELD_IDS.get(path) || 0,
      parts: null,
      defaultValue,
      formatter,
      serDefault,
      serInvalid,
      isCadd: path === 'cadd_phred',
      usesParentFallback: path === 'variant_allele' && Boolean(formatter),
    };
  }

  const parts = path.split('.');
  return {
    kind: parts.includes('*') ? KIND_WILDCARD : KIND_NESTED,
    slotIndex,
    header,
    key: path,
    fieldId: 0,
    parts,
    defaultValue,
    formatter,
    serDefault,
    serInvalid,
    isCadd: false,
  };
}

/**
 * Extract a value using a pre-compiled column descriptor.
 *
 * @param {unknown} dataObject
 * @param {CompiledColumn} col
 * @param {import('./dataTypes').Annotation} [parent]
 * @returns {unknown}
 */
function extractCompiled(dataObject, col, parent) {
  if (col.kind === KIND_EMPTY || !dataObject || typeof dataObject !== 'object') {
    return col.defaultValue || '';
  }
  const source = /** @type {Record<string,unknown>} */ (dataObject);
  if (col.kind === KIND_SIMPLE) {
    const value = readSimpleField(source, col.fieldId, col.key);
    return value === undefined || value === null ? col.defaultValue : value;
  }
  if (col.kind === KIND_SIMPLE_FMT) {
    const value = readSimpleField(source, col.fieldId, col.key);
    const fn = /** @type {ColumnFormatter} */ (col.formatter);
    return fn(value === undefined || value === null ? col.defaultValue : value, source, parent);
  }
  const parts = /** @type {string[]} */ (col.parts);
  if (col.kind === KIND_NESTED) {
    /** @type {unknown} */
    let current = source;
    for (let i = 0; i < parts.length; i++) {
      if (current === undefined || current === null || typeof current !== 'object') {
        return col.defaultValue;
      }
      current = /** @type {Record<string,unknown>} */ (current)[parts[i]];
    }
    if (current === undefined || current === null) return col.defaultValue;
    return col.formatter ? col.formatter(current, source, parent) : current;
  }
  return extractNestedByParts(source, parts, 0, col.defaultValue, col.formatter, parent);
}

/**
 * Count total flattened output rows across annotations for exact pre-allocation.
 * @param {import('./dataTypes').Annotation[]} annotationData
 * @returns {number}
 */
function countFlattenedRows(annotationData) {
  let total = 0;
  for (let a = 0; a < annotationData.length; a++) {
    const ann = annotationData[a];
    const consequences = ann && typeof ann === 'object' ? ann.transcript_consequences : undefined;
    total += Array.isArray(consequences) && consequences.length > 0 ? consequences.length : 1;
  }
  return total;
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

  /** @type {CompiledColumn[]} */
  const topColumns = [];
  /** @type {CompiledColumn[]} */
  const consequenceColumns = [];
  for (let i = 0; i < columnConfig.length; i++) {
    const config = columnConfig[i];
    const compiled = compileColumn(config, i, false, 0, ',', false);
    if (config && config.isConsequenceLevel) consequenceColumns.push(compiled);
    else topColumns.push(compiled);
  }

  const flatRows = new Array(countFlattenedRows(annotationData));
  let rowIdx = 0;
  const topLen = topColumns.length;
  const csqLen = consequenceColumns.length;
  /** @type {unknown[]} */
  const topValues = new Array(topLen);
  debug(`Flattening ${annotationData.length} annotation(s)`);

  for (let a = 0; a < annotationData.length; a++) {
    const annotation = annotationData[a];
    for (let i = 0; i < topLen; i++) {
      topValues[i] = extractCompiled(annotation, topColumns[i]);
    }

    const consequences =
      annotation && typeof annotation === 'object' ? annotation.transcript_consequences : undefined;
    if (Array.isArray(consequences) && consequences.length > 0) {
      for (let c = 0; c < consequences.length; c++) {
        const consequence = consequences[c];
        /** @type {Record<string,unknown>} */
        const rowData = {};
        for (let i = 0; i < topLen; i++) rowData[topColumns[i].header] = topValues[i];
        for (let i = 0; i < csqLen; i++) {
          const col = consequenceColumns[i];
          rowData[col.header] = extractCompiled(consequence, col, annotation);
        }
        flatRows[rowIdx++] = rowData;
      }
    } else {
      /** @type {Record<string,unknown>} */
      const rowData = {};
      for (let i = 0; i < topLen; i++) rowData[topColumns[i].header] = topValues[i];
      const hasTopCadd = Boolean(
        annotation && typeof annotation === 'object' && annotation.cadd_phred !== undefined
      );
      for (let i = 0; i < csqLen; i++) {
        const col = consequenceColumns[i];
        rowData[col.header] =
          col.isCadd && hasTopCadd
            ? annotation.cadd_phred
            : col.usesParentFallback && col.formatter
              ? col.formatter(col.defaultValue, undefined, annotation)
              : col.defaultValue;
      }
      flatRows[rowIdx++] = rowData;
    }
  }

  debug(`Flattened to ${flatRows.length} row(s)`);
  return flatRows;
}

/**
 * Partition columns into collapsed contiguous top-level groups and categorized
 * consequence columns for batched direct tabular serialization.
 * @param {import('./analysisTypes').Column[]} columnConfig
 * @param {number} mode
 * @param {string} delimiter
 * @param {boolean} spreadsheetSafe
 * @returns {import('./output/tabular').TabularPlan}
 */
function buildTabularPlan(columnConfig, mode, delimiter, spreadsheetSafe) {
  /** @type {import('./output/tabular').TopColumnGroup[]} */
  const topGroups = [];
  /** @type {CompiledColumn[]} */
  const csqSimple = [];
  /** @type {CompiledColumn[]} */
  const csqFormatted = [];
  /** @type {CompiledColumn[]} */
  const csqOther = [];
  /** @type {CompiledColumn[]} */
  const csqAll = [];
  /** @type {CompiledColumn | null} */
  let slot0Csq = null;
  let slotCount = 0;

  let idx = 0;
  while (idx < columnConfig.length) {
    if (!columnConfig[idx].isConsequenceLevel) {
      /** @type {CompiledColumn[]} */
      const groupCols = [];
      while (idx < columnConfig.length && !columnConfig[idx].isConsequenceLevel) {
        groupCols.push(compileColumn(columnConfig[idx], 0, true, mode, delimiter, spreadsheetSafe));
        idx++;
      }
      topGroups.push({
        slotIndex: slotCount++,
        cols: groupCols,
        partsBuf: groupCols.length > 1 ? new Array(groupCols.length) : null,
      });
    } else {
      const slotIndex = slotCount++;
      const compiled = compileColumn(
        columnConfig[idx],
        slotIndex,
        true,
        mode,
        delimiter,
        spreadsheetSafe
      );
      csqAll.push(compiled);
      if (slotIndex === 0) slot0Csq = compiled;
      else if (compiled.kind === KIND_SIMPLE) csqSimple.push(compiled);
      else if (compiled.kind === KIND_SIMPLE_FMT) csqFormatted.push(compiled);
      else csqOther.push(compiled);
      idx++;
    }
  }
  return { slotCount, topGroups, csqSimple, csqFormatted, csqOther, csqAll, slot0Csq };
}

const { formatAnnotationsToTabular, formatAnnotationsToTabularPieces } =
  createAnnotationTabularFormatters({
    KIND_SIMPLE,
    KIND_SIMPLE_FMT,
    buildTabularPlan,
    extractCompiled,
    readSimpleField,
    countFlattenedRows,
  });

module.exports = {
  countFlattenedRows,
  extractField,
  flattenAnnotationData,
  formatAnnotationsToTabular,
  formatAnnotationsToTabularPieces,
  formatToTabular,
  formatVcfCsqString,
  getDefaultColumnConfig,
  detectScoringFields,
};
