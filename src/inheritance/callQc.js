'use strict';

/**
 * @fileoverview Additive lazy FORMAT quality-control warnings for deduced de novo calls.
 * Parses FORMAT and trio sample tokens directly from FormatterEntry.originalLine only when
 * prioritizedPattern is 'de_novo' or 'de_novo_candidate'. Never mutates GT or downgrades
 * inheritance patterns.
 * @module callQc
 */

const defaultThresholds = require('../../config/inheritanceQc.json');
const { isHet, parseGenotype, projectGenotype } = require('./genotypeUtils');
const { getChromosomeType, isMale } = require('./pedigreeUtils');

/**
 * @typedef {object} InheritanceQcThresholds
 * @property {number} minDepth
 * @property {number} minGq
 * @property {number} maxParentalAltReads
 * @property {number} maxParentalVaf
 * @property {number} minChildHetVaf
 * @property {number} maxChildHetVaf
 */

/**
 * @typedef {object} CallQcRecord
 * @property {string} [chrom]
 * @property {number} [pos]
 * @property {number} [altIndex]
 * @property {string} [originalLine]
 * @property {{CHROM?: string, POS?: number}} [originalRecord]
 * @property {Map<string, string>} [genotypes]
 * @property {Map<string, string>} [originalGenotypes]
 * @property {CallQcRecord[]} [records]
 */

/**
 * @typedef {object} TrioQcContext
 * @property {string[]} samples
 * @property {string|null} childId
 * @property {string|null} motherId
 * @property {string|null} fatherId
 * @property {'autosomal'|'X'|'Y'|'MT'} chromType
 * @property {boolean} isChildMale
 */

const DE_NOVO_PATTERNS = new Set(['de_novo', 'de_novo_candidate']);
const NON_NEG_NUM_RE = /^\d+(?:\.\d+)?$/;

/**
 * @param {string|undefined} token
 * @returns {number|null}
 */
