'use strict';

const fs = require('fs');
const readline = require('readline');
const VCF = require('@gmod/vcf').default;
const defaults = require('../config/cliDefaults.json');
const { vcfVariantKey } = require('./core/input');
const { projectGenotype } = require('./inheritance/genotypeUtils');
const { openInputStream } = require('./utils/gunzipStream');

/** @typedef {ReturnType<InstanceType<typeof VCF>['parseLine']>} ParsedRecord */
/**
 * Original VCF columns, projected field by field from the parser record. @gmod/vcf 7 returns a
 * `Variant` class instance whose own properties include scanner state (the raw line, its sample
 * offsets and the header's FORMAT metadata), so a spread would leak parser internals to callers
 * and drop the prototype accessors. Projection keeps the published record shape stable.
 * @typedef {object} OriginalRecord
 * @property {string} CHROM
 * @property {number} POS
 * @property {string[]|undefined} ID
 * @property {string} REF
 * @property {string[]|undefined} ALT
 * @property {number|undefined} QUAL
 * @property {string|string[]|undefined} FILTER
 * @property {ParsedRecord['INFO']} INFO
 * @property {string|undefined} FORMAT
 */
/**
 * @typedef {object} VcfEntry
 * @property {string} key Canonical annotation identity from vcfVariantKey (not original row identity).
 * @property {string} chrom
 * @property {number} pos
 * @property {string} ref
 * @property {string} alt
 * @property {number} altIndex One-based ALT position; zero for reference-only passthrough records.
 * @property {string} originalRecordId Stable source line identity.
 * @property {string} originalLine Exact fields without line terminator.
 * @property {OriginalRecord} originalRecord
 * @property {Map<string,string>} genotypes Target ALT presence, preserving ploidy/phase/missingness.
 * @property {Map<string,string>} originalGenotypes Original unprojected GT.
 * @property {VcfEntry[]} [records] Additional occurrences including the first row.
 * @property {boolean} [passthrough] Valid reference-only row with no ALT to annotate.
 */
/** @typedef {{headerLines:string[], samples:string[], recordId:string, originalLine:string, entries:VcfEntry[]}} VcfRecord */

/** @param {string[]} headerLines @returns {string[]} */
function samplesFromHeader(headerLines) {
  return (headerLines.find((line) => line.startsWith('#CHROM')) || '').split('\t').slice(9);
}

/**
 * @param {InstanceType<typeof VCF>} parser
 * @param {string} line
 * @param {string} recordId
 * @param {string[]} samples
 * @param {boolean} [parseGenotypes=true]
 * @returns {VcfEntry[]}
 */
function parseEntries(parser, line, recordId, samples, parseGenotypes = true) {
  const record = parser.parseLine(line);
  if (!record?.CHROM || !record.POS || !record.REF)
    throw new Error(`Invalid VCF record at ${recordId}`);
  const { CHROM: chrom, POS: pos, REF: ref } = record;
  /** @type {OriginalRecord} */
  const originalRecord = {
    CHROM: chrom,
    POS: pos,
    ID: record.ID,
    REF: ref,
    ALT: record.ALT,
    QUAL: record.QUAL,
    FILTER: record.FILTER,
    INFO: record.INFO,
    FORMAT: record.FORMAT,
  };
  const columns = line.split('\t');
  /** @type {Map<string,string>} */
  const originalGenotypes = new Map();
  if (parseGenotypes) {
    const formatCol = columns[8] || '';
    const gtIndex =
      formatCol === 'GT' || formatCol.startsWith('GT:') ? 0 : formatCol.split(':').indexOf('GT');
    for (let index = 0; index < samples.length; index++) {
      let gt = './.';
      if (gtIndex === 0) {
        const col = columns[index + 9] || '';
        const colon = col.indexOf(':');
        gt = (colon < 0 ? col : col.slice(0, colon)) || './.';
      } else if (gtIndex > 0) {
        gt = (columns[index + 9] || '').split(':')[gtIndex] || './.';
      }
      originalGenotypes.set(samples[index], gt);
    }
  }
  if (columns[4] === '.')
    return [
      {
        key: `passthrough:${recordId}`,
        chrom,
        pos,
        ref,
        alt: '.',
        altIndex: 0,
        originalRecordId: recordId,
        originalLine: line,
        originalRecord,
        originalGenotypes,
        genotypes: parseGenotypes ? new Map(originalGenotypes) : new Map(),
        passthrough: true,
      },
    ];
  if (
    !Array.isArray(record.ALT) ||
    !record.ALT.length ||
    record.ALT.some((alt) => !alt || alt === '.')
  )
    throw new Error(`Invalid VCF ALT at ${recordId}`);
  return record.ALT.map((alt, index) => {
    const altIndex = index + 1;
    const key = vcfVariantKey(originalRecord, index);
    /** @type {Map<string,string>} */
    const genotypes = new Map();
    if (parseGenotypes) {
      for (const [sample, gt] of originalGenotypes) {
        genotypes.set(sample, projectGenotype(gt, altIndex));
      }
    }
    return {
      key,
      chrom,
      pos,
      ref,
      alt,
      altIndex,
      originalRecordId: recordId,
      originalLine: line,
      originalRecord,
      originalGenotypes,
      genotypes,
    };
  });
}

/**
 * Iterate input records with bounded memory. The caller owns analysis buffering.
 * Header-only files yield a final empty record, so callers can preserve headers.
 * @param {string} filePath
 * @param {{parseGenotypes?: boolean}} [options]
 * @returns {AsyncGenerator<VcfRecord>}
 */
