'use strict';
const apiConfig = require('../config/apiConfig.json');
const { fetchApi } = require('./apiHelper');
const { getBaseUrl } = require('./configHelper');
const { orderedChunks, upstreamErrorMessage, chunkRequestOptions } = require('./api/orderedChunks');
/** @typedef {{chr: string, pos: number, ref: string, alt: string}} ParsedVariant */
/** @typedef {{seq_region_name: string, start: number, end: number, strand?: number, assembly?: string}} Region */
/** @typedef {{original?: Region, mapped: Region}} Mapping */
/** @typedef {{original: ParsedVariant, originalVariant: string, mapped: Region, strand: 1 | -1, ref: string, alt: string, targetRegion: string}} ValidatedMapping */
/** @typedef {import('./apiHelper').RequestOptions} RequestOptions */
/** @typedef {import('./apiHelper').ProxyConfig} ProxyConfig */

const SAFE_CONTIG = /^[A-Za-z0-9._*]+$/;
const SAFE_REGION = /^([A-Za-z0-9._*]+):(\d+(?:-\d+)?(?::-?1)?)$/;
const SAFE_SEQ_REGION = /^([A-Za-z0-9._*]+):(\d+)\.\.(\d+):(-?1)$/;

/** Map a complete GRCh37 region with an immutable source assembly context.
 * @param {string} region @param {boolean} [cacheEnabled] @param {RequestOptions} [requestOptions]
 * @param {ProxyConfig} [proxyConfig]
 * @returns {Promise<{mappings: Mapping[]}>}
 */
async function liftOverCoordinates(
  region,
  cacheEnabled = false,
  requestOptions = {},
  proxyConfig = null
) {
  const match = typeof region === 'string' ? SAFE_REGION.exec(region.trim()) : null;
  if (!match || match[1].includes('..'))
    throw new Error(`Invalid liftover region "${String(region)}"`);
  const safeRegion = `${encodeURIComponent(match[1])}:${match[2]}`;
  const endpoint = apiConfig.ensembl.endpoints.assemblyMap.replace(':region', safeRegion);
  return fetchApi(endpoint, {}, cacheEnabled, 'GET', null, proxyConfig, {
    ...requestOptions,
    assembly: 'GRCh37',
    baseUrl: requestOptions.baseUrl || getBaseUrl('GRCh37'),
  });
}

/** Parse explicit small variant alleles; symbolic/spanning alleles require other mapping semantics.
 * @param {string} variant @returns {ParsedVariant | null}
 */
function parseVcfVariant(variant) {
  if (typeof variant !== 'string') return null;
  const trimmed = variant.trim();
  const match =
    /^(?:chr)?([A-Za-z0-9._*]+)[:-](\d+)[:-]([ACGTN]+)[:-]([ACGTN]+)$/i.exec(trimmed) ||
    /^(?:chr)?([A-Za-z0-9._*]+):(\d+)(?:\s+|:)([ACGTN]+)>([ACGTN]+)$/i.exec(trimmed);
  if (
    !match ||
    match[1].includes('..') ||
    !Number.isSafeInteger(Number(match[2])) ||
    Number(match[2]) < 1
  )
    return null;
  return {
    chr: match[1],
    pos: Number(match[2]),
    ref: match[3].toUpperCase(),
    alt: match[4].toUpperCase(),
  };
}
/** @param {ParsedVariant} variant */
function constructRegionString(variant) {
  return `${variant.chr}:${variant.pos}-${variant.pos + variant.ref.length - 1}`;
}
/** @param {string} allele */
function reverseComplement(allele) {
  /** @type {Record<string, string>} */
  const complement = { A: 'T', T: 'A', C: 'G', G: 'C', N: 'N' };
  return [...allele]
    .reverse()
    .map((base) => complement[base])
    .join('');
}

/** @param {string} chr @param {number} start @param {number} end
 * @param {boolean} [cacheEnabled] @param {RequestOptions} [context]
 * @param {ProxyConfig} [proxyConfig] @returns {Promise<string>}
 */
async function referenceSequence(
  chr,
  start,
  end,
  cacheEnabled = false,
  context = {},
  proxyConfig = null
) {
  if (!SAFE_CONTIG.test(chr) || chr.includes('..'))
    throw new Error(`Invalid target contig "${chr}"`);
  if (start < 1 || end < start)
    throw new Error('Cannot anchor lifted variant before chromosome start');
  const region = `${encodeURIComponent(chr)}:${start}..${end}:1`;
  const endpoint = apiConfig.ensembl.endpoints.sequenceRegion.replace(':region', region);
  /** @type {{seq?: string}} */
  const response = await fetchApi(
    endpoint,
    { coord_system_version: 'GRCh38' },
    cacheEnabled,
    'GET',
    null,
    proxyConfig,
    { ...context, assembly: 'GRCh38', baseUrl: context.baseUrl || getBaseUrl('GRCh38') }
  );
  const sequence = response.seq?.toUpperCase();
  if (!sequence || sequence.length !== end - start + 1 || !/^[ACGTN]+$/.test(sequence)) {
    throw new Error('Target reference sequence unavailable or incomplete');
  }
  return sequence;
}

