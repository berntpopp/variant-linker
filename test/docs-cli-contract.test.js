'use strict';

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');

const REPO_ROOT = path.resolve(__dirname, '..');
const ARGUMENTS_PATH = path.join(REPO_ROOT, 'src', 'cli', 'arguments.js');
const CLI_USAGE_PATH = path.join(REPO_ROOT, 'docs', 'getting-started', 'cli-usage.md');

/**
 * Extracts all public CLI option names and aliases registered in src/cli/arguments.js.
 *
 * @param {string} source
 * @returns {{ flags: string[], aliases: Map<string, string> }}
 */
function extractRegisteredCliFlags(source) {
  const flags = new Set();
  const aliases = new Map();

  const optionRegex = /\.option\(\s*['"]([a-zA-Z0-9_-]+)['"]\s*,\s*\{([\s\S]*?)\}\s*\)/g;
  let match;
  while ((match = optionRegex.exec(source)) !== null) {
    const flagName = match[1];
    const body = match[2];
    flags.add(flagName);
    const aliasMatch = body.match(/alias\s*:\s*['"]([a-zA-Z0-9_-]+)['"]/);
    if (aliasMatch) {
      aliases.set(flagName, aliasMatch[1]);
    }
  }

  if (/\.help\(\s*\)/.test(source)) {
    flags.add('help');
    const helpAlias = source.match(/\.alias\(\s*['"]help['"]\s*,\s*['"]([a-zA-Z0-9_-]+)['"]\s*\)/);
    if (helpAlias) {
      aliases.set('help', helpAlias[1]);
    }
  }

  if (/\.version\(/.test(source)) {
    flags.add('version');
    const versionAlias = source.match(
      /\.alias\(\s*['"]version['"]\s*,\s*['"]([a-zA-Z0-9_-]+)['"]\s*\)/
    );
    if (versionAlias) {
      aliases.set('version', versionAlias[1]);
    }
  }

  return { flags: Array.from(flags).sort(), aliases };
}

/**
 * Extracts option names listed in the "All options" markdown table of cli-usage.md.
 *
 * @param {string} markdown
 * @returns {string[]}
 */
function extractDocumentedTableFlags(markdown) {
  const sectionMatch = markdown.match(/## All options([\s\S]*?)(?:\n## |\n*$)/);
  if (!sectionMatch) {
    return [];
  }
  const tableFlags = new Set();
  const rowRegex = /^\|\s*`--([a-zA-Z0-9_-]+)`\s*\|/gm;
  let match;
  while ((match = rowRegex.exec(sectionMatch[1])) !== null) {
    tableFlags.add(match[1]);
  }
  return Array.from(tableFlags).sort();
}

describe('CLI documentation contract', () => {
  const argumentsSource = fs.readFileSync(ARGUMENTS_PATH, 'utf8');
  const cliUsageDoc = fs.readFileSync(CLI_USAGE_PATH, 'utf8');
  const { flags: registeredFlags, aliases } = extractRegisteredCliFlags(argumentsSource);
  const documentedTableFlags = extractDocumentedTableFlags(cliUsageDoc);

  it('discovers registered CLI flags from src/cli/arguments.js', () => {
    expect(registeredFlags.length).to.be.greaterThan(20);
    expect(registeredFlags).to.include('variant');
    expect(registeredFlags).to.include('compact-json');
    expect(registeredFlags).to.include('help');
    expect(registeredFlags).to.include('version');
  });

  it('documents every registered public CLI flag in docs/getting-started/cli-usage.md', () => {
    const undocumented = registeredFlags.filter((flag) => !cliUsageDoc.includes(`\`--${flag}\``));
    expect(
      undocumented,
      `Undocumented CLI flags in docs/getting-started/cli-usage.md: ${undocumented.join(', ')}`
    ).to.deep.equal([]);
  });

  it('documents every registered CLI flag alias in docs/getting-started/cli-usage.md', () => {
    const missingAliases = [];
    for (const [flag, alias] of aliases.entries()) {
      if (!cliUsageDoc.includes(`\`-${alias}\``)) {
        missingAliases.push(`--${flag} (-${alias})`);
      }
    }
    expect(
      missingAliases,
      `Undocumented CLI aliases in docs/getting-started/cli-usage.md: ${missingAliases.join(', ')}`
    ).to.deep.equal([]);
  });

  it('does not list unregistered phantom flags in the All options table', () => {
    const registeredSet = new Set(registeredFlags);
    const phantomFlags = documentedTableFlags.filter((flag) => !registeredSet.has(flag));
    expect(
      phantomFlags,
      `Documented flags missing from src/cli/arguments.js: ${phantomFlags.join(', ')}`
    ).to.deep.equal([]);
  });
});
