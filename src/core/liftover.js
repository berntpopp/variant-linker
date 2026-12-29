'use strict';
const { liftOverVariant, parseVcfVariant, constructRegionString } = require('../assemblyConverter');
const { resolveRequestOptions } = require('../api/requestContext');
const { errorMessage } = require('./input');

/** Return validated target variants and the historical inverse lookup map used by VCF output.
 * Deduplicates identical coordinate inputs and runs with bounded concurrency while keeping
 * deterministic input order for output and collision checks.
 * @param {string[]} variants @param {boolean} [cacheEnabled]
 * @param {import('../apiHelper').RequestOptions} [requestOptions]
 * @param {import('../apiHelper').ProxyConfig} [proxyConfig]
 */
async function performLiftover(
  variants,
  cacheEnabled = false,
  requestOptions = {},
  proxyConfig = null
) {
  /** @type {string[]} */
  const liftedVariants = [];
  /** @type {Record<string, import('../analysisTypes').LiftoverMeta>} */
  const liftoverMeta = {};
  /** Despite its legacy name, this maps lifted keys to original keys. @type {Record<string, string>} */
  const originalToLiftedMap = {};

  /** @type {Map<string, import('../assemblyConverter').ParsedVariant>} */
  const uniqueValid = new Map();
  for (const originalVariant of variants) {
    if (uniqueValid.has(originalVariant) || liftoverMeta[originalVariant]) continue;
    const parsed = parseVcfVariant(originalVariant);
    if (!parsed) {
      liftoverMeta[originalVariant] = {
        status: 'error',
        message: 'Input is not coordinate-based (VCF format)',
      };
      continue;
    }
    uniqueValid.set(originalVariant, parsed);
  }

  const work = [...uniqueValid.entries()];
  const concurrency = Math.min(resolveRequestOptions(requestOptions).postConcurrency, work.length);
  /** @type {Map<string, {lifted?: Awaited<ReturnType<typeof liftOverVariant>>, error?: unknown}>} */
  const outcomes = new Map();
  let next = 0;
  async function worker() {
    while (next < work.length) {
      requestOptions.signal?.throwIfAborted();
      const [originalVariant] = work[next++];
      try {
        const lifted = await liftOverVariant(
          originalVariant,
          cacheEnabled,
          requestOptions,
          proxyConfig
        );
        outcomes.set(originalVariant, { lifted });
      } catch (error) {
        outcomes.set(originalVariant, { error });
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));

  for (const originalVariant of variants) {
    const parsed = uniqueValid.get(originalVariant);
    if (!parsed) continue;
    const outcome = outcomes.get(originalVariant);
    try {
      if (!outcome || outcome.error || !outcome.lifted) throw outcome?.error;
      const lifted = outcome.lifted;
      if (
        originalToLiftedMap[lifted.liftedKey] &&
        originalToLiftedMap[lifted.liftedKey] !== lifted.originalVariant
      ) {
        throw new Error('Multiple original variants map to the same target identity');
      }
      liftedVariants.push(lifted.variant);
      originalToLiftedMap[lifted.liftedKey] = lifted.originalVariant;
      const target = parseVcfVariant(lifted.variant);
      liftoverMeta[originalVariant] = {
        ...lifted,
        status: 'success',
        liftedVariant: lifted.variant,
        originalRegion: constructRegionString(parsed),
        mapped: target ? constructRegionString(target) : lifted.variant,
      };
    } catch (error) {
      const message = errorMessage(error);
      liftoverMeta[originalVariant] = {
        status: /mapping|reference|span/i.test(message) ? 'failed' : 'error',
        message,
      };
    }
  }
  return { liftedVariants, liftoverMeta, originalToLiftedMap };
}
module.exports = { performLiftover };