function parseNonNegNumber(token) {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!trimmed || trimmed === '.' || !NON_NEG_NUM_RE.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Parse VCF AD (Number=R: REF,ALT1,ALT2,...) for a 1-based altIndex.
 * Computes VAF strictly as AD[altIndex] / sum(AD), guarding sum(AD) === 0.
 *
 * @param {string|undefined} adToken
 * @param {number|undefined} altIndex
 * @returns {{altReads: number|null, vaf: number|null}}
 */
function parseTargetAd(adToken, altIndex) {
  if (
    typeof adToken !== 'string' ||
    !Number.isInteger(altIndex) ||
    /** @type {number} */ (altIndex) < 1
  ) {
    return { altReads: null, vaf: null };
  }
  const trimmed = adToken.trim();
  if (!trimmed || trimmed === '.') return { altReads: null, vaf: null };
  const parts = trimmed.split(',');
  const idx = /** @type {number} */ (altIndex);
  if (idx >= parts.length) return { altReads: null, vaf: null };

  const altReads = parseNonNegNumber(parts[idx]);
  if (altReads === null) return { altReads: null, vaf: null };

  let totalAd = 0;
  for (let i = 0; i < parts.length; i++) {
    const count = parseNonNegNumber(parts[i]);
    if (count === null) return { altReads, vaf: null };
    totalAd += count;
  }
  return { altReads, vaf: totalAd === 0 ? null : altReads / totalAd };
}

/**
 * @param {Partial<InheritanceQcThresholds>|undefined} overrides
 * @returns {InheritanceQcThresholds}
 */
function resolveThresholds(overrides) {
  const merged = { ...defaultThresholds, ...(overrides || {}) };
  return {
    minDepth: Number.isFinite(merged.minDepth) ? merged.minDepth : defaultThresholds.minDepth,
    minGq: Number.isFinite(merged.minGq) ? merged.minGq : defaultThresholds.minGq,
    maxParentalAltReads: Number.isFinite(merged.maxParentalAltReads)
      ? merged.maxParentalAltReads
      : defaultThresholds.maxParentalAltReads,
    maxParentalVaf: Number.isFinite(merged.maxParentalVaf)
      ? merged.maxParentalVaf
      : defaultThresholds.maxParentalVaf,
    minChildHetVaf: Number.isFinite(merged.minChildHetVaf)
      ? merged.minChildHetVaf
      : defaultThresholds.minChildHetVaf,
    maxChildHetVaf: Number.isFinite(merged.maxChildHetVaf)
      ? merged.maxChildHetVaf
      : defaultThresholds.maxChildHetVaf,
  };
}

/**
 * @param {string[]|undefined} samples
 * @param {string[]|undefined} vcfHeaderLines
 * @param {CallQcRecord|undefined} fallbackEntry
 * @returns {string[]}
 */
function resolveSampleOrder(samples, vcfHeaderLines, fallbackEntry) {
  if (Array.isArray(samples) && samples.length > 0) return samples;
  if (Array.isArray(vcfHeaderLines)) {
    const headerLine = vcfHeaderLines.find((line) => line.startsWith('#CHROM'));
    if (headerLine) return headerLine.split('\t').slice(9);
  }
  const map = fallbackEntry?.originalGenotypes || fallbackEntry?.genotypes;
  return map instanceof Map ? Array.from(map.keys()) : [];
}

/**
 * Resolve child (index), mother, and father sample IDs consistent with inheritanceAnalyzer.
 *
 * @param {string[]} samples
 * @param {import('../dataTypes').Pedigree|null|undefined} pedigreeData
 * @param {import('../dataTypes').SampleMap|null|undefined} sampleMap
 * @returns {{childId: string|null, motherId: string|null, fatherId: string|null}}
 */
function resolveTrioSamples(samples, pedigreeData, sampleMap) {
  let childId = sampleMap?.index || sampleMap?.proband || null;
  if (pedigreeData && pedigreeData.size > 0 && (!childId || !pedigreeData.has(childId))) {
    const sampleSet = new Set(samples);
    const affected = [...pedigreeData]
      .filter(([, member]) => Number(member.affectedStatus) === 2)
      .map(([id]) => id);
    childId = affected.find((id) => sampleSet.has(id)) || affected[0] || childId;
  }
  if (!childId && samples.length > 0) childId = samples[0];

  let motherId = null;
  let fatherId = null;
  if (pedigreeData && childId && pedigreeData.has(childId)) {
    const member = pedigreeData.get(childId);
    if (member?.motherId && member.motherId !== '0') motherId = member.motherId;
    if (member?.fatherId && member.fatherId !== '0') fatherId = member.fatherId;
  }
  if (!motherId && sampleMap?.mother) motherId = sampleMap.mother;
  if (!fatherId && sampleMap?.father) fatherId = sampleMap.father;

  return { childId, motherId, fatherId };
}

/**
 * @param {string[]} columns
 * @param {number} sampleIndex
 * @param {{gtIdx: number, dpIdx: number, gqIdx: number, adIdx: number}} fieldIdx
 * @param {number|undefined} altIndex
 * @returns {{rawGt: string|undefined, dp: number|null, gq: number|null, altReads: number|null, vaf: number|null}|null}
 */
function parseSampleMetrics(columns, sampleIndex, fieldIdx, altIndex) {
  if (sampleIndex < 0) return null;
  const colIdx = 9 + sampleIndex;
  if (colIdx >= columns.length) return null;
  const raw = columns[colIdx];
  if (!raw || raw === '.') return null;
  const parts = raw.split(':');
  const rawGt = fieldIdx.gtIdx >= 0 ? parts[fieldIdx.gtIdx] : undefined;
  const dp = fieldIdx.dpIdx >= 0 ? parseNonNegNumber(parts[fieldIdx.dpIdx]) : null;
  const gq = fieldIdx.gqIdx >= 0 ? parseNonNegNumber(parts[fieldIdx.gqIdx]) : null;
  const { altReads, vaf } =
    fieldIdx.adIdx >= 0
      ? parseTargetAd(parts[fieldIdx.adIdx], altIndex)
      : { altReads: null, vaf: null };
  return { rawGt, dp, gq, altReads, vaf };
}

/**
 * @param {CallQcRecord} record
 * @param {TrioQcContext} context
 * @param {InheritanceQcThresholds} thresholds
 * @param {Set<string>} warnings
 */
function evaluateSingleRecord(record, context, thresholds, warnings) {
  const originalLine = record.originalLine;
  if (typeof originalLine !== 'string' || !originalLine) return;
  const columns = originalLine.split('\t');
  if (columns.length < 10) return;

  const formatTokens = columns[8].split(':');
  const fieldIdx = {
    gtIdx: formatTokens.indexOf('GT'),
    dpIdx: formatTokens.indexOf('DP'),
    gqIdx: formatTokens.indexOf('GQ'),
    adIdx: formatTokens.indexOf('AD'),
  };
  if (fieldIdx.dpIdx < 0 && fieldIdx.gqIdx < 0 && fieldIdx.adIdx < 0) return;

  const altIndex = record.altIndex ?? 1;
  const childIdx = context.childId ? context.samples.indexOf(context.childId) : -1;
  const childMetrics = parseSampleMetrics(columns, childIdx, fieldIdx, altIndex);

  const projectedChildGt =
    childMetrics?.rawGt && Number.isInteger(altIndex) && altIndex >= 1
      ? projectGenotype(childMetrics.rawGt, altIndex)
      : context.childId
        ? record.genotypes?.get(context.childId)
        : undefined;

  if (childMetrics) {
    if (childMetrics.dp !== null && childMetrics.dp < thresholds.minDepth) {
      warnings.add('low_child_dp');
    }
    if (childMetrics.gq !== null && childMetrics.gq < thresholds.minGq) {
      warnings.add('low_child_gq');
    }
    if (projectedChildGt && isHet(projectedChildGt) && childMetrics.vaf !== null) {
      if (
        childMetrics.vaf < thresholds.minChildHetVaf ||
        childMetrics.vaf > thresholds.maxChildHetVaf
      ) {
        warnings.add('skewed_child_vaf');
      }
    }
  }

  const isHaploidChild = Boolean(
    projectedChildGt && parseGenotype(projectedChildGt).alleles.length === 1
  );
  const checkMother = Boolean(context.motherId) && context.chromType !== 'Y';
  const checkFather =
    Boolean(context.fatherId) &&
    context.chromType !== 'MT' &&
    !(context.chromType === 'X' && (context.isChildMale || isHaploidChild));

  if (checkMother && context.motherId) {
    const motherMetrics = parseSampleMetrics(
      columns,
      context.samples.indexOf(context.motherId),
      fieldIdx,
      altIndex
    );
    if (motherMetrics) {
      if (motherMetrics.dp !== null && motherMetrics.dp < thresholds.minDepth) {
        warnings.add('low_mother_dp');
      }
      if (motherMetrics.gq !== null && motherMetrics.gq < thresholds.minGq) {
        warnings.add('low_mother_gq');
      }
      if (
        motherMetrics.altReads !== null &&
        motherMetrics.altReads > thresholds.maxParentalAltReads
      ) {
        warnings.add('mother_alt_reads');
      }
      if (motherMetrics.vaf !== null && motherMetrics.vaf > thresholds.maxParentalVaf) {
        warnings.add('high_mother_vaf');
      }
    }
  }

  if (checkFather && context.fatherId) {
    const fatherMetrics = parseSampleMetrics(
      columns,
      context.samples.indexOf(context.fatherId),
      fieldIdx,
      altIndex
    );
    if (fatherMetrics) {
      if (fatherMetrics.dp !== null && fatherMetrics.dp < thresholds.minDepth) {
        warnings.add('low_father_dp');
      }
      if (fatherMetrics.gq !== null && fatherMetrics.gq < thresholds.minGq) {
        warnings.add('low_father_gq');
      }
      if (
        fatherMetrics.altReads !== null &&
        fatherMetrics.altReads > thresholds.maxParentalAltReads
      ) {
        warnings.add('father_alt_reads');
      }
      if (fatherMetrics.vaf !== null && fatherMetrics.vaf > thresholds.maxParentalVaf) {
        warnings.add('high_father_vaf');
      }
    }
  }
}

/**
 * Evaluate de novo FORMAT QC warnings for a single VCF record entry (including duplicate rows).
 *
 * @param {CallQcRecord} entry
 * @param {TrioQcContext} context
 * @param {Partial<InheritanceQcThresholds>} [thresholds]
 * @returns {string[]}
 */
function evaluateDeNovoCallQc(entry, context, thresholds) {
  const resolved = resolveThresholds(thresholds);
  /** @type {Set<string>} */
  const warnings = new Set();
  const records =
    Array.isArray(entry.records) && entry.records.length > 0 ? entry.records : [entry];
  for (const record of records) {
    evaluateSingleRecord(record, context, resolved, warnings);
  }
  return Array.from(warnings);
}

/**
 * Lazily attach additive qcWarnings onto deducedInheritancePattern for annotations whose
 * prioritizedPattern is 'de_novo' or 'de_novo_candidate'.
 *
 * @param {import('../dataTypes').Annotation[]} annotations
 * @param {{
 *   vcfRecordMap?: Map<string, CallQcRecord>,
 *   vcfHeaderLines?: string[],
 *   samples?: string[],
 *   pedigreeData?: import('../dataTypes').Pedigree|null,
 *   sampleMap?: import('../dataTypes').SampleMap|null,
 *   thresholds?: Partial<InheritanceQcThresholds>
 * }} options
 */
function attachDeNovoQcWarnings(annotations, options) {
  const { vcfRecordMap, vcfHeaderLines, samples, pedigreeData, sampleMap, thresholds } = options;
  if (!Array.isArray(annotations) || !vcfRecordMap || vcfRecordMap.size === 0) return;

  /** @type {string[]|null} */
  let resolvedSamples = null;
  /** @type {{childId: string|null, motherId: string|null, fatherId: string|null}|null} */
  let trio = null;
  /** @type {InheritanceQcThresholds|null} */
  let resolvedThresholds = null;

  for (const annotation of annotations) {
    const patternObj = annotation.deducedInheritancePattern;
    if (
      !patternObj ||
      typeof patternObj !== 'object' ||
      !DE_NOVO_PATTERNS.has(patternObj.prioritizedPattern)
    ) {
      continue;
    }

    const entry =
      (annotation.originalVariantKey
        ? vcfRecordMap.get(annotation.originalVariantKey)
        : undefined) ||
      (annotation.variantKey ? vcfRecordMap.get(annotation.variantKey) : undefined);
    if (!entry) continue;

    if (!resolvedSamples) {
      resolvedSamples = resolveSampleOrder(samples, vcfHeaderLines, entry);
      trio = resolveTrioSamples(resolvedSamples, pedigreeData, sampleMap);
      resolvedThresholds = resolveThresholds(thresholds);
    }

    if (!resolvedSamples.length || !trio || !resolvedThresholds) continue;

    const chromType = getChromosomeType({
      chrom: entry.chrom || entry.originalRecord?.CHROM,
      pos: entry.pos || entry.originalRecord?.POS,
      assembly: annotation.assembly_name,
    });
    const isChildMale = Boolean(trio.childId && pedigreeData && isMale(trio.childId, pedigreeData));

    const warnings = evaluateDeNovoCallQc(
      entry,
      {
        samples: resolvedSamples,
        childId: trio.childId,
        motherId: trio.motherId,
        fatherId: trio.fatherId,
        chromType,
        isChildMale,
      },
      resolvedThresholds
    );

    if (warnings.length > 0) {
      annotation.deducedInheritancePattern = {
        ...patternObj,
        qcWarnings: warnings,
      };
    }
  }
}

module.exports = {
  attachDeNovoQcWarnings,
  evaluateDeNovoCallQc,
  parseTargetAd,
};
