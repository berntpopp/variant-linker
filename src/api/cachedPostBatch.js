'use strict';
const debug = require('debug')('variant-linker:cached-post-batch');
const { getCacheManager } = require('../cache');
const { isRecord } = require('../core/input');
const { resolveRequestOptions, canonicalJson, abortable } = require('./requestContext');
const { orderedChunks, chunkRequestOptions } = require('./orderedChunks');

const CACHE_NAMESPACE_VERSION = 1;

/** @param {string} input @returns {string} */
function normalizeInput(input) {
  return String(input).trim().replace(/\s+/g, ' ');
}

/** @param {string} item @returns {string} */
function classifyRecoderWireFormat(item) {
  const colons = String(item).trim().split(':').length - 1;
  return `recoder:${colons}`;
}

/** @param {string} item @returns {string} */
function classifyVepWireFormat(item) {
  const tokens = String(item).trim().split(/\s+/);
  if (tokens.length >= 8) return 'vep:vcf';
  if (tokens.length === 5) return 'vep:region';
  return `vep:${tokens.length}`;
}

/** @param {import('../apiHelper').QueryOptions} [queryOptions] @returns {[string, string][]} */
function normalizeSortedQuery(queryOptions = {}) {
  /** @type {[string, string][]} */
  const entries = [];
  for (const [key, value] of Object.entries(queryOptions)) {
    if (key.toLowerCase() !== 'content-type' && value !== null && value !== undefined) {
      entries.push([key, String(value)]);
    }
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries;
}

/** Extract echoed identity from a VEP or Recoder response object. Never guesses positionally.
 * @param {unknown} entry @param {boolean} isRecoder @returns {string | null}
 */
function extractEchoedInput(entry, isRecoder) {
  if (!isRecord(entry)) return null;
  if (typeof entry.input === 'string' && entry.input.trim()) return entry.input;
  if (isRecoder) {
    const echoed = Object.values(entry)
      .filter(isRecord)
      .map((child) => child.input)
      .filter(
        /** @param {unknown} val @returns {val is string} */
        (val) => typeof val === 'string' && Boolean(val.trim())
      );
    const normalized = new Set(echoed.map(normalizeInput));
    if (normalized.size === 1) return echoed[0];
  }
  return null;
}

/** @param {Record<string, unknown>} entry @param {boolean} isRecoder @returns {boolean} */
function hasEntryError(entry, isRecoder) {
  if (entry.error !== undefined && entry.error !== null && entry.error !== false) return true;
  if (isRecoder) {
    for (const value of Object.values(entry)) {
      if (
        isRecord(value) &&
        value.error !== undefined &&
        value.error !== null &&
        value.error !== false
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Stamp top-level .input from a verified echoed identity so partial hits always align.
 * @template {Record<string, unknown>} T @param {T} entry @param {string} echoed @returns {T}
 */
function stampInput(entry, echoed) {
  if (typeof entry.input === 'string' && entry.input.trim()) return entry;
  return /** @type {T} */ ({ ...entry, input: echoed });
}

/** @param {import('./requestContext').CacheManagerLike} cache @param {string[]} keys
 * @returns {Promise<Map<string, unknown>>}
 */
async function readCacheBatch(cache, keys) {
  if (typeof cache.getMany === 'function') return cache.getMany(keys);
  /** @type {Map<string, unknown>} */
  const found = new Map();
  const unique = [...new Set(keys)];
  const values = await Promise.all(unique.map((key) => cache.get(key)));
  for (let i = 0; i < unique.length; i++) {
    if (values[i] !== null && values[i] !== undefined) found.set(unique[i], values[i]);
  }
  return found;
}

/** @param {import('./requestContext').CacheManagerLike} cache
 * @param {Array<{key: string, data: unknown}>} entries
 */
async function writeCacheBatch(cache, entries) {
  if (entries.length === 0) return;
  if (typeof cache.setMany === 'function') {
    await cache.setMany(entries);
    return;
  }
  await Promise.all(entries.map(({ key, data }) => cache.set(key, data)));
}

/** Format-partitioned per-item cache hydration for Ensembl POST batch endpoints.
 * @template {Record<string, unknown>} Output
 * @param {{
 *   items: string[],
 *   endpoint: string,
 *   species: string,
 *   queryOptions: import('../apiHelper').QueryOptions,
 *   bodyKey: string,
 *   chunkSize: number,
 *   cacheEnabled: boolean,
 *   proxyConfig: import('../apiHelper').ProxyConfig,
 *   requestOptions: import('./requestContext').RequestOptions,
 *   isRecoder: boolean,
 *   classifyWireFormat: (item: string) => string,
 *   fetchApi: typeof import('../apiHelper').fetchApi,
 *   validateResponse: (response: unknown) => Output[],
 *   onItemError: (input: string, error: unknown) => Output,
 * }} params
 * @returns {Promise<Output[]>}
 */
async function cachedPostBatch(params) {
  const {
    items,
    endpoint,
    species,
    queryOptions,
    bodyKey,
    chunkSize,
    cacheEnabled,
    proxyConfig,
    requestOptions,
    isRecoder,
    classifyWireFormat,
    fetchApi,
    validateResponse,
    onItemError,
  } = params;

  if (!cacheEnabled) {
    return orderedChunks(
      items,
      async (chunk, _index, signal) => {
        const response = await fetchApi(
          endpoint,
          queryOptions,
          false,
          'POST',
          { [bodyKey]: chunk },
          proxyConfig,
          chunkRequestOptions(requestOptions, chunk.length, signal)
        );
        return validateResponse(response);
      },
      {
        chunkSize,
        concurrency: requestOptions.postConcurrency,
        signal: requestOptions.signal,
        bisect: true,
        onItemError,
      }
    );
  }

  const context = resolveRequestOptions(requestOptions);
  context.signal?.throwIfAborted();
  const activeCache = context.cacheManager || getCacheManager();
  const sortedQuery = normalizeSortedQuery(queryOptions);
  const baseUrl = context.baseUrl.replace(/\/$/, '');

  const descriptors = items.map((raw) => {
    const wireFormat = classifyWireFormat(raw);
    const norm = normalizeInput(raw);
    const cacheKey = canonicalJson({
      namespaceVersion: CACHE_NAMESPACE_VERSION,
      endpoint,
      species,
      sortedQuery,
      baseUrl,
      assembly: context.assembly,
      wireFormat,
      item: norm,
    });
    return { raw, norm, wireFormat, cacheKey };
  });

  /** @type {Map<string, unknown>} */
  let cachedHits = new Map();
  try {
    const uniqueKeys = [...new Set(descriptors.map((d) => d.cacheKey))];
    const lookupPromise = readCacheBatch(activeCache, uniqueKeys);
    cachedHits = context.signal
      ? await abortable(lookupPromise, context.signal)
      : await lookupPromise;
  } catch (error) {
    if (context.signal?.aborted) throw error;
    debug('Per-item cache read failed: %s', error instanceof Error ? error.message : String(error));
  }

  /** @type {Map<string, Array<{raw: string, norm: string, cacheKey: string}>>} */
  const missesByFormat = new Map();
  /** @type {Set<string>} */
  const queuedMissKeys = new Set();
  for (const descriptor of descriptors) {
    if (cachedHits.has(descriptor.cacheKey) || queuedMissKeys.has(descriptor.cacheKey)) continue;
    queuedMissKeys.add(descriptor.cacheKey);
    const bucket = missesByFormat.get(descriptor.wireFormat) || [];
    bucket.push(descriptor);
    missesByFormat.set(descriptor.wireFormat, bucket);
  }

  /** @type {Map<string, Output>} */
  const matchedByCacheKey = new Map();
  /** @type {Map<string, Output[]>} */
  const duplicateResponsesByCacheKey = new Map();
  /** @type {Output[]} */
  const unmatchedResponses = [];
  const baseRequestOptions = context.cacheManager
    ? { ...requestOptions, cacheManager: context.cacheManager }
    : requestOptions;

  for (const misses of missesByFormat.values()) {
    /** @type {WeakSet<object>} */
    const itemErrorObjects = new WeakSet();
    /** @param {string} input @param {unknown} error */
    const wrappedOnItemError = (input, error) => {
      const record = onItemError(input, error);
      if (record && typeof record === 'object') itemErrorObjects.add(record);
      return record;
    };

    const partitionResponses = await orderedChunks(
      misses.map((m) => m.raw),
      async (chunk, _index, signal) => {
        const response = await fetchApi(
          endpoint,
          queryOptions,
          false,
          'POST',
          { [bodyKey]: chunk },
          proxyConfig,
          chunkRequestOptions(baseRequestOptions, chunk.length, signal)
        );
        return validateResponse(response);
      },
      {
        chunkSize,
        concurrency: context.postConcurrency,
        signal: context.signal,
        bisect: true,
        onItemError: wrappedOnItemError,
      }
    );

    const expectedByNorm = new Map(misses.map((m) => [m.norm, m]));
    /** @type {Map<string, number>} */
    const echoCounts = new Map();
    const extracted = partitionResponses.map((entry) => {
      const echoed = extractEchoedInput(entry, isRecoder);
      const norm = echoed ? normalizeInput(echoed) : null;
      if (norm && expectedByNorm.has(norm)) {
        echoCounts.set(norm, (echoCounts.get(norm) || 0) + 1);
      }
      return { entry, echoed, norm };
    });

    /** @type {Array<{key: string, data: Output}>} */
    const entriesToCache = [];
    for (const { entry, echoed, norm } of extracted) {
      if (norm && expectedByNorm.has(norm) && echoed) {
        const miss = /** @type {{raw: string, norm: string, cacheKey: string}} */ (
          expectedByNorm.get(norm)
        );
        if (echoCounts.get(norm) === 1) {
          const stamped = stampInput(entry, echoed);
          matchedByCacheKey.set(miss.cacheKey, stamped);
          if (!itemErrorObjects.has(entry) && !hasEntryError(entry, isRecoder)) {
            entriesToCache.push({ key: miss.cacheKey, data: stamped });
          }
        } else {
          const list = duplicateResponsesByCacheKey.get(miss.cacheKey) || [];
          list.push(entry);
          duplicateResponsesByCacheKey.set(miss.cacheKey, list);
        }
      } else {
        unmatchedResponses.push(entry);
      }
    }

    if (entriesToCache.length > 0) {
      try {
        await writeCacheBatch(activeCache, entriesToCache);
      } catch (cacheError) {
        debug(
          'Per-item cache write failed (response preserved): %s',
          cacheError instanceof Error ? cacheError.message : String(cacheError)
        );
      }
    }
  }

  /** @type {Output[]} */
  const assembled = [];
  /** @type {Set<string>} */
  const emittedDuplicateKeys = new Set();
  for (const descriptor of descriptors) {
    if (cachedHits.has(descriptor.cacheKey)) {
      assembled.push(/** @type {Output} */ (cachedHits.get(descriptor.cacheKey)));
    } else if (matchedByCacheKey.has(descriptor.cacheKey)) {
      assembled.push(/** @type {Output} */ (matchedByCacheKey.get(descriptor.cacheKey)));
    } else if (
      duplicateResponsesByCacheKey.has(descriptor.cacheKey) &&
      !emittedDuplicateKeys.has(descriptor.cacheKey)
    ) {
      emittedDuplicateKeys.add(descriptor.cacheKey);
      assembled.push(
        .../** @type {Output[]} */ (duplicateResponsesByCacheKey.get(descriptor.cacheKey))
      );
    }
  }
  if (unmatchedResponses.length > 0) assembled.push(...unmatchedResponses);
  return assembled;
}

module.exports = {
  cachedPostBatch,
  classifyRecoderWireFormat,
  classifyVepWireFormat,
  extractEchoedInput,
  normalizeSortedQuery,
};
