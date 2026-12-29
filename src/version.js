'use strict';
// src/version.js

/**
 * @fileoverview Provides semantic versioning details parsed per SemVer 2.0.0.
 * @module version
 */

const packageJson = require('../package.json');

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/**
 * Returns the semantic version details for the current package.
 *
 * @returns {{version:string, major:number, minor:number, patch:number, prerelease: readonly (string|number)[], build:readonly string[]}} Version details
 * @throws {Error} If the version in package.json is invalid.
 */
function getVersionDetails() {
  const version = packageJson.version;
  const match = typeof version === 'string' ? SEMVER_RE.exec(version.trim()) : null;
  if (!match) {
    throw new Error(`Invalid version format in package.json: ${version}`);
  }
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  const build = match[5] ? match[5].split('.') : [];
  return {
    version,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build,
  };
}

module.exports = { getVersionDetails };
