'use strict';
const {
  detectInputFormat,
  hasTranscriptVersion,
  stripTranscriptVersion,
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
  const inputFormat = detectInputFormat(variant);
  /** @type {unknown} */
  let variantData = null;
  /** @type {import('../analysisTypes').TranscriptFallback | undefined} */
  let transcriptVersionFallback;
  /** @type {import('./batchVariants').ResolvedVariant[]} */
  let resolved;
  if (inputFormat !== 'HGVS')
    resolved = [{ ...formatCoordinateVariant(variant), originalInput: variant, inputFormat }];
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
      const coordinates = recodedVariants(recoderData, input);
      // The recoder repeats an allele on its LRG sequence; keep that only without a genomic one.
      const genomic = coordinates.filter(({ standardKey }) => !standardKey.startsWith('LRG_'));
      return (genomic.length ? genomic : coordinates).map((coordinate) => ({
        ...coordinate,
        originalInput: variant,
        inputFormat,
        recoderData,
      }));
    };
    try {
      resolved = await recode(variant);
    } catch (originalError) {
      if (
        !hasTranscriptVersion(variant) ||
        !errorMessage(originalError).includes('No valid VCF string found')
      )
        throw originalError;
      const fallbackVariant = stripTranscriptVersion(variant);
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
    }
  }
  const annotationData = await annotateResolved(resolved, params, dependencies);
  return {
    inputFormat,
    variantData,
    annotationData,
    ...(transcriptVersionFallback ? { transcriptVersionFallback } : {}),
  };
}
module.exports = { processSingleVariant };
