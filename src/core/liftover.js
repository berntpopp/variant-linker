'use strict';
const {
  liftOverCoordinates,
  parseVcfVariant,
  constructRegionString,
  referenceSequence,
  referenceSequencesBatch,
  validateLiftoverMapping,
  finalizeLiftedVariant,
} = require('../assemblyConverter');
const { resolveRequestOptions } = require('../api/requestContext');
const { errorMessage } = require('./input');

/** Execute a bounded worker pool without aborting sibling items on per-item errors.
 * @template Item
 * @param {Item[]} items
 * @param {number} concurrency
 * @param {AbortSignal | undefined} signal
 * @param {(item: Item) => Promise<void>} fn
 */
async function runBoundedPool(items, concurrency, signal, fn) {
  let next = 0;
  const workerCount = Math.min(concurrency, items.length);
  async function worker() {
    while (next < items.length) {
      signal?.throwIfAborted();
      await fn(items[next++]);
    }
  }
  await Promise.all(Array.from({ length: workerCount }, worker));
}

/** Return validated target variants and the historical inverse lookup map used by VCF output.
 * Phase 1: deduplicated bounded-concurrent /map GETs (Ensembl /map is GET-only).
 * Phase 2: batched POST /sequence/region/human (up to 50 regions/POST) for target REF validation.
 * Phase 3: windowed GET left-alignment only for indels that actually need multi-base walking.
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

  const resolvedOptions = resolveRequestOptions(requestOptions);
  const concurrency = resolvedOptions.postConcurrency;
  const mapConcurrency = resolvedOptions.liftoverMapConcurrency;

  // Phase 1: deduplicated /map GETs (multiallelic SNVs at the same site share one /map call).
  const uniqueMapRegions = [
    ...new Set([...uniqueValid.values()].map((parsed) => constructRegionString(parsed))),
  ];
  /** @type {Map<string, {response?: {mappings: import('../assemblyConverter').Mapping[]}, error?: unknown}>} */
  const mapOutcomes = new Map();
  const mapRequestOptions = { ...requestOptions, paced: true };
  await runBoundedPool(uniqueMapRegions, mapConcurrency, requestOptions.signal, async (region) => {
    try {
      const response = await liftOverCoordinates(
        region,
        cacheEnabled,
        mapRequestOptions,
        proxyConfig
      );
      mapOutcomes.set(region, { response });
    } catch (error) {
      requestOptions.signal?.throwIfAborted();
      mapOutcomes.set(region, { error });
    }
  });

  /** @type {Map<string, import('../assemblyConverter').ValidatedMapping>} */
  const validatedByVariant = new Map();
  /** @type {Map<string, {lifted?: Awaited<ReturnType<typeof finalizeLiftedVariant>>, error?: unknown}>} */
  const outcomes = new Map();
  for (const [originalVariant, parsed] of uniqueValid) {
    const mapOutcome = mapOutcomes.get(constructRegionString(parsed));
    try {
      if (!mapOutcome || mapOutcome.error || !mapOutcome.response) throw mapOutcome?.error;
      validatedByVariant.set(
        originalVariant,
        validateLiftoverMapping(parsed, originalVariant, mapOutcome.response)
      );
    } catch (error) {
      outcomes.set(originalVariant, { error });
    }
  }

  // Phase 2: batch GRCh38 target REF lookups via POST /sequence/region/human (GET for a single region).
  const uniqueTargetRegions = [
    ...new Set([...validatedByVariant.values()].map((entry) => entry.targetRegion)),
  ];
  /** @type {Map<string, {seq?: string, error?: string}>} */
  let sequenceMap = new Map();
  if (uniqueTargetRegions.length === 1) {
    requestOptions.signal?.throwIfAborted();
    const single = [...validatedByVariant.values()][0];
    try {
      const seq = await referenceSequence(
        single.mapped.seq_region_name,
        single.mapped.start,
        single.mapped.end,
        cacheEnabled,
        requestOptions,
        proxyConfig
      );
      sequenceMap.set(single.targetRegion, { seq });
    } catch (error) {
      requestOptions.signal?.throwIfAborted();
      sequenceMap.set(single.targetRegion, { error: errorMessage(error) });
    }
  } else if (uniqueTargetRegions.length > 1) {
    requestOptions.signal?.throwIfAborted();
    try {
      sequenceMap = await referenceSequencesBatch(
        uniqueTargetRegions,
        cacheEnabled,
        requestOptions,
        proxyConfig
      );
    } catch (error) {
      requestOptions.signal?.throwIfAborted();
      for (const region of uniqueTargetRegions) {
        sequenceMap.set(region, { error: errorMessage(error) });
      }
    }
  }

  // Phase 3: validate REF and run windowed GET normalization only for indels that need walking.
  await runBoundedPool(
    [...validatedByVariant.entries()],
    concurrency,
    requestOptions.signal,
    async ([originalVariant, validated]) => {
      try {
        const seqEntry = sequenceMap.get(validated.targetRegion);
        if (!seqEntry || seqEntry.error || !seqEntry.seq) {
          throw new Error(seqEntry?.error || 'Target reference sequence unavailable or incomplete');
        }
        const lifted = await finalizeLiftedVariant(
          validated,
          seqEntry.seq,
          cacheEnabled,
          requestOptions,
          proxyConfig
        );
        outcomes.set(originalVariant, { lifted });
      } catch (error) {
        requestOptions.signal?.throwIfAborted();
        outcomes.set(originalVariant, { error });
      }
    }
  );
  requestOptions.signal?.throwIfAborted();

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
