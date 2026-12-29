#!/usr/bin/env node
'use strict';
const { parseArguments } = require('./cli/arguments');

async function main() {
  const argv = parseArguments(process.argv.slice(2));
  if (argv.help || argv.version) return;
  if (argv.semver) {
    const { getVersionDetails } = require('./version');
    const details = getVersionDetails();
    console.log('Semantic Version Details:');
    for (const [name, value] of Object.entries(details).slice(0, 4)) {
      console.log(name[0].toUpperCase() + name.slice(1) + ': ' + value);
    }
    if (details.prerelease.length) console.log('Prerelease: ' + details.prerelease.join('.'));
    if (details.build.length) console.log('Build Metadata: ' + details.build.join('.'));
    return;
  }
  const defaults = require('../config/cliDefaults.json');
  const { readConfigFile, mergeParams, enableDebugging, validateParams } = require('./cli/helpers');
  const { parseProxyConfig } = require('./apiHelper');
  const configParams = readConfigFile(argv.config);
  const explicitAssembly = argv.assembly ?? configParams.assembly;
  const params = mergeParams(configParams, argv);
  const closeDebugLog =
    params.debug && params.debug > 0 ? enableDebugging(params.debug, params.log_file) : null;
  try {
    params.assembly = params.assembly || defaults.assembly;
    params.proxyConfig = params.proxy ? parseProxyConfig(params.proxy, params.proxyAuth) : null;
    const baseUrl =
      params.apiBaseUrl ||
      params.requestOptions?.baseUrl ||
      (!explicitAssembly ? process.env.ENSEMBL_BASE_URL : undefined);
    const cacheDir = params.cacheDir || params.requestOptions?.cacheDir;
    if (cacheDir) params.cache = true;
    params.requestOptions = {
      ...params.requestOptions,
      ...(baseUrl ? { baseUrl } : {}),
      ...(params.apiTimeout !== undefined ? { timeoutMs: params.apiTimeout } : {}),
      ...(params.apiConcurrency !== undefined ? { postConcurrency: params.apiConcurrency } : {}),
      ...(cacheDir ? { cacheDir } : {}),
    };
    params.isStreaming =
      !params.variant &&
      !params.variants &&
      !params.variantsFile &&
      !params.vcfInput &&
      !process.stdin.isTTY;
    validateParams(params);
    if (params.stream) await require('./cli/vcfStream').processVcfStream(params);
    else if (params.isStreaming) await require('./cli/stream').processStream(params);
    else await require('./cli/file').processFileBased(params);
  } finally {
    if (closeDebugLog) await closeDebugLog();
  }
}
main().catch((error) => {
  const { handleError } = require('./cli/helpers');
  handleError(error);
  process.exitCode = 1;
});
