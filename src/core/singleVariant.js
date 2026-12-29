'use strict';
const {
  detectInputFormat,
  hasTranscriptVersion,
  stripTranscriptVersion,
  normalizeClinicalInput,
  warnIfStrippedGeneAbsent,
  isTranscriptFallbackError,
  recodedVariants,
  formatCoordinateVariant,
  errorMessage,
} = require('./input');
const { alignResponses } = require('./responseMatching');
const { annotateResolved } = require('./batchVariants');
/** @param {string} variant
 * @param {import('../analysisTypes').AnalysisParams} params
 * @param {{variantRecoder: typeof import('../variantRecoder'), vepRegionsAnnotation: typeof import('../vepRegionsAnnotation')}} dependencies
 * @returns {Promise<import('../analysisTypes').ProcessingResult>}
 */
async function processSingleVariant(variant, params, dependencies) {
  const { normalized, strippedGene } = normalizeClinicalInput(variant);
  const inputFormat = detectInputFormat(normalized);
  /** @type {unknown} */
  let variantData = null;
  /** @type {import('../analysisTypes').TranscriptFallback | undefined} */
  let transcriptVersionFallback;
  /** @type {import('./batchVariants').ResolvedVariant[]} */
  let resolved;
  if (inputFormat !== 'HGVS')
    resolved = [{ ...formatCoordinateVariant(normalized), originalInput: variant, inputFormat }];
  else {
    /** @param {string} input */
    const recode = async (input) => {
      variantData = await dependencies.variantRecoder(
        input,
        params.recoderOptions,
        params.cache,
        params.proxyConfig,
        params.requestOptions
      );
      const recoderData = alignResponses(variantData, [input], true)[0];
      return recodedVariants(recoderData, input).map((coordinate) => ({
        ...coordinate,
        originalInput: variant,
        inputFormat,
        recoderData,
      }));
    };
    try {
      resolved = await recode(normalized);
    } catch (originalError) {
      if (!hasTranscriptVersion(normalized) || !isTranscriptFallbackError(originalError))
        throw originalError;
      const fallbackVariant = stripTranscriptVersion(normalized);
      try {
        resolved = await recode(fallbackVariant);
      } catch (fallbackError) {
        throw new Error(
          `Variant Recoder failed for both original variant "${variant}" and fallback variant "${fallbackVariant}". Original error: ${errorMessage(originalError)}. Fallback error: ${errorMessage(fallbackError)}`,
          { cause: fallbackError }
        );
      }
      transcriptVersionFallback = {
        originalVariant: variant,
        fallbackVariant,
        reason: 'Transcript version caused Variant Recoder failure',
      };
      console.error(
        `Warning: Transcript version fallback applied for "${variant}" -> "${fallbackVariant}"`
      );
      resolved = resolved.map((entry) => ({ ...entry, transcriptVersionFallback }));
    }
  }
  const annotationData = await annotateResolved(resolved, params, dependencies);
  warnIfStrippedGeneAbsent(variant, strippedGene, annotationData);
  return {
    inputFormat,
    variantData,
    annotationData,
    ...(transcriptVersionFallback ? { transcriptVersionFallback } : {}),
  };
}
module.exports = { processSingleVariant };