/** Fetch GRCh38 reference sequences in batched POST /sequence/region/human chunks (up to 50/POST)
 * with adaptive bisection on HTTP 400 and ECONNABORTED timeouts.
 * @param {string[]} regions Region strings in `chr:start..end:1` format.
 * @param {boolean} [cacheEnabled] @param {RequestOptions} [context]
 * @param {ProxyConfig} [proxyConfig]
 * @returns {Promise<Map<string, {seq?: string, error?: string}>>}
 */
async function referenceSequencesBatch(
  regions,
  cacheEnabled = false,
  context = {},
  proxyConfig = null
) {
  /** @type {Map<string, {seq?: string, error?: string}>} */
  const results = new Map();
  /** @type {string[]} */
  const unique = [];
  /** @type {Map<string, number>} */
  const expectedLengths = new Map();
  for (const region of regions) {
    if (expectedLengths.has(region) || results.has(region)) continue;
    const match = typeof region === 'string' ? SAFE_SEQ_REGION.exec(region) : null;
    if (!match || match[1].includes('..')) {
      results.set(region, { error: `Invalid target sequence region "${String(region)}"` });
      continue;
    }
    const start = Number(match[2]);
    const end = Number(match[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      results.set(region, { error: 'Cannot anchor lifted variant before chromosome start' });
      continue;
    }
    expectedLengths.set(region, end - start + 1);
    unique.push(region);
  }
  if (!unique.length) return results;

  const chunkSize = apiConfig.ensembl.sequencePostChunkSize;
  const endpoint = apiConfig.ensembl.endpoints.sequencePost;
  const entries = await orderedChunks(
    unique,
    async (chunk, _index, signal) => {
      const response = await fetchApi(
        endpoint,
        { coord_system_version: 'GRCh38' },
        cacheEnabled,
        'POST',
        { regions: chunk },
        proxyConfig,
        {
          ...chunkRequestOptions(context, chunk.length, signal),
          assembly: 'GRCh38',
          baseUrl: context.baseUrl || getBaseUrl('GRCh38'),
        }
      );
      if (
        !Array.isArray(response) ||
        response.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))
      )
        throw new Error('Sequence batch response must be an array of objects');
      /** @type {Map<string, {query?: string, seq?: string, error?: string}>} */
      const byQuery = new Map();
      let allHaveQuery = true;
      for (const item of response) {
        const record = /** @type {{query?: string, seq?: string, error?: string}} */ (item);
        if (typeof record.query === 'string') byQuery.set(record.query, record);
        else allHaveQuery = false;
      }
      return chunk.map((region, idx) => {
        const matched = byQuery.get(region) || (!allHaveQuery ? response[idx] : undefined);
        if (!matched) return { query: region, error: 'Target reference sequence unavailable' };
        if (typeof matched.error === 'string') return { query: region, error: matched.error };
        const seq = typeof matched.seq === 'string' ? matched.seq.toUpperCase() : '';
        if (!seq || seq.length !== expectedLengths.get(region) || !/^[ACGTN]+$/.test(seq)) {
          return { query: region, error: 'Target reference sequence unavailable or incomplete' };
        }
        return { query: region, seq };
      });
    },
    {
      chunkSize,
      concurrency: context.postConcurrency,
      signal: context.signal,
      bisect: true,
      onItemError: (region, error) => ({ query: region, error: upstreamErrorMessage(error) }),
    }
  );
  for (const entry of entries) {
    if (entry.query)
      results.set(entry.query, entry.seq ? { seq: entry.seq } : { error: entry.error });
  }
  return results;
}

/** Validate a single Ensembl /map response for an explicit small variant.
 * @param {ParsedVariant} original @param {string} originalVariant
 * @param {{mappings?: Mapping[]}} response @returns {ValidatedMapping}
 */
