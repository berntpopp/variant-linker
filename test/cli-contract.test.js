'use strict';

const { expect } = require('chai');
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

function runCli(args, input) {
  const bootstrap = `
    const p = require.resolve('./src/vepRegionsAnnotation');
    require.cache[p] = {id:p, filename:p, loaded:true, exports: async (inputs, options = {}) => {
      if(inputs.some(input => input.includes('999'))) throw new Error('fixture failure');
      const emitPickFlag = String(options.flag_pick) === '1' && String(options.pick) !== '1';
      return inputs.map(input => ({input, seq_region_name:'1',start:100,end:100,
        allele_string:'A/C',most_severe_consequence:'missense_variant',
        transcript_consequences:[
          {transcript_id:'T',consequence_terms:['missense_variant'], ...(emitPickFlag ? { pick: 1 } : {})},
          ...(emitPickFlag ? [{transcript_id:'T2',consequence_terms:['intron_variant']}] : []),
        ]}));
    }};
    process.argv = ['node','src/main.js',...JSON.parse(process.env.VL_TEST_ARGS)];
    if (process.argv.includes('--stream')) {
      require('./src/vcfReader').readVariantsFromVcf = () => { throw new Error('Unexpected materialization'); };
    }
    require('./src/main.js');
  `;
  return spawnSync(process.execPath, ['-e', bootstrap], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    input,
    timeout: 10000,
    env: { ...process.env, VL_TEST_ARGS: JSON.stringify(args) },
  });
}

