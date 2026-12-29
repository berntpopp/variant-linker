'use strict';
const IntervalTree = require('node-interval-tree').default;
/** @typedef {{beds?:Array<{source:string,regions:import('../dataTypes').BedRegion[]}>,geneLists?:Array<{source:string,genes:import('../dataTypes').GeneRecord[]}>,jsonGenes?:Array<{source:string,genes:import('../dataTypes').GeneRecord[]}>}} FeatureSources */

const NON_NEGATIVE_INT = /^\d+$/;
const RESERVED_GENE_FIELDS = new Set(['identifier', 'source']);

/** Cross-platform basename without node:path or path-browserify.
 * @param {string} filePath @returns {string}
 */
function basename(filePath) {
  return (
    String(filePath)
      .replace(/[/\\]+$/, '')
      .split(/[/\\]/)
      .pop() || ''
  );
}

/** Strip any chr prefix and name the mitochondrion MT, as VEP does.
 * @param {unknown} name @returns {string}
 */
function normalizeChrom(name) {
  return String(name).replace(/^chr/i, '').replace(/^M$/i, 'MT');
}

/** Parse BED text; coordinates remain zero-based half-open until tree construction.
 * @param {string} text @param {string} [source] @returns {import('../dataTypes').BedRegion[]}
 */
function parseBedText(text, source = 'BED data') {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line && !line.startsWith('#') && !line.startsWith('track') && !line.startsWith('browser')
    );
  const regions = [];
  for (const [index, line] of lines.entries()) {
    const columns = line.split(line.includes('\t') ? '\t' : /\s+/);
    if (columns.length < 3) continue;
    const chrom = columns[0].replace(/^chr/i, '');
    if (!NON_NEGATIVE_INT.test(columns[1]) || !NON_NEGATIVE_INT.test(columns[2])) continue;
    const start = Number(columns[1]),
      end = Number(columns[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) continue;
    const rawScore = columns[4];
    const parsedScore = rawScore && rawScore !== '.' ? Number(rawScore) : null;
    regions.push({
      chrom,
      start,
      end,
      name: columns[3] || `region_${index + 1}`,
      score: parsedScore !== null && Number.isFinite(parsedScore) ? parsedScore : null,
      strand: columns[5] || null,
    });
  }
  const skipped = lines.length - regions.length;
  if (skipped > 0) console.warn(`Skipped ${skipped} malformed BED line(s) in ${source}`);
  return regions;
}

/** @param {string} text @param {string} [source] @returns {import('../dataTypes').GeneRecord[]} */
function parseGeneListText(text, source = 'genes') {
  return text.split('\n').flatMap((line, index) => {
    const identifier = line.trim();
    return identifier && !identifier.startsWith('#')
      ? [{ identifier, source: basename(source), line: index + 1 }]
      : [];
  });
}

/** @param {unknown} data @param {import('../dataTypes').GeneMapping} mapping @param {string} [source]
 * @returns {import('../dataTypes').GeneRecord[]} */
function parseJsonGenesData(data, mapping, source = 'genes.json') {
  if (!mapping || !mapping.identifier)
    throw new Error('JSON gene mapping must include "identifier" field');
  if (!data || typeof data !== 'object')
    throw new Error('JSON gene data must be an array or object');
  const items = Array.isArray(data) ? data : Object.values(data);
  /** @type {import('../dataTypes').GeneRecord[]} */
  const genes = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const record = /** @type {Record<string,unknown>} */ (item);
    const identifier = record[mapping.identifier];
    if (!identifier) continue;
    /** @type {import('../dataTypes').GeneRecord} */
    const gene = { identifier: String(identifier), source: basename(source) };
    if (Array.isArray(mapping.dataFields)) {
      for (const field of mapping.dataFields) {
        if (!RESERVED_GENE_FIELDS.has(field) && record[field] !== undefined)
          Object.defineProperty(gene, field, {
            value: record[field],
            enumerable: true,
            writable: true,
            configurable: true,
          });
      }
    }
    genes.push(gene);
  }
  return genes;
}

/** Build interval trees and gene provenance for file or browser data.
 * @param {FeatureSources} [sources] @returns {import('../dataTypes').Features}
 */
function buildFeatures(sources = {}) {
  /** @type {import('../dataTypes').Features['featuresByChrom']} */
  const featuresByChrom = Object.create(null);
  /** @type {import('../dataTypes').Features['geneSets']} */
  const geneSets = new Map();
  for (const { source, regions } of sources.beds || []) {
    for (const region of regions) {
      const chrom = normalizeChrom(region.chrom);
      featuresByChrom[chrom] ||= new IntervalTree();
      const data = {
        low: region.start + 1,
        high: region.end,
        name: region.name,
        source,
        score: region.score,
        strand: region.strand,
      };
      featuresByChrom[chrom].insert(data.low, data.high, data);
    }
  }
  for (const [type, files] of /** @type {const} */ ([
    ['gene_list', sources.geneLists || []],
    ['json_genes', sources.jsonGenes || []],
  ])) {
    for (const { source, genes } of files) {
      for (const gene of genes) {
        if (!geneSets.has(gene.identifier)) geneSets.set(gene.identifier, []);
        const extra =
          type === 'json_genes'
            ? Object.fromEntries(
                Object.entries(gene).filter(([key]) => key !== 'identifier' && key !== 'source')
              )
            : {};
        geneSets.get(gene.identifier)?.push({ ...extra, source, type });
      }
    }
  }
  return { featuresByChrom, geneSets };
}
module.exports = {
  basename,
  normalizeChrom,
  parseBedText,
  parseGeneListText,
  parseJsonGenesData,
  buildFeatures,
};
