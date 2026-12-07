#!/usr/bin/env node
'use strict';
// `npm audit --audit-level=moderate` with one dated, expiring exception (npm has no ignore list).
const { execFileSync } = require('node:child_process');

const levels = ['info', 'low', 'moderate', 'high', 'critical'];
// Added 2026-12-07. `@semantic-release/npm` depends on the npm CLI, which *bundles* tar 7.x,
// glob 13.x and minimatch 10.x; `overrides` cannot reach bundled deps and no npm release
// (latest 12.2.3, 11.21.3) ships patched versions. Used only to pack/publish our own tarball.
// Remove once npm bundles tar>=8.0.2, glob>=14.0.6, minimatch>=11.0.8.
const exceptions = [{ path: 'node_modules/npm/node_modules/', expires: '2027-03-07' }];

/** Advisory findings at or above `level` that no unexpired exception covers. */
function blocking(report, level = 'moderate', today = new Date().toISOString().slice(0, 10)) {
  const active = exceptions.filter((exception) => today <= exception.expires);
  const findings = [];
  for (const [name, vuln] of Object.entries(report.vulnerabilities || {})) {
    for (const advisory of vuln.via.filter((via) => typeof via === 'object')) {
      if (levels.indexOf(advisory.severity) < levels.indexOf(level)) continue;
      const excused = vuln.nodes.every((node) =>
        active.some((exception) => node.startsWith(exception.path))
      );
      if (!excused) findings.push(`${name} (${advisory.severity}): ${advisory.url}`);
    }
  }
  return findings;
}

function main() {
  let output;
  try {
    const npmCli = process.env.npm_execpath;
    if (!npmCli) throw new Error('Run this audit with npm run audit:root.');
    output = execFileSync(process.execPath, [npmCli, 'audit', '--json'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    if (!error.stdout) throw error;
    output = error.stdout; // npm audit exits 1 whenever any vulnerability exists
  }
  const findings = blocking(JSON.parse(output));
  if (findings.length) {
    console.error(`npm audit: ${findings.length} unexcused advisories\n${findings.join('\n')}`);
    return 1;
  }
  console.log('npm audit passed (moderate+, documented exceptions in scripts/audit.cjs).');
  return 0;
}

if (require.main === module) process.exitCode = main();
module.exports = { blocking, exceptions };
