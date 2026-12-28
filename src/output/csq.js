'use strict';
const debug = require('debug')('variant-linker:csq');

/**
 * Maps VCF CSQ field names (VEP style) to paths within the annotation object
 * or provides special handling logic.
 * Values come only from the transcript being formatted; a missing value stays empty, as in VEP.
 */
/** @type {Record<string,(annotation: import('../dataTypes').Annotation & {current_consequence?:import('../dataTypes').Transcript}, alt: string) => unknown>} */
const csqFieldMapping = {
  Allele: (ann, alt) => alt || '', // Special case: Use provided ALT
  Consequence: (ann) => ann.current_consequence?.consequence_terms?.join('&'),
  IMPACT: (ann) => ann.current_consequence?.impact,
  SYMBOL: (ann) => ann.current_consequence?.gene_symbol,
  Gene: (ann) => ann.current_consequence?.gene_id,
  Feature_type: (ann) => ann.current_consequence?.feature_type,
  Feature: (ann) => ann.current_consequence?.transcript_id,
  BIOTYPE: (ann) => ann.current_consequence?.biotype,
  HGVSc: (ann) => ann.current_consequence?.hgvsc,
  HGVSp: (ann) => ann.current_consequence?.hgvsp,
  Protein_position: (ann) => {
    const { protein_start: start, protein_end: end } = ann.current_consequence || {};
    return start ? `${start}-${end || start}` : '';
  },
  Amino_acids: (ann) => ann.current_consequence?.amino_acids,
  Codons: (ann) => ann.current_consequence?.codons,
  Existing_variation: (ann) =>
    Array.isArray(ann?.existing_variation)
      ? ann.existing_variation.join('&')
      : ann?.existing_variation || '',
  SIFT: (ann) => ann.current_consequence?.sift_prediction,
  PolyPhen: (ann) => ann.current_consequence?.polyphen_prediction,
  // Add mappings for other VEP fields if needed
};

/**
 * Formats a single annotation object into a VCF CSQ string field value.
 * Generates a comma-separated list of CSQ strings, one for each transcript consequence.
 *
 * @param {import('../dataTypes').Annotation & {current_consequence?:import('../dataTypes').Transcript}} annotation - The annotation object (usually from VEP results).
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

  // Check if there are any consequences before generating CSQ string
  if (!annotation.transcript_consequences || annotation.transcript_consequences.length === 0) {
    return '';
  }

  // Generate a CSQ string for each transcript consequence
  const csqStrings = annotation.transcript_consequences.map((consequence) => {
    const values = csqFormatFields.map((fieldName) => {
      const handler = csqFieldMapping[fieldName];
      /** @type {unknown} */
      let value;
      if (typeof handler === 'function') {
        const contextWithCurrentConsequence = {
          ...annotation,
          current_consequence: consequence,
        };
        value = handler(contextWithCurrentConsequence, altAllele);
      } else {
        // Basic fallback: Look for a direct property match (lowercase) in the consequence itself first
        value =
          consequence[fieldName.toLowerCase()] !== undefined
            ? consequence[fieldName.toLowerCase()]
            : annotation[fieldName.toLowerCase()] || ''; // Fallback to top-level annotation

        // Only log warning if data is expected but not found
        if (value === '') {
          debug(
            `Warning: No specific CSQ handler or direct property found for field '${fieldName}'. ` +
              'Using empty string.'
          );
        }
      }

      // Ensure value is a string and handle null/undefined
      const text = value === null || value === undefined ? '' : String(value);

      // VEP standard: URL-encode potentially problematic characters like pipe (|), comma (,), semicolon (;)
      // Use encodeURIComponent for broader safety, although VEP's exact encoding might differ slightly.
      // Avoid encoding empty strings.
      return text ? encodeURIComponent(text) : '';
    });

    return values.join('|'); // Pipe-separate fields within a single CSQ string
  });

  // Comma-separate the CSQ strings for different consequences
  return csqStrings.join(',');
}

module.exports = { formatVcfCsqString };
