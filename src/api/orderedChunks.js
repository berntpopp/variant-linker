'use strict';
const { abortable } = require('./requestContext');
const apiConfig = require('../../config/apiConfig.json');

/** Return true only for batch-splittable failures: HTTP 400 (poison-pill bad item)
 * or ECONNABORTED (chunk timeout). Fatal/auth/not-found/offline/5xx/429/abort errors never bisect.
 * @param {unknown} error @returns {boolean}
 */
function isBisectableError(error) {
  if (!error || typeof error !== 'object') return false;
  const err = /** @type {{code?: string, name?: string, response?: {status?: number}}} */ (error);
  if (err.name === 'AbortError' || err.code === 'ERR_CANCELED') return false;
  const status = err.response?.status;
  if (status !== undefined) return status === 400;
  return err.code === 'ECONNABORTED';
}

/** Extract a concise upstream error message from an Axios/Ensembl error payload.
 * @param {unknown} error @returns {string}
 */
function upstreamErrorMessage(error) {
  if (error && typeof error === 'object') {
    const data = /** @type {{response?: {data?: unknown}}} */ (error).response?.data;
    if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string')
      return data.error;
    if (error instanceof Error && error.message) return error.message;
  }
  return String(error);
}

/** Ordered bounded workers for Ensembl POST endpoints (maximum 200 inputs).
 * Scheduling stops on the first non-bisectable failure; siblings receive its abort reason.
 * When `bisect` is enabled, HTTP 400 and ECONNABORTED chunk failures divide-and-conquer
 * to isolate bad inputs while preserving exact input order.
 * @template Input, Output
 * @param {Input[]} inputs
 * @param {(chunk: Input[], index: number, signal: AbortSignal) => Promise<Output[]>} run
 * @param {{
 *   chunkSize?: number,
 *   concurrency?: number,
 *   signal?: AbortSignal,
 *   bisect?: boolean,
 *   maxBisectDepth?: number,
 *   onItemError?: (item: Input, error: unknown) => Output,
 * }} [options]
 * @returns {Promise<Output[]>}
 */
async function orderedChunks(inputs, run, options = {}) {
  const maxSize = apiConfig.ensembl.maxPostSize;
  const maxConcurrency = apiConfig.requests.maxPostConcurrency;
  if (!Number.isSafeInteger(maxSize) || maxSize < 1)
    throw new Error('maxPostSize must be a positive integer');
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)
    throw new Error('maxPostConcurrency must be a positive integer');
  const size = options.chunkSize ?? maxSize;
  const concurrency = options.concurrency ?? apiConfig.requests.postConcurrency;
  if (!Number.isInteger(size) || size < 1 || size > maxSize)
    throw new Error(`chunkSize must be an integer between 1 and ${maxSize}`);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > maxConcurrency)
    throw new Error(`concurrency must be an integer between 1 and ${maxConcurrency}`);
  const bisectEnabled = Boolean(options.bisect) && apiConfig.requests.bisect?.enabled !== false;
  const maxBisectDepth = options.maxBisectDepth ?? apiConfig.requests.bisect?.maxDepth ?? 8;
  if (!Number.isSafeInteger(maxBisectDepth) || maxBisectDepth < 0)
    throw new Error('maxBisectDepth must be a nonnegative integer');
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(options.signal?.reason || new Error('Request cancelled'));
  options.signal?.addEventListener('abort', cancel, { once: true });
  const count = Math.ceil(inputs.length / size);
  /** @type {Output[][]} */
  const results = new Array(count);
  let next = 0;

  /** @param {Input[]} chunk @param {number} index @param {number} depth @returns {Promise<Output[]>} */
  async function executeChunk(chunk, index, depth) {
    controller.signal.throwIfAborted();
    try {
      return await abortable(run(chunk, index, controller.signal), controller.signal);
    } catch (error) {
      if (!bisectEnabled || controller.signal.aborted || !isBisectableError(error)) throw error;
      if (chunk.length > 1 && depth < maxBisectDepth) {
        const mid = Math.ceil(chunk.length / 2);
        const left = await executeChunk(chunk.slice(0, mid), index, depth + 1);
        const right = await executeChunk(chunk.slice(mid), index, depth + 1);
        return [...left, ...right];
      }
      if (chunk.length === 1 && options.onItemError) {
        return [options.onItemError(chunk[0], error)];
      }
      throw error;
    }
  }

  async function worker() {
    try {
      while (next < count) {
        controller.signal.throwIfAborted();
        const index = next++;
        results[index] = await executeChunk(
          inputs.slice(index * size, (index + 1) * size),
          index,
          0
        );
      }
    } catch (error) {
      if (!controller.signal.aborted) controller.abort(error);
      throw error;
    }
  }
  try {
    await Promise.allSettled(Array.from({ length: Math.min(concurrency, count) }, worker));
    controller.signal.throwIfAborted();
    return results.flat();
  } finally {
    options.signal?.removeEventListener('abort', cancel);
  }
}

/** Build per-chunk request options: cap timeout retries on multi-item bisectable chunks so
 * ECONNABORTED triggers bisection before deadlineMs, while keeping 429/5xx and single-item retries.
 * @param {import('./requestContext').RequestOptions} requestOptions
 * @param {number} chunkLength
 * @param {AbortSignal} signal
 * @returns {import('./requestContext').RequestOptions}
 */
function chunkRequestOptions(requestOptions, chunkLength, signal) {
  if (
    chunkLength > 1 &&
    apiConfig.requests.bisect?.enabled !== false &&
    requestOptions.maxTimeoutRetries === undefined
  ) {
    const timeoutRetries = apiConfig.requests.bisect?.timeoutRetries;
    if (timeoutRetries !== undefined) {
      return { ...requestOptions, signal, maxTimeoutRetries: timeoutRetries };
    }
  }
  return { ...requestOptions, signal };
}

module.exports = { orderedChunks, isBisectableError, upstreamErrorMessage, chunkRequestOptions };
