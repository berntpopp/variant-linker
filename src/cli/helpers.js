'use strict';
const fs = require('fs');
const path = require('path');
const util = require('node:util');
const Debug = require('debug');
const defaults = require('../../config/cliDefaults.json');
const { parseProxyConfig, resolveRequestOptions } = require('../apiHelper');
const { parseVcfVariant } = require('../assemblyConverter');
const { readTextMaybeGzipSync } = require('../utils/gunzipStream');
const debug = Debug('variant-linker:main');
/** @param {unknown} error */
function handleError(error) {
  const errorResponse = {
    status: 'error',
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof Error && process.env.NODE_ENV !== 'production'
      ? { stack: error.stack }
      : {}),
  };
  console.error(JSON.stringify(errorResponse, null, 2));
}

/** @param {string|undefined} configFilePath @returns {Partial<import('../analysisTypes').CliParams>} */
function readConfigFile(configFilePath) {
  if (!configFilePath) return {};
  try {
    const configContent = fs.readFileSync(configFilePath, 'utf8');
    const value = JSON.parse(configContent);
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Configuration must be an object');
    return value;
  } catch (error) {
    throw new Error(
      `Error reading configuration file: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

/** @param {string} filePath */
function readVariantsFromFile(filePath) {
  try {
    const content = readTextMaybeGzipSync(filePath);
    // Split by newlines and filter out empty lines
    return content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  } catch (error) {
    throw new Error(
      `Error reading variants file: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

/** Resolve a path canonically even when the final file does not yet exist or is a dangling symlink.
 * @param {string} filePath @param {number} [depth] @returns {string} */
function resolveCanonicalPath(filePath, depth = 0) {
  const absolute = path.resolve(filePath);
  try {
    return fs.realpathSync(absolute);
  } catch {
    if (depth < 16) {
      try {
        if (fs.lstatSync(absolute).isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(absolute);
          return resolveCanonicalPath(path.resolve(path.dirname(absolute), linkTarget), depth + 1);
        }
      } catch {
        // Fall through to parent resolution when entry does not exist.
      }
    }
    try {
      return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
    } catch {
      return absolute;
    }
  }
}

/** Detect whether two paths refer to the same file via stat dev/ino or canonical path equality.
 * @param {string} pathA @param {string} pathB @returns {boolean} */
function pathsAliasSameFile(pathA, pathB) {
  const statA = fs.statSync(pathA, { bigint: true, throwIfNoEntry: false });
  const statB = fs.statSync(pathB, { bigint: true, throwIfNoEntry: false });
  if (statA && statB && statA.dev === statB.dev && statA.ino === statB.ino) return true;
  return resolveCanonicalPath(pathA) === resolveCanonicalPath(pathB);
}

/** @param {import('../analysisTypes').CliParams} params */
function validateParams(params) {
  if (
    params.chunkSize !== undefined &&
    (!Number.isInteger(params.chunkSize) || params.chunkSize <= 0)
  ) {
    throw new Error('chunk-size must be a positive integer');
  }
  const validOutputs = ['JSON', 'CSV', 'TSV', 'SCHEMA', 'VCF'];

  // Streaming mode validation
  if (params.isStreaming && (params.save || params.outputFile)) {
    throw new Error(
      '--save and --output-file options cannot be used with stdin streaming. Please pipe the output to a file instead.'
    );
  }

  // Check if at least one variant source is provided (skip for streaming mode)
  const hasVariant = Boolean(params.variant);
  const hasVariantsFile = Boolean(params.variantsFile); // Using camelCase
  const hasVcfInput = Boolean(params.vcfInput);
  // Check variants parameter format
  const hasVariantsParam = Boolean(params.variants);
  const isStringType = hasVariantsParam && typeof params.variants === 'string';
  const hasVariantsList = Boolean(isStringType);

  // Check for multiple input methods
  const inputMethods = [hasVariant, hasVariantsFile, hasVariantsList, hasVcfInput];
  const inputMethodCount = inputMethods.filter(Boolean).length;

  if (inputMethodCount === 0 && !params.isStreaming) {
    throw new Error(
      'At least one variant source is required: --variant, --variants-file, --variants, or --vcf-input'
    );
  }

  if (inputMethodCount > 1) {
    throw new Error(
      'Only one variant source can be provided at a time: --variant, --variants-file, --variants, or --vcf-input'
    );
  }

  if (!params.output) {
    throw new Error('Missing required parameter: output');
  }

  if (!validOutputs.includes(params.output.toUpperCase())) {
    // Convert to uppercase for comparison
    throw new Error(
      `Invalid output format: ${params.output}. Valid formats are ${validOutputs.join(', ')}`
    );
  }

  // VCF output from non-VCF input is now supported
  // VCF header information and minimal structure will be generated automatically

  if (params.debug && (typeof params.debug !== 'number' || params.debug < 1 || params.debug > 3)) {
    throw new Error('Debug level must be a number between 1 and 3');
  }

  if (params.filter) {
    try {
      JSON.parse(params.filter);
    } catch (error) {
      throw new Error(`Invalid filter JSON string: ${String(error)}`, { cause: error });
    }
  }

  const savePath = params.save || params.outputFile;
  if (savePath && !fs.statSync(path.dirname(savePath), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Cannot save to ${savePath}: its directory does not exist`);
  }

  if (params.failedOut !== undefined) {
    if (typeof params.failedOut !== 'string' || !params.failedOut.trim()) {
      throw new Error('--failed-out requires a non-empty file path');
    }
    if (!params.stream && !params.isStreaming) {
      throw new Error('--failed-out is only supported in stdin streaming mode or with --stream');
    }
    if (!fs.statSync(path.dirname(params.failedOut), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(
        `Cannot write failed inputs to ${params.failedOut}: its directory does not exist`
      );
    }
    const failedStat = fs.statSync(params.failedOut, { bigint: true, throwIfNoEntry: false });
    if (failedStat?.isDirectory()) {
      throw new Error(`Cannot write failed inputs to ${params.failedOut}: path is a directory`);
    }
    const protectedPaths = [
      ['--vcf-input', typeof params.vcfInput === 'string' ? params.vcfInput : undefined],
      ['--variants-file', params.variantsFile],
      ['--save', params.save],
      ['--output-file', params.outputFile],
    ];
    for (const [flag, otherPath] of protectedPaths) {
      if (otherPath && pathsAliasSameFile(params.failedOut, otherPath)) {
        throw new Error(`--failed-out cannot alias ${flag}: both paths refer to the same file`);
      }
    }
  }

  resolveRequestOptions({
    ...params.requestOptions,
    assembly: params.assembly === 'hg19tohg38' ? 'hg38' : params.assembly,
  });

  // Validate hg19tohg38 assembly mode requirements
  if (params.assembly === 'hg19tohg38') {
    const hasCoordinateInput = hasVcfInput || hasVariantsFile || Boolean(params.isStreaming);

    // Check if variants are in coordinate format (for non-VCF inputs)
    let hasCoordinateVariants = false;
    if (hasVariant && params.variant) {
      hasCoordinateVariants = Boolean(parseVcfVariant(params.variant.trim()));
    } else if (hasVariantsList && params.variants) {
      const variantsList = params.variants
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      hasCoordinateVariants =
        variantsList.length > 0 &&
        variantsList.every((variant) => Boolean(parseVcfVariant(variant)));
    }

    if (!hasCoordinateInput && !hasCoordinateVariants) {
      throw new Error(
        "Error: The 'hg19tohg38' assembly mode only supports coordinate-based input " +
          "(e.g., '1-12345-A-G' or VCF files). rsIDs and HGVS notations are not supported in this mode."
      );
    }
  }

  // Validate proxy configuration
  if (params.proxy) {
    try {
      // This will throw an error if the proxy URL is invalid
      parseProxyConfig(params.proxy, params.proxyAuth);
    } catch (error) {
      throw new Error(
        `Invalid proxy configuration: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  } else if (params.proxyAuth) {
    throw new Error('--proxy-auth requires --proxy to be specified');
  }
}

/** @param {Partial<import('../analysisTypes').CliParams>} configParams
 * @param {import('../analysisTypes').CliParams} cliParams
 * @returns {import('../analysisTypes').CliParams} */
function mergeParams(configParams, cliParams) {
  const merged = Object.assign({ ...defaults }, configParams, cliParams);
  if (cliParams.debug === 0 && configParams?.debug !== undefined) {
    merged.debug = configParams.debug;
  }
  return merged;
}

/** @param {number} debugLevel @param {string|undefined} logFilePath
 * @returns {(() => Promise<void>) | null} */
function enableDebugging(debugLevel, logFilePath) {
  const namespaces =
    debugLevel >= 3
      ? 'variant-linker:*'
      : debugLevel >= 2
        ? 'variant-linker:main,variant-linker:detailed'
        : 'variant-linker:main';
  Debug.enable(namespaces);
  /** @type {(() => Promise<void>) | null} */
  let closeLogStream = null;
  if (logFilePath) {
    try {
      const logStream = fs.createWriteStream(logFilePath, { flags: 'w' });
      const previousLog = Debug.log;
      logStream.on('error', (error) => {
        console.error('Debug log failed: ' + error.message);
        process.exitCode = 1;
      });
      Debug.log = (/** @type {unknown[]} */ ...args) => {
        const formatted = util.stripVTControlCharacters(util.format(...args));
        logStream.write(`[${new Date().toISOString()}] ${formatted}\n`);
      };
      closeLogStream = () =>
        new Promise((resolve) => {
          Debug.log = previousLog;
          if (logStream.destroyed || logStream.writableEnded) {
            resolve();
            return;
          }
          logStream.once('error', () => resolve());
          logStream.end(() => resolve());
        });
    } catch (err) {
      console.error(
        `Error creating log file '${logFilePath}': ${err instanceof Error ? err.message : String(err)}`
      );
      // Continue without file logging if stream creation fails
    }
  }
  debug('Debug mode enabled');
  return closeLogStream;
}

/** @param {string|undefined} paramString @param {Record<string,string|number|boolean>} defaultParams */
function parseOptionalParameters(paramString, defaultParams) {
  const options = { ...defaultParams }; // Start with defaults
  if (paramString) {
    const paramsArray = paramString.split(',');
    paramsArray.forEach((param) => {
      const [key, ...parts] = param.split('=');
      const value = parts.length ? parts.join('=') : undefined;
      const trimmedKey = key.trim(); // <<< FIX: Define trimmedKey here
      if (trimmedKey && value !== undefined) {
        // Check value is not undefined
        options[trimmedKey] = value.trim(); // Trim key/value
      } else if (trimmedKey) {
        // Handle flags (parameters without '=value') - Set to '1' as per VEP convention
        options[trimmedKey] = '1';
      }
    });
  }
  return options; // Return merged options
}
module.exports = {
  handleError,
  readConfigFile,
  readVariantsFromFile,
  validateParams,
  mergeParams,
  enableDebugging,
  parseOptionalParameters,
};
