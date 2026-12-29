'use strict';
const { parseVcfVariant } = require('../assemblyConverter');
/** @typedef {{vcfString: string, standardKey: string, formattedVariant: string,
 * vcfInfo?: {END: number, SVTYPE: string}}} CoordinateVariant */
/** @typedef {CoordinateVariant & {allele: string}} RecodedVariant */
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {string} variant @returns {'VCF' | 'CNV' | 'HGVS'} */
function detectInputFormat(variant) {
  if (!variant) throw new Error('No variant provided.');
  const cleaned = variant.trim().replace(/^chr/i, '');
  if (/^(?:[0-9XY]+|MT?):\d+-\d+:(DEL|DUP|CNV|CUSTOM|INS|INV)$/i.test(cleaned)) return 'CNV';
  // SPDI (accession:position:deleted:inserted) counts from 0, so the recoder must resolve it.
  if (/^(?:[A-Z]{2}_\d+|(?:CM|CP)\d+|LRG_\d+(?:t\d+)?|ENS[A-Z]*\d+)(?:\.\d+)?:\d+:/i.test(cleaned))
    return 'HGVS';
  return parseVcfVariant(cleaned) ? 'VCF' : 'HGVS';
}
/** @param {string} variant */
function hasTranscriptVersion(variant) {
  return /^[A-Z]{2}_\d+\.\d+:/.test(variant);
}
/** @param {string} variant */
function stripTranscriptVersion(variant) {
  return variant.replace(/(\.[0-9]+)(:)/, '$2');
}
/** @param {unknown} error */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
/** Return true when a recoder error warrants stripping the RefSeq transcript version.
 * Excludes transport/abort/5xx/429 errors and structural response corruption.
 * @param {unknown} error
 */
function isTranscriptFallbackError(error) {
  const status = /** @type {{response?: {status?: number}}} */ (error)?.response?.status;
  if (status === 400) return true;
  if (status !== undefined) return false;
  const code = /** @type {{code?: string}} */ (error)?.code;
  if (code) return false;
  const message = errorMessage(error);
  return !/cancel|abort|deadline|must be an array|identity|duplicate|conflicting/i.test(message);
}

/** @param {string} variant @returns {CoordinateVariant} */
function formatCoordinateVariant(variant) {
  const parsed = parseVcfVariant(variant.trim());
  if (parsed) {
    const { chr, pos, ref, alt } = parsed;
    return {
      formattedVariant: `${chr} ${pos} . ${ref} ${alt} . . .`,
      standardKey: `${chr}-${pos}-${ref}-${alt}`,
      vcfString: `${chr}-${pos}-${ref}-${alt}`,
    };
  }
  const cnv = /^(?:chr)?([0-9XY]+|MT?):(\d+)-(\d+):(DEL|DUP|CNV|CUSTOM|INS|INV)$/i.exec(
    variant.trim()
  );
  if (
    !cnv ||
    Number(cnv[2]) < 1 ||
    Number(cnv[3]) < Number(cnv[2]) ||
    !Number.isSafeInteger(Number(cnv[3]))
  )
    throw new Error('Invalid coordinate variant format or span');
  /** @type {Record<string, string>} */
  const kinds = { DEL: 'deletion', DUP: 'duplication', CNV: 'CNV' };
  return {
    formattedVariant: `${cnv[1]} ${Number(cnv[2])} ${Number(cnv[3])} ${kinds[cnv[4].toUpperCase()] || 'CNV'} 1`,
    standardKey: `${cnv[1]}:${Number(cnv[2])}-${Number(cnv[3])}:${cnv[4].toUpperCase()}`,
    // The input has no reference sequence; N explicitly preserves that uncertainty.
    vcfString: `${cnv[1]}-${Number(cnv[2])}-N-<${cnv[4].toUpperCase()}>`,
    vcfInfo: { END: Number(cnv[3]), SVTYPE: cnv[4].toUpperCase() },
  };
}

/** Symbolic alleles that VEP annotates over a span; group 1 is the VCF structural variant type. */
const SPANNED_ALT = /^<(DEL|DUP|INV|INS|CNV|CN\d+)(?::[^>]+)?>$/;

/** Build the annotation key of one VCF ALT: CHROM-POS-REF-ALT. Structural variants append -END,
 * and insertions of known length also -SVLEN, because ALT alone does not identify them.
 * @param {{CHROM: string, POS: number, REF: string, ALT?: string[], INFO?: Record<string, unknown>}} record
 * @param {number} index Zero-based ALT position. @returns {string}
 */
