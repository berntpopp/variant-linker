'use strict';
const debug = require('debug')('variant-linker:csq');

// Strict RFC-3986 unreserved (+ '*') fast-path: every matching character is
// guaranteed unchanged by encodeURIComponent; characters like =, ;, ,, |, %,
// and spaces always miss and fall through to encodeURIComponent.
const SAFE_CSQ_TOKEN = /^[A-Za-z0-9._~*-]+$/;

/**
 * Maps VCF CSQ field names (VEP style) to extractors over (annotation, alt, consequence).
 * Values come only from the transcript being formatted; a missing value stays empty, as in VEP.
 */
/** @type {Record<string,(annotation: import('../dataTypes').Annotation, alt: string, consequence?: import('../dataTypes').Transcript) => unknown>} */
const csqFieldMapping = {
  Allele: (_ann, alt) => alt || '', // Special case: Use provided ALT
  Consequence: (_ann, _alt, tc) => tc?.consequence_terms?.join('&'),
  IMPACT: (_ann, _alt, tc) => tc?.impact,
  SYMBOL: (_ann, _alt, tc) => tc?.gene_symbol,
  Gene: (_ann, _alt, tc) => tc?.gene_id,
  Feature_type: (_ann, _alt, tc) => tc?.feature_type,
  Feature: (_ann, _alt, tc) => tc?.transcript_id,
  BIOTYPE: (_ann, _alt, tc) => tc?.biotype,
  HGVSc: (_ann, _alt, tc) => tc?.hgvsc,
  HGVSp: (_ann, _alt, tc) => tc?.hgvsp,
  Protein_position: (_ann, _alt, tc) => {
    const start = tc?.protein_start;
    return start ? `${start}-${tc?.protein_end || start}` : '';
  },
  Amino_acids: (_ann, _alt, tc) => tc?.amino_acids,
  Codons: (_ann, _alt, tc) => tc?.codons,
  Existing_variation: (ann) =>
    Array.isArray(ann?.existing_variation)
      ? ann.existing_variation.join('&')
      : ann?.existing_variation || '',
  SIFT: (_ann, _alt, tc) => tc?.sift_prediction,
  PolyPhen: (_ann, _alt, tc) => tc?.polyphen_prediction,
};

/**
 * Formats a single annotation object into a VCF CSQ string field value.
 * Generates a comma-separated list of CSQ strings, one for each transcript consequence.
 *
 * @param {import('../dataTypes').Annotation} annotation - The annotation object (usually from VEP results).
 * @param {Array<string>} csqFormatFields - An array of CSQ field names in the desired order
 *   (e.g., from vlCsqFormat in processor).
 * @param {string} altAllele - The specific ALT allele this consequence pertains to.
 * @returns {string} The formatted CSQ string (pipe-separated values, comma-separated for multiple consequences),
 *                   or empty string if no data.
 */
function formatVcfCsqString(annotation, csqFormatFields, altAllele) {
  if (!annotation || !Array.isArray(csqFormatFields) || csqFormatFields.length === 0) {
    return '';
  }

  const consequences = annotation.transcript_consequences;
  if (!consequences || consequences.length === 0) {
    return '';
  }

  const fieldCount = csqFormatFields.length;
  const handlers = new Array(fieldCount);
  const lowerNames = new Array(fieldCount);
  for (let i = 0; i < fieldCount; i++) {
    const fieldName = csqFormatFields[i];
    const handler = Object.hasOwn(csqFieldMapping, fieldName)
      ? csqFieldMapping[fieldName]
      : undefined;
    handlers[i] = handler;
    lowerNames[i] = handler ? '' : fieldName.toLowerCase();
  }

  const csqStrings = new Array(consequences.length);
  const values = new Array(fieldCount);

  for (let c = 0; c < consequences.length; c++) {
    const consequence = consequences[c];
    for (let i = 0; i < fieldCount; i++) {
      const handler = handlers[i];
      /** @type {unknown} */
      let value;
      if (handler) {
        value = handler(annotation, altAllele, consequence);
      } else {
        const lower = lowerNames[i];
        value = consequence[lower] !== undefined ? consequence[lower] : annotation[lower] || '';
        if (value === '' && debug.enabled) {
          debug(
            `Warning: No specific CSQ handler or direct property found for field '${csqFormatFields[i]}'. ` +
              'Using empty string.'
          );
        }
      }

      if (value === null || value === undefined || value === '') {
        values[i] = '';
      } else {
        const text = String(value);
        values[i] = text ? (SAFE_CSQ_TOKEN.test(text) ? text : encodeURIComponent(text)) : '';
      }
    }
    csqStrings[c] = values.join('|');
  }

  return csqStrings.join(',');
}

module.exports = { formatVcfCsqString };