async function* iterateVcfRecords(filePath, options = {}) {
  const { parseGenotypes = true } = options;
  if (!fs.existsSync(filePath)) throw new Error(`VCF file not found: ${filePath}`);
  /** @type {import('stream').Readable|undefined} */
  let stream;
  /** @type {readline.Interface|undefined} */
  let lines;
  /** @type {string[]} */
  const headerLines = [];
  /** @type {InstanceType<typeof VCF>|undefined} */
  let parser;
  /** @type {string[]|undefined} */
  let samples;
  let lineNumber = 0;
  let records = 0;
  try {
    stream = await openInputStream(filePath);
    stream.setEncoding('utf8');
    lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of lines) {
      lineNumber++;
      if (!line.trim()) continue;
      if (line.startsWith('#')) {
        headerLines.push(line);
        continue;
      }
      if (!headerLines.length) throw new Error('No header lines found in VCF file');
      if (!parser) {
        parser = new VCF({ header: headerLines.join('\n') });
        samples = samplesFromHeader(headerLines);
      }
      const recordId = `line:${lineNumber}`;
      const entries = parseEntries(parser, line, recordId, samples || [], parseGenotypes);
      records++;
      yield { headerLines, samples: samples || [], recordId, originalLine: line, entries };
    }
    if (!headerLines.length) throw new Error('No header lines found in VCF file');
    if (!records)
      yield {
        headerLines,
        samples: samplesFromHeader(headerLines),
        recordId: '',
        originalLine: '',
        entries: [],
      };
  } catch (error) {
    throw new Error(
      `Error parsing VCF file: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  } finally {
    lines?.close();
    stream?.destroy();
  }
}

/**
 * Compatibility materializer. Use iterateVcfRecords for bounded processing.
 * Duplicate canonical keys share an annotation lookup, but retain all original rows.
 * @param {string} filePath
 * @param {{maxDecompressedInputBytes?: number}} [options]
 * @returns {Promise<{variantsToProcess:string[],vcfRecordMap:Map<string,VcfEntry>,headerText:string,headerLines:string[],samples:string[]}>}
 */
async function readVariantsFromVcf(filePath, options = {}) {
  if (!fs.existsSync(filePath)) throw new Error(`VCF file not found: ${filePath}`);
  const maxBytes = options.maxDecompressedInputBytes ?? defaults.maxDecompressedInputBytes;
  /** @type {Map<string,VcfEntry>} */
  const vcfRecordMap = new Map();
  /** @type {string[]} */
  const variantsToProcess = [];
  /** @type {string[]} */
  let headerLines = [];
  /** @type {string[]} */
  let samples = [];
  let headerAccounted = false;
  let bytesRead = 0;

  for await (const record of iterateVcfRecords(filePath)) {
    if (!headerAccounted) {
      headerLines = record.headerLines;
      samples = record.samples;
      for (const h of headerLines) bytesRead += Buffer.byteLength(h, 'utf8') + 1;
      headerAccounted = true;
    }
    if (record.originalLine) {
      bytesRead += Buffer.byteLength(record.originalLine, 'utf8') + 1;
    }
    if (bytesRead > maxBytes) {
      throw new Error(
        `Error parsing VCF file: VCF input exceeds maxDecompressedInputBytes (${maxBytes} bytes). Use --stream for bounded-memory processing.`
      );
    }
    for (const entry of record.entries) {
      const previous = vcfRecordMap.get(entry.key);
      if (previous) {
        previous.records ||= [{ ...previous, genotypes: new Map(previous.genotypes) }];
        previous.records.push(entry);
        // Conflicting independent observations are uncertain for inheritance.
        for (const [sample, gt] of previous.genotypes) {
          if (gt !== entry.genotypes.get(sample)) previous.genotypes.set(sample, './.');
        }
      } else {
        vcfRecordMap.set(entry.key, entry);
        if (!entry.passthrough) variantsToProcess.push(entry.key);
      }
    }
  }
  const headerText = headerLines.join('\n');
  return { variantsToProcess, vcfRecordMap, headerText, headerLines, samples };
}

/** Parse complete VCF text with the same original-record and genotype contracts as the file reader.
 * @param {string} text
 * @returns {{variantsToProcess:string[],vcfRecordMap:Map<string,VcfEntry>,headerText:string,headerLines:string[],samples:string[]}}
 */
function parseVcfText(text) {
  const lines = text.split(/\r?\n/);
  const headerLines = lines.filter((line) => line.startsWith('#'));
  if (!headerLines.length) throw new Error('No header lines found in VCF file');
  const headerText = headerLines.join('\n');
  const parser = new VCF({ header: headerText });
  const samples = samplesFromHeader(headerLines);
  /** @type {Map<string,VcfEntry>} */
  const vcfRecordMap = new Map();
  const variantsToProcess = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim() || line.startsWith('#')) continue;
    for (const entry of parseEntries(parser, line, `line:${index + 1}`, samples)) {
      const previous = vcfRecordMap.get(entry.key);
      if (previous) {
        previous.records ||= [{ ...previous, genotypes: new Map(previous.genotypes) }];
        previous.records.push(entry);
        // Conflicting independent observations are uncertain for inheritance.
        for (const [sample, gt] of previous.genotypes) {
          if (gt !== entry.genotypes.get(sample)) previous.genotypes.set(sample, './.');
        }
      } else {
        vcfRecordMap.set(entry.key, entry);
        if (!entry.passthrough) variantsToProcess.push(entry.key);
      }
    }
  }
  return { variantsToProcess, vcfRecordMap, headerText, headerLines, samples };
}

module.exports = { readVariantsFromVcf, iterateVcfRecords, parseVcfText };