function vcfVariantKey({ CHROM, POS, REF, ALT = [], INFO = {} }, index) {
  const key = `${CHROM}-${POS}-${REF}-${ALT[index]}`;
  const type = SPANNED_ALT.exec(ALT[index])?.[1];
  if (!type) return key;
  const lengths = [INFO.SVLEN].flat();
  // SVLEN has one value per ALT; its sign depends on the VCF version.
  const length = lengths.length === ALT.length ? Math.abs(Number(lengths[index])) : NaN;
  // An insertion lies between POS and POS+1 whatever its length.
  if (type === 'INS')
    return `${key}-${POS}${Number.isSafeInteger(length) && length > 0 ? `-${length}` : ''}`;
  const ends = [Number([INFO.END].flat()[0]), POS + length].filter(
    (end) => Number.isSafeInteger(end) && end > POS
  );
  if (!ends.length) return key;
  // With several ALTs, END describes the longest one, so a shorter SVLEN is more specific.
  return `${key}-${ALT.length > 1 ? Math.min(...ends) : ends[0]}`;
}

/** Format a key from vcfVariantKey as VEP region input.
 * @param {string} key @returns {string}
 */
function formatVcfKey(key) {
  // Contig names and breakend ALTs may contain hyphens, so anchor on POS and REF.
  const parts = key.split('-');
  const at = parts.findIndex(
    (part, index) =>
      index > 0 &&
      /^\d+$/.test(part) &&
      typeof parts[index + 1] === 'string' &&
      /^[ACGTN]+$/i.test(parts[index + 1])
  );
  const allele = parts.slice(at + 2).join('-');
  if (at < 1 || !allele) throw new Error(`Invalid VCF variant key "${key}"`);
  const chrom = parts.slice(0, at).join('-');
  const [pos, ref] = parts.slice(at);
  const [, alt, end] = /^(<[^>]+>)(?:-(\d+)(?:-\d+)?)?$/.exec(allele) || [allele, allele];
  const type = SPANNED_ALT.exec(alt)?.[1];
  if (!type) return `${chrom} ${pos} . ${ref} ${alt} . . .`;
  if (!end)
    throw new Error(
      `Structural variant ${alt} at ${chrom}:${pos} needs INFO END or SVLEN with an end after POS`
    );
  // SVLEN is not sent: VEP REST would stretch an insertion over that many reference bases.
  return `${chrom} ${pos} . ${ref} ${alt} . . SVTYPE=${type.replace(/^CN\d+$/, 'CNV')};END=${end}`;
}

/** Extract every explicit small variant allele from a verified recoder result.
 * @param {unknown} result @param {string} variant @returns {RecodedVariant[]}
 */
function recodedVariants(result, variant) {
  if (!isRecord(result))
    throw new Error(`Variant Recoder did not return valid data for variant "${variant}"`);
  if (typeof result.error === 'string') throw new Error(result.error);
  /** @type {RecodedVariant[]} */
  const variants = [];
  let hasVcfArray = false;
  const errors = [];
  const alleles = Array.isArray(result.vcf_string) ? [['', result]] : Object.entries(result);
  for (const [allele, entry] of alleles) {
    if (isRecord(entry) && typeof entry.error === 'string') errors.push(entry.error);
    if (!isRecord(entry) || !Array.isArray(entry.vcf_string)) continue;
    hasVcfArray = true;
    for (const vcf of entry.vcf_string) {
      if (typeof vcf !== 'string' || !parseVcfVariant(vcf)) continue;
      const coordinates = formatCoordinateVariant(vcf);
      if (
        !variants.some(
          (existing) =>
            existing.standardKey === coordinates.standardKey && existing.allele === allele
        )
      ) {
        variants.push({
          ...coordinates,
          vcfString: coordinates.standardKey,
          allele: String(allele),
        });
      }
    }
  }
  if (!hasVcfArray && errors.length) throw new Error(errors.join('; '));
  if (!hasVcfArray)
    throw new Error(
      `Variant Recoder response is missing a valid vcf_string array for variant "${variant}"`
    );
  if (!variants.length)
    throw new Error(
      `No valid VCF string found in Variant Recoder response for variant "${variant}"`
    );
  // The recoder repeats an allele on its LRG sequence; keep that only without a genomic one.
  const genomic = variants.filter(({ standardKey }) => !standardKey.startsWith('LRG_'));
  // Ensembl returns the alleles of an rsID in random order.
  return (genomic.length ? genomic : variants).sort((a, b) => {
    if (a.standardKey !== b.standardKey) return a.standardKey < b.standardKey ? -1 : 1;
    if (a.allele !== b.allele) return a.allele < b.allele ? -1 : 1;
    return 0;
  });
}
module.exports = {
  detectInputFormat,
  hasTranscriptVersion,
  stripTranscriptVersion,
  isTranscriptFallbackError,
  formatCoordinateVariant,
  vcfVariantKey,
  formatVcfKey,
  recodedVariants,
  isRecord,
  errorMessage,
};