describe('CLI stream contracts', function () {
  this.timeout(30000);
  let directory;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-cli-contract-'));
  });
  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('reports lost chunks as unsuccessful and retains the first successful header', () => {
    const result = runCli(['--output', 'TSV', '--chunk-size', '1'], '1-999-A-C\n1-100-A-C\n');
    expect(result.status).not.to.equal(0);
    expect(result.stdout).to.match(/^OriginalInput\t/);
    expect(result.stdout).to.include('1-100-A-C');
  });

  it('applies tabular filters in streaming mode', () => {
    const result = runCli(
      [
        '--output',
        'TSV',
        '--filter',
        JSON.stringify({ most_severe_consequence: { eq: 'stop_gained' } }),
      ],
      '1-100-A-C\n'
    );
    expect(result.status).to.equal(0);
    expect(result.stdout).not.to.include('missense_variant');
  });

  it('uses the same columns for SNV and CNV chunks', () => {
    const result = runCli(['--output', 'TSV', '--chunk-size', '1'], '1-100-A-C\n1:100-200:DEL\n');
    expect(result.status).to.equal(0);
    const widths = result.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t').length);
    expect(widths).to.have.length(3);
    expect(new Set(widths).size).to.equal(1);
  });

  it('rejects nonpositive chunk sizes instead of silently changing their meaning', () => {
    const result = runCli(['--output', 'TSV', '--chunk-size', '-1'], '');
    expect(result.status).not.to.equal(0);
  });

  it('fails when an explicitly requested feature file cannot be read', () => {
    const result = runCli(['--variant', '1-100-A-C', '--bed-file', 'missing-fixture.bed'], '');
    expect(result.status).not.to.equal(0);
  });

  it('fails when the requested output cannot be saved', () => {
    const result = runCli(
      ['--variant', '1-100-A-C', '--save', 'missing-directory/result.json'],
      ''
    );
    expect(result.status).not.to.equal(0);
  });

  it('streams complete VCF records with original multiallelic sample fields', () => {
    const input = path.join(directory, 'input.vcf');
    const output = path.join(directory, 'output.vcf');
    const lines = [
      '##fileformat=VCFv4.2',
      '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
      '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tchild',
      '1\t100\tfirst\tA\tC,G\t50\tPASS\t.\tGT\t1|2',
      '1\t200\tsecond\tA\tC\t60\tPASS\t.\tGT\t0/1',
    ];
    fs.writeFileSync(input, lines.join('\n') + '\n');
    const result = runCli(
      ['--stream', '--vcf-input', input, '--output', 'VCF', '--chunk-size', '1', '--save', output],
      ''
    );
    expect(result.status, result.stderr).to.equal(0);
    const saved = fs.readFileSync(output, 'utf8');
    expect(saved.split('\n').filter((line) => line.startsWith('#CHROM'))).to.have.length(1);
    const records = saved.split('\n').filter((line) => line && !line.startsWith('#'));
    expect(records).to.have.length(2);
    for (let i = 0; i < records.length; i++) {
      const actual = records[i].split('\t');
      const original = lines[i + 3].split('\t');
      expect(actual.slice(0, 7)).to.deep.equal(original.slice(0, 7));
      expect(actual.slice(8)).to.deep.equal(original.slice(8));
      expect(actual[7]).to.include('VL_CSQ=');
    }
  });

  it('refuses to stream onto its own input through any name of the file', () => {
    const input = path.join(directory, 'input.vcf');
    const content =
      '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n1\t100\t.\tA\tC\t.\t.\t.\n';
    fs.writeFileSync(input, content);
    const symlink = path.join(directory, 'symlink.vcf');
    const hardlink = path.join(directory, 'hardlink.vcf');
    fs.symlinkSync(input, symlink);
    fs.linkSync(input, hardlink);
    for (const save of [input, symlink, hardlink]) {
      const result = runCli(
        ['--stream', '--vcf-input', input, '--output', 'VCF', '--save', save],
        ''
      );
      expect(result.status).not.to.equal(0);
      expect(result.stderr).to.include('same file');
      expect(fs.readFileSync(input, 'utf8')).to.equal(content);
    }
  });

  it('writes the same pretty JSON to a file and to stdout', () => {
    const output = path.join(directory, 'result.json');
    for (const format of ['JSON', 'SCHEMA']) {
      const args = ['--variants', '1-100-A-C,1-200-A-C', '--output', format];
      const saved = runCli([...args, '--save', output], '');
      expect(saved.status, saved.stderr).to.equal(0);
      const file = fs.readFileSync(output, 'utf8');
      expect(file).to.equal(JSON.stringify(JSON.parse(file), null, 2));
      const printed = runCli(args, '').stdout;
      expect(printed).to.equal(JSON.stringify(JSON.parse(printed), null, 2) + '\n');
      expect(JSON.parse(printed).annotationData).to.deep.equal(JSON.parse(file).annotationData);
    }
  });

  it('emits exactly one compact JSON document per stdin chunk', () => {
    const result = runCli(['--output', 'JSON', '--chunk-size', '1'], '1-100-A-C\n1-200-A-C\n');
    expect(result.status, result.stderr).to.equal(0);
    const records = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records.map((record) => record.annotationData[0].variantKey)).to.deep.equal([
      '1-100-A-C',
      '1-200-A-C',
    ]);
  });

  it('preserves a header-only VCF and rejects inheritance in bounded mode', () => {
    const input = path.join(directory, 'empty.vcf');
    fs.writeFileSync(
      input,
      '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n'
    );
    const args = ['--stream', '--vcf-input', input, '--output', 'VCF'];
    const result = runCli(args, '');
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.include('#CHROM');
    const invalid = runCli([...args, '--calculate-inheritance'], '');
    expect(invalid.status).not.to.equal(0);
    expect(invalid.stderr).to.include('Inheritance requires full-file');
  });

  it('honors configuration values when CLI flags are absent', () => {
    const config = path.join(directory, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ output: 'TSV', variant: '1-100-A-C' }));
    const result = runCli(['--config', config], '');
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.match(/^OriginalInput\t/);
  });

  it('writes compact single-line JSON and SCHEMA to stdout and --save when --compact-json is set', () => {
    const output = path.join(directory, 'compact.json');
    for (const format of ['JSON', 'SCHEMA']) {
      const baseArgs = ['--variants', '1-100-A-C,1-200-A-C', '--output', format];
      const pretty = runCli(baseArgs, '');
      expect(pretty.status, pretty.stderr).to.equal(0);

      const saved = runCli([...baseArgs, '--compact-json', '--save', output], '');
      expect(saved.status, saved.stderr).to.equal(0);
      const file = fs.readFileSync(output, 'utf8');
      expect(file).to.not.include('\n');
      expect(file).to.equal(JSON.stringify(JSON.parse(file)));

      const printed = runCli([...baseArgs, '--compact-json'], '');
      expect(printed.status, printed.stderr).to.equal(0);
      expect(printed.stdout.trimEnd()).to.not.include('\n');
      expect(printed.stdout).to.equal(JSON.stringify(JSON.parse(printed.stdout)) + '\n');
      expect(JSON.parse(printed.stdout).annotationData).to.deep.equal(
        JSON.parse(pretty.stdout).annotationData
      );
      expect(JSON.parse(file).annotationData).to.deep.equal(
        JSON.parse(pretty.stdout).annotationData
      );
    }
  });

  it('combines --compact-json with --filter, --pick-output, config files, and --stream', () => {
    const config = path.join(directory, 'compact-config.json');
    fs.writeFileSync(
      config,
      JSON.stringify({ output: 'JSON', variants: '1-100-A-C,1-200-A-C', compactJson: true })
    );
    const fromConfig = runCli(
      [
        '--config',
        config,
        '--pick-output',
        '--filter',
        JSON.stringify({ variantKey: { eq: '1-100-A-C' } }),
      ],
      ''
    );
    expect(fromConfig.status, fromConfig.stderr).to.equal(0);
    expect(fromConfig.stdout.trimEnd()).to.not.include('\n');
    const parsed = JSON.parse(fromConfig.stdout);
    expect(parsed.annotationData).to.have.length(1);
    expect(parsed.annotationData[0].variantKey).to.equal('1-100-A-C');
    expect(parsed.annotationData[0].transcript_consequences).to.deep.equal([
      { transcript_id: 'T', consequence_terms: ['missense_variant'], pick: 1 },
    ]);

    const overridden = runCli(['--config', config, '--no-compact-json'], '');
    expect(overridden.status, overridden.stderr).to.equal(0);
    expect(overridden.stdout).to.equal(
      JSON.stringify(JSON.parse(overridden.stdout), null, 2) + '\n'
    );

    const vcf = path.join(directory, 'stream.vcf');
    fs.writeFileSync(
      vcf,
      '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n1\t100\t.\tA\tC\t.\t.\t.\n'
    );
    const streamed = runCli(
      ['--stream', '--vcf-input', vcf, '--output', 'JSON', '--compact-json'],
      ''
    );
    expect(streamed.status, streamed.stderr).to.equal(0);
    const lines = streamed.stdout.trim().split('\n');
    expect(lines).to.have.length(1);
    expect(JSON.parse(lines[0]).annotationData[0].variantKey).to.equal('1-100-A-C');
  });

  it('retains the picked consequence across file, stdin, and --stream modes and overrides pick=1', () => {
    const fileRes = runCli(
      ['--variant', '1-100-A-C', '--output', 'JSON', '--pick-output', '--vep_params', 'pick=1'],
      ''
    );
    expect(fileRes.status, fileRes.stderr).to.equal(0);
    const fileParsed = JSON.parse(fileRes.stdout);
    expect(fileParsed.annotationData[0].transcript_consequences).to.deep.equal([
      { transcript_id: 'T', consequence_terms: ['missense_variant'], pick: 1 },
    ]);

    const stdinRes = runCli(
      ['--output', 'JSON', '--pick-output', '--vep_params', 'pick=1'],
      '1-100-A-C\n'
    );
    expect(stdinRes.status, stdinRes.stderr).to.equal(0);
    const stdinParsed = JSON.parse(stdinRes.stdout.trim());
    expect(stdinParsed.annotationData[0].transcript_consequences).to.deep.equal([
      { transcript_id: 'T', consequence_terms: ['missense_variant'], pick: 1 },
    ]);

    const vcf = path.join(directory, 'pick-stream.vcf');
    fs.writeFileSync(
      vcf,
      '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n1\t100\t.\tA\tC\t.\t.\t.\n'
    );
    const streamRes = runCli(
      [
        '--stream',
        '--vcf-input',
        vcf,
        '--output',
        'JSON',
        '--pick-output',
        '--vep_params',
        'pick=1',
      ],
      ''
    );
    expect(streamRes.status, streamRes.stderr).to.equal(0);
    const streamParsed = JSON.parse(streamRes.stdout.trim());
    expect(streamParsed.annotationData[0].transcript_consequences).to.deep.equal([
      { transcript_id: 'T', consequence_terms: ['missense_variant'], pick: 1 },
    ]);
  });
});
