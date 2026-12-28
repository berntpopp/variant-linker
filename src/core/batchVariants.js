'use strict';
const {
  detectInputFormat,
  formatCoordinateVariant,
  recodedVariants,
  errorMessage,
} = require('./input');
const { alignResponses } = require('./responseMatching');
/** @typedef {import('./input').CoordinateVariant & {originalInput: string, inputFormat: string,
 * recoderData?: import('../dataTypes').Annotation, allele?: string}} ResolvedVariant */
/** @typedef {ResolvedVariant & {index: number}} PendingVariant */
/** Annotate resolved coordinates, one ordered result per entry.
 * @param {ResolvedVariant[]} entries
 * @param {import('../analysisTypes').AnalysisParams} params
 * @param {{vepRegionsAnnotation: typeof import('../vepRegionsAnnotation')}} dependencies
 * @returns {Promise<import('../dataTypes').Annotation[]>}
 */
async function annotateResolved(entries, params, dependencies) {
  const unique = [...new Set(entries.map((entry) => entry.formattedVariant))];
  const response = await dependencies.vepRegionsAnnotation(
    unique,
    params.vepOptions,
    params.cache,
    params.proxyConfig,
    params.requestOptions
  );
  const annotations = new Map(
    alignResponses(response, unique).map((entry, index) => [unique[index], entry])
  );
  return entries.map((entry) => ({
    ...annotations.get(entry.formattedVariant),
    originalInput: entry.originalInput,
    inputFormat: entry.inputFormat,
    input: entry.formattedVariant,
    variantKey: entry.standardKey,
    vcfString: entry.vcfString,
    vcfInfo: entry.vcfInfo,
    ...(entry.recoderData ? { recoderData: entry.recoderData, allele: entry.allele } : {}),
  }));
}
/** Acquire batches by echoed identity, with ordered outcomes for every original input.
 * @param {string[]} variants
 * @param {import('../analysisTypes').AnalysisParams} params
 * @param {{variantRecoderPost: typeof import('../variantRecoderPost'), vepRegionsAnnotation: typeof import('../vepRegionsAnnotation')}} dependencies
 * @returns {Promise<import('../analysisTypes').ProcessingResult>}
 */
async function processBatchVariants(variants, params, dependencies) {
  /** @type {import('../dataTypes').Annotation[][]} */
  const outcomes = variants.map(() => []);
  /** @type {PendingVariant[]} */
  const pending = [];
  /** @type {{variant: string, index: number}[]} */
  const hgvs = [];
  /** @param {number} index @param {string} inputFormat @param {unknown} error */
  const failed = (index, inputFormat, error) => {
    outcomes[index].push({
      originalInput: variants[index],
      input: variants[index],
      variantKey: variants[index],
      inputFormat,
      error: errorMessage(error),
      transcript_consequences: [],
    });
  };
  variants.forEach((variant, index) => {
    let inputFormat = 'HGVS';
    try {
      inputFormat = detectInputFormat(variant);
      if (inputFormat === 'HGVS') hgvs.push({ variant, index });
      else
        pending.push({
          ...formatCoordinateVariant(variant),
          index,
          originalInput: variant,
          inputFormat,
        });
    } catch (error) {
      failed(index, inputFormat, error);
    }
  });
  if (hgvs.length) {
    // Ensembl reads a whole POST in the format of its first ID: after an rsID, HGVS resolves to a
    // wrong position. The colon count separates rsIDs (0), HGVS (1) and SPDI (3).
    const unique = [...new Set(hgvs.map((entry) => entry.variant))];
    /** @param {string} variant */
    const format = (variant) => variant.split(':').length - 1;
    /** @type {Map<string, import('../dataTypes').Annotation>} */
    const recoderByInput = new Map();
    for (const colons of new Set(unique.map(format))) {
      const ids = unique.filter((variant) => format(variant) === colons);
      const responses = await dependencies.variantRecoderPost(
        ids,
        params.recoderOptions,
        params.cache,
        params.proxyConfig,
        params.requestOptions
      );
      alignResponses(responses, ids, true).forEach((entry, index) =>
        recoderByInput.set(ids[index], entry)
      );
    }
    for (const { variant, index } of hgvs) {
      const result = recoderByInput.get(variant);
      try {
        for (const coordinate of recodedVariants(result, variant)) {
          pending.push({
            ...coordinate,
            originalInput: variant,
            index,
            inputFormat: 'HGVS',
            recoderData: result,
          });
        }
      } catch (error) {
        failed(index, 'HGVS', error);
      }
    }
  }
  for (const inputFormat of ['VCF', 'CNV', 'HGVS']) {
    const group = pending.filter((entry) => entry.inputFormat === inputFormat);
    if (!group.length) continue;
    const annotations = await annotateResolved(group, params, dependencies);
    group.forEach((entry, index) => outcomes[entry.index].push(annotations[index]));
  }
  return { annotationData: outcomes.flat() };
}
module.exports = { processBatchVariants, annotateResolved };
