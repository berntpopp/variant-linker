'use strict';
const fs = require('fs');
const readline = require('readline');
const { finished } = require('stream/promises');
const defaults = require('../../config/cliDefaults.json');
const { analyzeVariant } = require('../variantLinkerCore');
const { filterAndFormatResults } = require('../variantLinkerProcessor');
const { getDefaultColumnConfig, formatToTabular } = require('../dataExtractor');
const { loadFeatures } = require('../featureParser');
const { readScoringConfigFromFiles } = require('../scoring');
const { parseOptionalParameters } = require('./helpers');
const { writeOutput } = require('./write');
const { emptyVcfResult } = require('./emptyVcfResult');

/** Redact URL credentials and auth tokens, and strip newlines so comments stay single-line.
 * @param {unknown} reason @returns {string} */
function redactErrorReason(reason) {
  const text = (reason instanceof Error ? reason.message : String(reason || 'Unknown error'))
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return text
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[redacted]@')
    .replace(/((?:proxy-)?authorization\s*[:=]\s*)(?:basic|bearer)?\s*\S+/gi, '$1[redacted]');
}

/** @param {import('../analysisTypes').VcfEntry} entry
 * @returns {import('../analysisTypes').VcfEntry[]} */
function expandVcfEntry(entry) {
  return entry.records ? entry.records : [entry];
}

/** @param {string} recordId @returns {number} */
function parseRecordLineNumber(recordId) {
  const match = /^line:(\d+)$/.exec(recordId);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

/** Deduplicate VCF entries by originalRecordId, preserving original file line order.
 * @param {import('../analysisTypes').VcfEntry[]} entries
 * @returns {import('../analysisTypes').VcfEntry[]} */
function deduplicateVcfEntries(entries) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {import('../analysisTypes').VcfEntry[]} */
  const unique = [];
  for (const entry of entries) {
    if (seen.has(entry.originalRecordId)) continue;
    seen.add(entry.originalRecordId);
    unique.push(entry);
  }
  unique.sort(
    (a, b) => parseRecordLineNumber(a.originalRecordId) - parseRecordLineNumber(b.originalRecordId)
  );
  return unique;
}

/** Open a 0600 dead-letter writer stream (using fchmod on POSIX to avoid permission races).
 * @param {string} filePath
 * @returns {Promise<import('../analysisTypes').FailedWriter>} */
async function openFailedWriter(filePath) {
  const handle = await fs.promises.open(filePath, 'w', 0o600);
  if (process.platform !== 'win32') await handle.chmod(0o600);
  const stream = handle.createWriteStream({ autoClose: true });
  const completion = finished(stream);
  completion.catch(() => {});
  let vcfHeaderWritten = false;
  return {
    async writeInputs(inputs, reason) {
      if (!inputs.length) return;
      const header = `# error: ${redactErrorReason(reason)}\n`;
      const body = inputs.map((item) => item + '\n').join('');
      await writeOutput(header + body, stream);
    },
    async writeVcfEntries(entries, headerLines) {
      if (!entries.length) return;
      let payload = '';
      if (!vcfHeaderWritten && headerLines && headerLines.length) {
        payload += headerLines.join('\n') + '\n';
        vcfHeaderWritten = true;
      }
      payload += entries.map((entry) => entry.originalLine + '\n').join('');
      await writeOutput(payload, stream);
    },
    async close() {
      stream.end();
      await completion;
    },
    destroy() {
      stream.destroy();
    },
  };
}

/** @param {string[]} chunk @param {boolean} isFirstChunk
 * @param {import('../analysisTypes').StreamParams} params */