function validateLiftoverMapping(original, originalVariant, response) {
  if (!Array.isArray(response.mappings) || response.mappings.length === 0)
    throw new Error('No liftover mapping found');
  if (response.mappings.length !== 1) throw new Error('Ambiguous liftover mapping');
  const mapping = response.mappings[0];
  const mapped = mapping.mapped;
  if (
    !mapped ||
    !mapping.original ||
    mapping.original.start !== original.pos ||
    mapping.original.end !== original.pos + original.ref.length - 1 ||
    mapping.original.seq_region_name.replace(/^chr/i, '') !== original.chr ||
    mapped.end - mapped.start + 1 !== original.ref.length ||
    !Number.isSafeInteger(mapped.start) ||
    mapped.start < 1 ||
    ![1, -1].includes(mapped.strand ?? 0) ||
    (mapping.original.strand !== undefined && mapping.original.strand !== 1)
  ) {
    throw new Error('Incomplete or discontinuous liftover reference span');
  }
  if (mapped.assembly && mapped.assembly !== 'GRCh38')
    throw new Error('Unexpected target assembly');
  if (!SAFE_CONTIG.test(mapped.seq_region_name) || mapped.seq_region_name.includes('..'))
    throw new Error(`Invalid target contig "${mapped.seq_region_name}"`);
  const strand = mapped.strand === -1 ? -1 : 1;
  const ref = strand === -1 ? reverseComplement(original.ref) : original.ref;
  const alt = strand === -1 ? reverseComplement(original.alt) : original.alt;
  const targetRegion = `${mapped.seq_region_name}:${mapped.start}..${mapped.end}:1`;
  return { original, originalVariant, mapped, strand, ref, alt, targetRegion };
}

/** Verify REF against fetched target sequence and left-normalize indels with 64bp windows.
 * @param {ValidatedMapping} validated @param {string} targetRef
 * @param {boolean} [cacheEnabled] @param {RequestOptions} [requestOptions]
 * @param {ProxyConfig} [proxyConfig]
 */
async function finalizeLiftedVariant(
  validated,
  targetRef,
  cacheEnabled = false,
  requestOptions = {},
  proxyConfig = null
) {
  const { original, originalVariant, mapped, strand } = validated;
  let { ref, alt } = validated;
  let pos = mapped.start;
  if (ref !== targetRef) throw new Error('Target reference mismatch after liftover');
  // Suffix trimming and left extension also reanchor reverse-strand indels.
  // Fetch a single anchor base first, then 64bp windows for homopolymers/repeats.
  let prefixStart = pos;
  let prefixSeq = '';
  let shifts = 0;
  while (ref.length !== alt.length && ref.at(-1) === alt.at(-1)) {
    if (++shifts > 1000) throw new Error('Liftover normalization exceeds 1000 bases');
    ref = ref.slice(0, -1);
    alt = alt.slice(0, -1);
    if (!ref || !alt) {
      const neededPos = pos - 1;
      if (neededPos < prefixStart) {
        const windowSize = shifts === 1 ? 1 : 64;
        const fetchStart = Math.max(1, neededPos - windowSize + 1);
        prefixSeq = await referenceSequence(
          mapped.seq_region_name,
          fetchStart,
          neededPos,
          cacheEnabled,
          requestOptions,
          proxyConfig
        );
        prefixStart = fetchStart;
      }
      const preceding = prefixSeq[neededPos - prefixStart];
      ref = preceding + ref;
      alt = preceding + alt;
      pos = neededPos;
    }
  }
  while (ref.length > 1 && alt.length > 1 && ref.at(-1) === alt.at(-1)) {
    ref = ref.slice(0, -1);
    alt = alt.slice(0, -1);
  }
  while (ref.length > 1 && alt.length > 1 && ref[0] === alt[0]) {
    ref = ref.slice(1);
    alt = alt.slice(1);
    pos++;
  }
  const liftedKey = `${mapped.seq_region_name}-${pos}-${ref}-${alt}`;
  const originalKey = `${original.chr}-${original.pos}-${original.ref}-${original.alt}`;
  return {
    variant: liftedKey,
    originalVariant,
    originalKey,
    liftedKey,
    sourceAssembly: 'GRCh37',
    targetAssembly: 'GRCh38',
    strand,
  };
}

/** Validate complete, unambiguous mapping; orient alleles, validate REF and normalize indels.
 * @param {string} variant @param {boolean} [cacheEnabled] @param {RequestOptions} [requestOptions]
 * @param {ProxyConfig} [proxyConfig]
 */
async function liftOverVariant(
  variant,
  cacheEnabled = false,
  requestOptions = {},
  proxyConfig = null
) {
  const original = parseVcfVariant(variant);
  if (!original)
    throw new Error('Liftover requires an explicit small variant with a positive position');
  const response = await liftOverCoordinates(
    constructRegionString(original),
    cacheEnabled,
    requestOptions,
    proxyConfig
  );
  const validated = validateLiftoverMapping(original, variant, response);
  const targetRef = await referenceSequence(
    validated.mapped.seq_region_name,
    validated.mapped.start,
    validated.mapped.end,
    cacheEnabled,
    requestOptions,
    proxyConfig
  );
  return finalizeLiftedVariant(validated, targetRef, cacheEnabled, requestOptions, proxyConfig);
}

module.exports = {
  liftOverCoordinates,
  parseVcfVariant,
  constructRegionString,
  referenceSequence,
  referenceSequencesBatch,
  validateLiftoverMapping,
  finalizeLiftedVariant,
  liftOverVariant,
};
