'use strict';
const { fetchApi } = require('./apiHelper');
const apiConfig = require('../config/apiConfig.json');
const { upstreamErrorMessage } = require('./api/orderedChunks');
const { cachedPostBatch, classifyRecoderWireFormat } = require('./api/cachedPostBatch');

/** Request recoder results without writing diagnostics to stdout.
 * Bisects HTTP 400 and ECONNABORTED chunk failures so valid identifiers succeed and bad ones
 * return explicit per-input errors (allowing RefSeq transcript-version fallback downstream).
 * @param {string[]} variants
 * @param {import('./apiHelper').QueryOptions} [options]
 * @param {boolean} [cacheEnabled]
 * @param {import('./apiHelper').ProxyConfig} [proxyConfig]
 * @param {import('./apiHelper').RequestOptions} [requestOptions]
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function variantRecoderPost(
  variants,
  options = {},
  cacheEnabled = false,
  proxyConfig = null,
  requestOptions = {}
) {
  if (!Array.isArray(variants) || variants.length === 0)
    throw new Error('Variants must be provided as a non-empty array');
  /** @type {import('./apiHelper').QueryOptions} */
  const query = { vcf_string: '1', fields: 'vcf_string', ...options };
  if (query.fields === null || query.fields === '') delete query.fields;
  const species = String(query.species || 'homo_sapiens');
  if (!/^[a-z0-9_]+$/i.test(species))
    throw new Error(
      'Recoder species must be a name or alias containing letters, numbers or underscores'
    );
  delete query.species;
  return cachedPostBatch({
    items: variants,
    endpoint: `${apiConfig.ensembl.endpoints.variantRecoderBase}/${species}`,
    species,
    queryOptions: query,
    bodyKey: 'ids',
    chunkSize: apiConfig.ensembl.recoderPostChunkSize,
    cacheEnabled,
    proxyConfig,
    requestOptions,
    isRecoder: true,
    classifyWireFormat: classifyRecoderWireFormat,
    fetchApi,
    validateResponse: (response) => {
      if (
        !Array.isArray(response) ||
        response.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))
      )
        throw new Error('Variant Recoder response must be an array of objects');
      return response;
    },
    onItemError: (input, error) => ({
      input,
      error: upstreamErrorMessage(error),
    }),
  });
}
module.exports = variantRecoderPost;
