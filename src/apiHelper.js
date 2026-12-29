'use strict';
const debug = require('debug')('variant-linker:detailed');
const { getCacheAsync, setCache } = require('./cache');
const apiConfig = require('../config/apiConfig.json');
const {
  resolveRequestOptions,
  canonicalJson,
  parseRetryAfter,
  abortable,
  delay,
} = require('./api/requestContext');
const { createOriginScheduler } = require('./api/originScheduler');
const scheduler = createOriginScheduler();
/** Once concurrency is requested, all subsequent calls on that origin share its quota.
 * Fresh serial processes retain the existing timing until concurrency is opted in.
 * @type {Set<string>} */
const pacedOrigins = new Set();
/** @typedef {import('./api/requestContext').RequestOptions} RequestOptions */
/** @typedef {Record<string, string | number | boolean | null | undefined>} QueryOptions */
/** @typedef {import('axios').AxiosProxyConfig | false | null} ProxyConfig */

/** Parse proxy credentials without including them in diagnostics.
 * @param {string | null | undefined} proxyUrl
 * @param {string | null} [proxyAuth]
 * @returns {import('axios').AxiosProxyConfig | false}
 */
function parseProxyConfig(proxyUrl, proxyAuth = null) {
  if (!proxyUrl) return false;
  try {
    const url = new URL(proxyUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported protocol');
    /** @type {import('axios').AxiosProxyConfig} */
    const config = {
      protocol: url.protocol.slice(0, -1),
      host: url.hostname,
      port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
    };
    if (url.username && url.password) {
      config.auth = {
        username: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      };
    } else if (proxyAuth) {
      const colon = proxyAuth.indexOf(':');
      if (colon > 0 && colon < proxyAuth.length - 1) {
        config.auth = { username: proxyAuth.slice(0, colon), password: proxyAuth.slice(colon + 1) };
      }
    }
    return config;
  } catch {
    throw new Error('Invalid proxy URL format. Expected format: http://[user:pass@]host:port');
  }
}

/** Fetch JSON with immutable identity, finite overall budget and cancellation.
 * The generic describes the external API payload; wrappers validate their boundary.
 * @template [T=unknown]
 * @param {string} endpointPath
 * @param {QueryOptions} [queryOptions]
 * @param {boolean} [cacheEnabled]
 * @param {string} [method]
 * @param {unknown} [requestBody]
 * @param {ProxyConfig} [proxyConfig]
 * @param {RequestOptions} [requestOptions]
 * @returns {Promise<T>}
 */
async function fetchApi(
  endpointPath,
  queryOptions = {},
  cacheEnabled = false,
  method = 'GET',
  requestBody = null,
  proxyConfig = null,
  requestOptions = {}
) {
  const context = resolveRequestOptions(requestOptions);
  const started = Date.now();
  const controller = new AbortController();
  const cancel = () => controller.abort(context.signal?.reason || new Error('Request cancelled'));
  if (context.signal?.aborted) cancel();
  context.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error('Request deadline exceeded')),
    context.deadlineMs
  );
  const signal = controller.signal;
  try {
    signal.throwIfAborted();
    const url = new URL(`${context.baseUrl.replace(/\/$/, '')}/${endpointPath.replace(/^\//, '')}`);
    for (const [key, value] of Object.entries(queryOptions)) {
      if (key.toLowerCase() !== 'content-type' && value !== null && value !== undefined)
        url.searchParams.set(key, String(value));
    }
    url.searchParams.sort();
    if (context.postConcurrency > 1 || context.paced) pacedOrigins.add(url.origin);
    const verb = method.toUpperCase();
    if (!['GET', 'POST'].includes(verb)) throw new Error(`Unsupported HTTP method: ${verb}`);
    const canonicalBody =
      requestBody === null || requestBody === undefined ? null : canonicalJson(requestBody);
    const body = canonicalBody === null ? null : JSON.parse(canonicalBody);
    const key = cacheEnabled
      ? canonicalJson({
          method: verb,
          url: url.href,
          assembly: context.assembly,
          body: verb === 'POST' ? body : null,
        })
      : '';
    if (cacheEnabled) {
      const cached = await abortable(
        context.cacheManager ? context.cacheManager.get(key) : getCacheAsync(key),
        signal
      );
      if (cached !== null && cached !== undefined) return /** @type {T} */ (cached);
    }
    const axiosModule = require('axios');
    const axios = /** @type {import('axios').AxiosStatic} */ (
      /** @type {{default?: import('axios').AxiosStatic}} */ (/** @type {unknown} */ (axiosModule))
        .default || axiosModule
    );
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        if (pacedOrigins.has(url.origin))
          await scheduler.acquire(url.href, signal, started + context.deadlineMs);
        else await scheduler.waitIfPaused(url.href, signal, started + context.deadlineMs);
        /** @type {import('axios').AxiosRequestConfig} */
        const config = {
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          timeout: Math.min(
            context.timeoutMs,
            Math.max(1, context.deadlineMs - (Date.now() - started))
          ),
          signal,
          maxContentLength: context.maxResponseBytes,
          maxBodyLength: context.maxResponseBytes,
        };
        if (proxyConfig !== null) config.proxy = proxyConfig;
        if (debug.enabled) debug('HTTP %s attempt %d (%s)', verb, attempt + 1, context.assembly);
        const response = await abortable(
          verb === 'POST' ? axios.post(url.href, body, config) : axios.get(url.href, config),
          signal
        );
        scheduler.observe(url.href, response.headers || {});
        // A string is unparsed text, such as an HTML maintenance page served with status 200.
        if (cacheEnabled && response.data && typeof response.data === 'object') {
          try {
            const writePromise = context.cacheManager
              ? context.cacheManager.set(key, response.data)
              : Promise.resolve(setCache(key, response.data));
            await abortable(writePromise, signal);
          } catch (cacheError) {
            debug(
              'Cache write failed or timed out (response preserved): %s',
              cacheError instanceof Error ? cacheError.message : String(cacheError)
            );
          }
        }
        return /** @type {T} */ (response.data);
      } catch (error) {
        signal.throwIfAborted();
        const failure = /** @type {import('axios').AxiosError} */ (error);
        const status = failure.response?.status;
        const headers = failure.response?.headers || {};
        if (
          pacedOrigins.has(url.origin) ||
          status === 429 ||
          (status === 503 && headers['retry-after'] !== undefined)
        )
          scheduler.observe(url.href, headers);
        // axios reports a cut body with the 200 response attached; the code or message depends
        // on compression, and ERR_BAD_RESPONSE alone would also match the size limit.
        const bodyCut =
          status === 200 &&
          (failure.code === 'ECONNRESET' || failure.message === 'stream has been aborted');
        const retryable =
          bodyCut ||
          (status
            ? apiConfig.requests.retry.retryableStatusCodes.includes(status)
            : ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ERR_NETWORK'].includes(
                failure.code || ''
              ));
        const isTimeout = !status && failure.code === 'ECONNABORTED';
        const maxAttemptsForError =
          isTimeout && context.maxTimeoutRetries !== undefined
            ? Math.min(context.maxRetries, context.maxTimeoutRetries)
            : context.maxRetries;
        if (!retryable || attempt >= maxAttemptsForError || axios.isCancel(error)) throw error;
        const retryAfter = parseRetryAfter(headers['retry-after']);
        const rawBackoff = apiConfig.requests.retry.baseDelayMs * 2 ** attempt;
        const jitterRatio = apiConfig.requests.retry.jitterRatio ?? 0;
        const jitteredBackoff =
          jitterRatio > 0
            ? Math.max(1, Math.round(rawBackoff * (1 + (Math.random() * 2 - 1) * jitterRatio)))
            : rawBackoff;
        // The client cap applies only to exponential backoff. A server cooldown
        // is a minimum wait, including fractional seconds returned by Ensembl.
        const waitMs = Math.max(
          Math.min(context.maxRetryDelayMs, jitteredBackoff),
          retryAfter || 0
        );
        if (waitMs >= context.deadlineMs - (Date.now() - started)) {
          throw new Error('Request deadline cannot accommodate retry delay', { cause: error });
        }
        await delay(waitMs, signal);
      }
    }
  } finally {
    clearTimeout(timer);
    context.signal?.removeEventListener('abort', cancel);
  }
}
function resetOriginScheduler() {
  scheduler.reset();
  pacedOrigins.clear();
}
module.exports = { fetchApi, parseProxyConfig, resolveRequestOptions, resetOriginScheduler };
