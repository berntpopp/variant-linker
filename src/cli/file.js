'use strict';
const fs = require('fs');
const path = require('path');
const defaults = require('../../config/cliDefaults.json');
const { analyzeVariant } = require('../variantLinkerCore');
const { readVariantsFromVcf } = require('../vcfReader');
const { readPedigree } = require('../pedReader');
const { loadFeatures } = require('../featureParser');
const { readScoringConfigFromFiles } = require('../scoring');
const { parseOptionalParameters, readVariantsFromFile } = require('./helpers');
const { writeOutput } = require('./write');
const { filterAndFormatResults } = require('../variantLinkerProcessor');
const { emptyVcfResult } = require('./emptyVcfResult');

/** @param {string|undefined} value @returns {import('../dataTypes').SampleMap|null} */
function parseSampleMap(value) {
  if (!value) return null;
  const ids = value.split(',').map((id) => id.trim());
  if (ids.length !== 3 || ids.some((id) => !id) || new Set(ids).size !== 3) {
    throw new Error('sample-map must contain three distinct IDs: Index,Mother,Father');
  }
  return { index: ids[0], mother: ids[1], father: ids[2] };
}

/**
 * Writes string or iterable piece output atomically via a sibling temp file + rename.
 * Preserves any existing target file and unlinks the temp file on mid-stream error.
 * @param {string} savePath
 * @param {string|Iterable<string>} content
 * @returns {Promise<void>}
 */
async function writeFileAtomically(savePath, content) {
  const tempPath = path.join(
    path.dirname(savePath),
    `.${path.basename(savePath)}.${process.pid}.tmp`
  );
  try {
    await fs.promises.writeFile(tempPath, content);
    await fs.promises.rename(tempPath, savePath);
  } catch (error) {
    try {
      await fs.promises.unlink(tempPath);
    } catch {
      // Ignore cleanup errors if the temp file was never created
    }
    throw error;
  }
}

/** @param {import('../analysisTypes').CliParams} params */
async function processFileBased(params) {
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
  const vcf =
    typeof params.vcfInput === 'string' ? await readVariantsFromVcf(params.vcfInput) : null;
  const variants = vcf
    ? vcf.variantsToProcess
    : params.variant
      ? [params.variant]
      : params.variants
        ? params.variants
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean)
        : params.variantsFile
          ? readVariantsFromFile(params.variantsFile)
          : [];
  const pedigreeData = params.ped ? await readPedigree(params.ped) : null;
  const sampleMap = parseSampleMap(params.sampleMap);
  const features =
    params.bedFile || params.geneList || params.jsonGenes ? await loadFeatures(params) : null;
  const scoringPath = params.scoring_config_path || params.scoringConfigPath;
  const scoringConfig = scoringPath
    ? readScoringConfigFromFiles(scoringPath)
    : params.scoringConfig;
  const calculateInheritance =
    params.calculateInheritance ?? Boolean(pedigreeData || (vcf && vcf.samples.length > 1));
  const result =
    vcf && !variants.length
      ? emptyVcfResult({ vcfRecordMap: vcf.vcfRecordMap, vcfHeaderLines: vcf.headerLines })
      : await analyzeVariant({
          ...params,
          variants,
          recoderOptions,
          vepOptions,
          pedigreeData,
          sampleMap,
          features,
          calculateInheritance,
          vcfRecordMap: vcf?.vcfRecordMap,
          vcfHeaderLines: vcf?.headerLines,
          samples: vcf?.samples,
          scoringConfig,
          scoringConfigPath: undefined,
          output: 'JSON',
          filter: undefined,
          pickOutput: false,
        });
  if (typeof result === 'string') throw new Error('Unexpected serialized analysis result');
  const cliParams =
    /** @type {import('../analysisTypes').CliParams & {clinicalColumns?: boolean, includeClinicalColumns?: boolean}} */ (
      params
    );
  const content = filterAndFormatResults(
    result,
    params.filter ? JSON.parse(params.filter) : null,
    params.output,
    /** @type {import('../analysisTypes').AnalysisParams} */ ({
      ...params,
      scoringConfig,
      variants: undefined,
      sampleMap: undefined,
      isStreaming: false,
      jsonPieces: true,
      includeClinicalColumns: Boolean(
        cliParams.clinicalColumns || cliParams.includeClinicalColumns
      ),
    })
  );
  if (typeof content === 'object' && 'header' in content)
    throw new Error('Expected complete formatted output');
  const savePath = params.save || params.outputFile;
  if (savePath) {
    await writeFileAtomically(savePath, content);
    console.error('Results saved to ' + savePath);
  } else if (typeof content !== 'string') {
    let endsWithNewline = false;
    for (const piece of content) {
      if (piece.length > 0) {
        await writeOutput(piece);
        endsWithNewline = piece.endsWith('\n');
      }
    }
    if (!endsWithNewline) await writeOutput('\n');
  } else {
    await writeOutput(content.endsWith('\n') ? content : content + '\n');
  }
  const failedCount =
    result.annotationData.filter((annotation) => annotation?.error).length +
    Object.values(result.meta.liftoverMeta || {}).filter(
      (entry) => entry && entry.status !== 'success'
    ).length;
  if (failedCount > 0) {
    console.error(`Failed inputs: ${failedCount}`);
    process.exitCode = 1;
  }
}
module.exports = { processFileBased, parseSampleMap };