async function processAndOutputChunk(chunk, isFirstChunk, params) {
  /** @type {string|{header:string,data:string}|undefined} */
  let formatted;
  /** @type {import('../dataTypes').Annotation[]} */
  let failedAnnotations = [];
  /** @type {[string, import('../analysisTypes').LiftoverMeta][]} */
  let failedLiftover = [];
  /** @type {unknown} */
  let chunkError;
  let chunkFailed = false;
  try {
    const result = chunk.length
      ? await analyzeVariant({
          ...params,
          variants: chunk,
          isStreaming: true,
          output: 'JSON',
          filter: undefined,
          pickOutput: false,
        })
      : emptyVcfResult(params);
    if (typeof result === 'string') throw new Error('Unexpected serialized analysis result');
    formatted = /** @type {string|{header:string,data:string}} */ (
      filterAndFormatResults(
        result,
        params.filter ? JSON.parse(params.filter) : null,
        params.output,
        params
      )
    );
    failedAnnotations = (result.annotationData || []).filter((annotation) =>
      Boolean(annotation.error)
    );
    failedLiftover = Object.entries(result.meta.liftoverMeta || {}).filter(
      ([, entry]) => entry.status !== 'success'
    );
    params.streamState.failed += failedAnnotations.length + failedLiftover.length;
  } catch (error) {
    chunkFailed = true;
    chunkError = error;
    params.streamState.failed += chunk.length || params.vcfRecordMap?.size || 0;
    console.error(
      'Error processing chunk: ' + (error instanceof Error ? error.message : String(error))
    );
  }
  // Output and dead-letter write errors are fatal; API and processing errors above are counted per chunk.
  if (chunkFailed) {
    if (params.failedWriter) {
      if (params.vcfRecordMap) {
        const allEntries = [...params.vcfRecordMap.values()].flatMap(expandVcfEntry);
        await params.failedWriter.writeVcfEntries(
          deduplicateVcfEntries(allEntries),
          params.vcfHeaderLines
        );
      } else {
        await params.failedWriter.writeInputs(chunk, chunkError);
      }
    }
    return false;
  }
  if (typeof formatted === 'object') {
    if (isFirstChunk && formatted.header)
      await writeOutput(formatted.header + '\n', params.destination);
    if (formatted.data) await writeOutput(formatted.data + '\n', params.destination);
  } else if (formatted !== undefined) {
    let text = formatted;
    if (params.output.toUpperCase() === 'VCF' && !isFirstChunk) {
      text = text
        .split('\n')
        .filter((line) => !line.startsWith('#'))
        .join('\n');
    }
    if (text) await writeOutput(text.endsWith('\n') ? text : text + '\n', params.destination);
  }
  if (params.failedWriter && (failedAnnotations.length || failedLiftover.length)) {
    if (params.vcfRecordMap) {
      /** @type {import('../analysisTypes').VcfEntry[]} */
      const failedEntries = [];
      for (const annotation of failedAnnotations) {
        const key =
          annotation.originalVariantKey ||
          annotation.variantKey ||
          annotation.originalInput ||
          annotation.input;
        const vcfEntry = key ? params.vcfRecordMap.get(key) : undefined;
        if (vcfEntry) failedEntries.push(...expandVcfEntry(vcfEntry));
      }
      for (const [originalKey] of failedLiftover) {
        const vcfEntry = params.vcfRecordMap.get(originalKey);
        if (vcfEntry) failedEntries.push(...expandVcfEntry(vcfEntry));
      }
      await params.failedWriter.writeVcfEntries(
        deduplicateVcfEntries(failedEntries),
        params.vcfHeaderLines
      );
    } else {
      for (const annotation of failedAnnotations) {
        const input =
          annotation.originalInput ||
          annotation.originalVariantKey ||
          annotation.variantKey ||
          annotation.input;
        if (input) await params.failedWriter.writeInputs([input], annotation.error);
      }
      for (const [originalKey, metaEntry] of failedLiftover) {
        await params.failedWriter.writeInputs([originalKey], metaEntry.message || metaEntry.status);
      }
    }
  }
  return true;
}

/** @param {import('../analysisTypes').CliParams} params
 * @returns {Promise<import('../analysisTypes').StreamParams>} */
async function prepareStream(params) {
  const recoderOptions = parseOptionalParameters(params.recoder_params, {
    ...defaults.recoderOptions,
    ...params.recoderOptions,
  });
  const vepOptions = parseOptionalParameters(params.vep_params, {
    ...defaults.vepOptions,
    ...params.vepOptions,
  });
  if (params.pickOutput) {
    vepOptions.flag_pick = '1';
    delete vepOptions.pick;
  }
  const features =
    params.bedFile || params.geneList || params.jsonGenes ? await loadFeatures(params) : null;
  const scoringPath = params.scoring_config_path || params.scoringConfigPath;
  const scoringConfig = scoringPath
    ? readScoringConfigFromFiles(scoringPath)
    : params.scoringConfig;
  const scoringFields = scoringConfig
    ? [
        ...new Set(
          (scoringConfig.formulas.annotationLevel || []).flatMap((formula) => Object.keys(formula))
        ),
      ]
    : [];
  const transcriptScoringFields = scoringConfig
    ? [
        ...new Set(
          (scoringConfig.formulas.transcriptLevel || []).flatMap((formula) => Object.keys(formula))
        ),
      ]
    : [];
  const { variants: _variants, sampleMap: _sampleMap, ...streamOptions } = params;
  void _variants;
  void _sampleMap;
  const columnOptions = {
    includeCnv: true,
    includeInheritance: Boolean(params.calculateInheritance),
    includeUserFeatures: Boolean(features),
    includeClinicalColumns: Boolean(params.clinicalColumns),
    scoringFields,
    transcriptScoringFields,
  };
  return {
    ...streamOptions,
    recoderOptions,
    vepOptions,
    features,
    scoringConfig,
    isStreaming: true,
    streamState: { failed: 0 },
    columnConfig: getDefaultColumnConfig(columnOptions),
  };
}

/** @param {import('../analysisTypes').CliParams} params */
async function processStream(params) {
  const common = await prepareStream(params);
  const failedWriter = params.failedOut ? await openFailedWriter(params.failedOut) : null;
  common.failedWriter = failedWriter;
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chunk = [];
  const chunkSize = params.chunkSize ?? defaults.chunkSize;
  let isFirstChunk = true;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      chunk.push(trimmed);
      if (chunk.length >= chunkSize) {
        if (await processAndOutputChunk(chunk, isFirstChunk, common)) isFirstChunk = false;
        chunk = [];
      }
    }
    if (chunk.length) {
      if (await processAndOutputChunk(chunk, isFirstChunk, common)) isFirstChunk = false;
    }
    if (
      isFirstChunk &&
      !common.streamState.failed &&
      ['TSV', 'CSV'].includes(params.output.toUpperCase())
    ) {
      await writeOutput(
        formatToTabular(
          [],
          common.columnConfig,
          params.output.toUpperCase() === 'CSV' ? ',' : '\t',
          true
        ) + '\n'
      );
    }
    if (failedWriter) await failedWriter.close();
  } finally {
    rl.close();
    failedWriter?.destroy();
  }
  if (common.streamState.failed) {
    console.error('Failed inputs: ' + common.streamState.failed);
    process.exitCode = 1;
  }
}
module.exports = { processStream, processAndOutputChunk, prepareStream, openFailedWriter };
