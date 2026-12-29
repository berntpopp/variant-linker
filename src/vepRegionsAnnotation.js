'use strict';
const { fetchApi } = require('./apiHelper');
const apiConfig = require('../config/apiConfig.json');
const { upstreamErrorMessage } = require('./api/orderedChunks');
const { cachedPostBatch, classifyVepWireFormat } = require('./api/cachedPostBatch');

/** Request region annotations in bounded chunks, optionally using two workers.
 * Bisects HTTP 400 and ECONNABORTED chunk failures to isolate invalid inputs without losing valid ones.
 * @param {string[]} variants
 * @param {import('./apiHelper').QueryOptions} [options]
 * @param {boolean} [cacheEnabled]
 * @param {import('./apiHelper').ProxyConfig} [proxyConfig]
 * @param {import('./apiHelper').RequestOptions} [requestOptions]
 * @returns {Promise<import('./dataTypes').Annotation[]>}
 */
async function vepRegionsAnnotation(
  variants,
  options = {},
  cacheEnabled = false,
  proxyConfig = null,
  requestOptions = {}
) {
  return cachedPostBatch({
    items: variants,
    endpoint: apiConfig.ensembl.endpoints.vepRegions,
    species: 'homo_sapiens',
    queryOptions: options,
    bodyKey: 'variants',
    chunkSize: apiConfig.ensembl.vepPostChunkSize,
    cacheEnabled,
    proxyConfig,
    requestOptions,
    isRecoder: false,
    classifyWireFormat: classifyVepWireFormat,
    fetchApi,
    validateResponse: (response) => {
      if (
        !Array.isArray(response) ||
        response.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))
      )
        throw new Error('VEP response must be an array of annotation objects');
      return /** @type {import('./dataTypes').Annotation[]} */ (response);
    },
    onItemError: (input, error) => ({
      input,
      error: upstreamErrorMessage(error),
      transcript_consequences: [],
    }),
  });
}
module.exports = vepRegionsAnnotation;
