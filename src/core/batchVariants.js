'use strict';
const {
  detectInputFormat,
  hasTranscriptVersion,
  stripTranscriptVersion,
  normalizeClinicalInput,
  warnIfStrippedGeneAbsent,
  isTranscriptFallbackError,
  formatCoordinateVariant,
  recodedVariants,
  errorMessage,
} = require('./input');
const { alignResponses } = require('./responseMatching');
/** @typedef {import('./input').CoordinateVariant & {originalInput: string, inputFormat: string,
 * recoderData?: import('../dataTypes').Annotation, allele?: string,
 * transcriptVersionFallback?: import('../analysisTypes').TranscriptFallback}} ResolvedVariant */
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
    ...(entry.vcfInfo ? { vcfInfo: entry.vcfInfo } : {}),
    ...(entry.recoderData ? { recoderData: entry.recoderData, allele: entry.allele } : {}),
    ...(entry.transcriptVersionFallback
      ? { transcriptVersionFallback: entry.transcriptVersionFallback }
      : {}),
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
  /** @type {{variant: string, normalized: string, index: number}[]} */
  const hgvs = [];
  /** @type {Map<number, {variant: string, strippedGene: string}>} */
  const strippedGenes = new Map();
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
      const { normalized, strippedGene } = normalizeClinicalInput(variant);
      if (strippedGene) strippedGenes.set(index, { variant, strippedGene });
      inputFormat = detectInputFormat(normalized);
      if (inputFormat === 'HGVS') hgvs.push({ variant, normalized, index });
      else
        pending.push({
          ...formatCoordinateVariant(normalized),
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
    const unique = [...new Set(hgvs.map((entry) => entry.normalized))];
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
    /** @type {{variant: string, index: number, fallbackVariant: string, originalError: unknown}[]} */
    const fallbackQueue = [];
    for (const { variant, normalized, index } of hgvs) {
      const result = recoderByInput.get(normalized);
      try {
        for (const coordinate of recodedVariants(result, normalized)) {
          pending.push({
            ...coordinate,
            originalInput: variant,
            index,
            inputFormat: 'HGVS',
            recoderData: result,
          });
        }
      } catch (error) {
        if (hasTranscriptVersion(normalized) && isTranscriptFallbackError(error)) {
          fallbackQueue.push({
            variant,
            index,
            fallbackVariant: stripTranscriptVersion(normalized),
            originalError: error,
          });
        } else {
          failed(index, 'HGVS', error);
        }
      }
    }
    if (fallbackQueue.length) {
      const uniqueFallbacks = [...new Set(fallbackQueue.map((entry) => entry.fallbackVariant))];
      /** @type {Map<string, import('../dataTypes').Annotation>} */
      const fallbackByInput = new Map();
      /** @type {Map<number, unknown>} */
      const fallbackErrorsByFormat = new Map();
      for (const colons of new Set(uniqueFallbacks.map(format))) {
        const ids = uniqueFallbacks.filter((variant) => format(variant) === colons);
        try {
          const responses = await dependencies.variantRecoderPost(
            ids,
            params.recoderOptions,
            params.cache,
            params.proxyConfig,
            params.requestOptions
          );
          alignResponses(responses, ids, true).forEach((entry, index) =>
            fallbackByInput.set(ids[index], entry)
          );
        } catch (error) {
          fallbackErrorsByFormat.set(colons, error);
        }
      }
      for (const { variant, index, fallbackVariant, originalError } of fallbackQueue) {
        const fallbackPostError = fallbackErrorsByFormat.get(format(fallbackVariant));
        if (fallbackPostError) {
          failed(
            index,
            'HGVS',
            new Error(
              `Variant Recoder failed for both original variant "${variant}" and fallback variant "${fallbackVariant}". Original error: ${errorMessage(originalError)}. Fallback error: ${errorMessage(fallbackPostError)}`
            )
          );
          continue;
        }
        const fallbackResult = fallbackByInput.get(fallbackVariant);
        try {
          const coordinates = recodedVariants(fallbackResult, fallbackVariant);
          const transcriptVersionFallback = {
            originalVariant: variant,
            fallbackVariant,
            reason: 'Transcript version caused Variant Recoder failure',
          };
          console.error(
            `Warning: Transcript version fallback applied for "${variant}" -> "${fallbackVariant}"`
          );
          for (const coordinate of coordinates) {
            pending.push({
              ...coordinate,
              originalInput: variant,
              index,
              inputFormat: 'HGVS',
              recoderData: fallbackResult,
              transcriptVersionFallback,
            });
          }
        } catch (fallbackError) {
          failed(
            index,
            'HGVS',
            new Error(
              `Variant Recoder failed for both original variant "${variant}" and fallback variant "${fallbackVariant}". Original error: ${errorMessage(originalError)}. Fallback error: ${errorMessage(fallbackError)}`
            )
          );
        }
      }
    }
  }
  // VEP detects wire format from the first line: merge 8-column VCF & recoded HGVS into one POST,
  // while keeping 5-column Ensembl region CNV lines in their own POST.
  const vcfWire = pending.filter((entry) => entry.inputFormat !== 'CNV');
  const cnvWire = pending.filter((entry) => entry.inputFormat === 'CNV');
  for (const group of [vcfWire, cnvWire]) {
    if (!group.length) continue;
    const annotations = await annotateResolved(group, params, dependencies);
    group.forEach((entry, index) => outcomes[entry.index].push(annotations[index]));
  }
  for (const [index, { variant, strippedGene }] of strippedGenes) {
    warnIfStrippedGeneAbsent(variant, strippedGene, outcomes[index]);
  }
  return { annotationData: outcomes.flat() };
}
module.exports = { processBatchVariants, annotateResolved };
