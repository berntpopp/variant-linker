'use strict';
const defaults = require('../../config/cliDefaults.json');
const fs = require('fs');
const { finished } = require('stream/promises');
const { iterateVcfRecords } = require('../vcfReader');
const { prepareStream, processAndOutputChunk, openFailedWriter } = require('./stream');
const { formatAnnotationsToVcf } = require('../vcfFormatter');
const { formatToTabular } = require('../dataExtractor');
const { writeOutput } = require('./write');
const { vlCsqFormat } = require('../output/vcfFields');

/** Retain complete original records within each chunk; release maps after writes.
 * @param {import('../analysisTypes').CliParams} params */
async function processVcfStream(params) {
  if (typeof params.vcfInput !== 'string') throw new Error('--stream requires --vcf-input');
  if (params.calculateInheritance || params.ped || params.sampleMap) {
    throw new Error('Inheritance requires full-file analysis; omit --stream');
  }
  const savePath = params.save || params.outputFile;
  if (savePath) {
    const input = fs.statSync(params.vcfInput, { bigint: true });
    const output = fs.statSync(savePath, { bigint: true, throwIfNoEntry: false });
    // Opening the destination truncates it, so compare identity through any link first.
    if (output && input.dev === output.dev && input.ino === output.ino)
      throw new Error('--stream cannot save onto its input: both paths are the same file');
  }
  const common = await prepareStream(params);
  const failedWriter = params.failedOut ? await openFailedWriter(params.failedOut) : null;
  common.failedWriter = failedWriter;
  const destination = savePath ? fs.createWriteStream(savePath) : process.stdout;
  // Observe errors immediately, including opening an invalid destination for an empty input.
  const completion = savePath ? finished(destination) : null;
  completion?.catch(() => {});
  common.destination = destination;
  common.calculateInheritance = false;
  common.vcfRecordMap = new Map();
  const effectiveChunkSize = params.chunkSize ?? defaults.chunkSize;
  const maxRetained =
    /** @type {{ maxRetainedStreamEntries?: number }} */ (params).maxRetainedStreamEntries ??
    defaults.maxRetainedStreamEntries;
  let first = true;
  /** @type {string[]} */
  let chunk = [];
  let retainedEntries = 0;
  async function flush() {
    if (await processAndOutputChunk(chunk, first, common)) first = false;
    chunk = [];
    retainedEntries = 0;
    common.vcfRecordMap = new Map();
  }
  try {
    for await (const record of iterateVcfRecords(params.vcfInput, { parseGenotypes: false })) {
      common.vcfHeaderLines = record.headerLines;
      common.samples = record.samples;
      /** @type {Set<string>} */
      const novelKeys = new Set();
      for (const entry of record.entries) {
        if (!entry.passthrough && !common.vcfRecordMap.has(entry.key)) {
          novelKeys.add(entry.key);
        }
      }
      if (chunk.length > 0 && chunk.length + novelKeys.size > effectiveChunkSize) {
        await flush();
      }
      for (const entry of record.entries) {
        retainedEntries++;
        const previous = common.vcfRecordMap.get(entry.key);
        if (previous) {
          previous.records ||= [{ ...previous }];
          previous.records.push(entry);
        } else {
          common.vcfRecordMap.set(entry.key, entry);
          if (!entry.passthrough) chunk.push(entry.key);
        }
      }
      if (chunk.length >= effectiveChunkSize || retainedEntries >= maxRetained) await flush();
    }
    if (retainedEntries) await flush();
    if (first && !common.streamState.failed) {
      const format = params.output.toUpperCase();
      const empty =
        format === 'VCF'
          ? formatAnnotationsToVcf([], new Map(), common.vcfHeaderLines, vlCsqFormat)
          : ['CSV', 'TSV'].includes(format)
            ? formatToTabular([], common.columnConfig, format === 'CSV' ? ',' : '\t')
            : '';
      if (empty) await writeOutput(empty.endsWith('\n') ? empty : empty + '\n', destination);
    }
    if (savePath) {
      destination.end();
      await completion;
    }
    if (failedWriter) await failedWriter.close();
  } finally {
    if (savePath) destination.destroy();
    failedWriter?.destroy();
  }
  if (common.streamState.failed) {
    console.error('Failed inputs: ' + common.streamState.failed);
    process.exitCode = 1;
  }
}
module.exports = { processVcfStream };
