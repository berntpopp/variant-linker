'use strict';

const { expect } = require('chai');
const { parseArguments } = require('../src/cli/arguments');

// yargs 18 is a major bump (ESM-first, singleton removed, yargs-parser 22). These pin the
// option-parsing contract main.js depends on, independently of the end-to-end CLI suites.
describe('CLI argument parsing contract', () => {
  it('collects a repeated array option in order', () => {
    const argv = parseArguments(['--bed-file', 'a.bed', '--bed-file', 'b.bed']);
    expect(argv.bedFile).to.deep.equal(['a.bed', 'b.bed']);
  });

  it('expands camel case and strips the dashed form', () => {
    const argv = parseArguments(['--vcf-input', 'in.vcf']);
    expect(argv.vcfInput).to.equal('in.vcf');
    expect(argv).to.not.have.property('vcf-input');
  });

  it('keeps boolean flags boolean and counts repeated debug flags', () => {
    const argv = parseArguments(['--pick-output', '--stream', '-d', '-d', '-d']);
    expect(argv.pickOutput).to.equal(true);
    expect(argv.stream).to.equal(true);
    expect(argv.debug).to.equal(3);
  });

  it('defaults debug to zero so main.js can compare it numerically', () => {
    const argv = parseArguments(['--variant', 'rs6025']);
    expect(argv.debug).to.equal(0);
    expect(argv.variant).to.equal('rs6025');
  });

  it('coerces numeric options and accepts configured choices', () => {
    const argv = parseArguments(['--chunk-size', '25', '--api-concurrency', '2']);
    expect(argv.chunkSize).to.equal(25);
    expect(argv.apiConcurrency).to.equal(2);
  });

  it('resolves the short aliases main.js documents', () => {
    const argv = parseArguments(['-v', 'rs6025', '-o', 'CSV', '--vi', 'in.vcf', '--ci']);
    expect(argv.variant).to.equal('rs6025');
    expect(argv.output).to.equal('CSV');
    expect(argv.vcfInput).to.equal('in.vcf');
    expect(argv.calculateInheritance).to.equal(true);
  });

  it('leaves options the caller did not pass undefined', () => {
    const argv = parseArguments(['--variant', 'rs6025']);
    expect(argv.assembly).to.equal(undefined);
    expect(argv.output).to.equal(undefined);
    expect(argv.bedFile).to.equal(undefined);
    expect(argv.compactJson).to.equal(undefined);
  });

  it('parses --compact-json, its alias, camelCase form, and negation', () => {
    const dashed = parseArguments(['--variant', 'rs6025', '--compact-json']);
    expect(dashed.compactJson).to.equal(true);
    expect(dashed).to.not.have.property('compact-json');

    const aliased = parseArguments(['--variant', 'rs6025', '--cj']);
    expect(aliased.compactJson).to.equal(true);
    expect(aliased).to.not.have.property('cj');

    const camel = parseArguments(['--variant', 'rs6025', '--compactJson']);
    expect(camel.compactJson).to.equal(true);

    const negated = parseArguments(['--variant', 'rs6025', '--no-compact-json']);
    expect(negated.compactJson).to.equal(false);
  });
});
