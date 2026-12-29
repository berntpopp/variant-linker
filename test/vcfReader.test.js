'use strict';

const chai = require('chai');
const expect = chai.expect;
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readVariantsFromVcf, parseVcfText } = require('../src/vcfReader');

describe('VCF Reader', () => {
  let tempDir;
  let testVcfPath;

  const mockVcfContent = `##fileformat=VCFv4.2
##reference=GRCh38
##contig=<ID=1,length=248956422>
##contig=<ID=2,length=242193529>
##INFO=<ID=DP,Number=1,Type=Integer,Description="Total Depth">
##INFO=<ID=AF,Number=A,Type=Float,Description="Allele Frequency">
##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">
#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tSAMPLE1
1\t12345\t.\tA\tG\t.\tPASS\tDP=50;AF=0.5\tGT\t0/1
2\t23456\t.\tT\tC,G\t.\tPASS\tDP=60;AF=0.3,0.1\tGT\t0/1
`;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-vcf-reader-'));
    testVcfPath = path.join(tempDir, 'test.vcf');
    fs.writeFileSync(testVcfPath, mockVcfContent, 'utf8');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('should parse variants from a VCF file', async () => {
    const result = await readVariantsFromVcf(testVcfPath);

    expect(result).to.be.an('object');
    expect(result.variantsToProcess).to.be.an('array');
    expect(result.vcfRecordMap).to.be.instanceOf(Map);
    expect(result.headerText).to.be.a('string');
    expect(result.headerLines).to.be.an('array');

    expect(result.variantsToProcess).to.have.lengthOf(3);
    expect(result.variantsToProcess).to.include('1-12345-A-G');
    expect(result.variantsToProcess).to.include('2-23456-T-C');
    expect(result.variantsToProcess).to.include('2-23456-T-G');

    expect(result.vcfRecordMap.size).to.equal(3);
    expect(result.vcfRecordMap.has('1-12345-A-G')).to.be.true;
    expect(result.vcfRecordMap.has('2-23456-T-C')).to.be.true;
    expect(result.vcfRecordMap.has('2-23456-T-G')).to.be.true;

    expect(result.headerLines).to.have.lengthOf(8);

    expect(result).to.have.property('samples');
    expect(result.samples).to.be.an('array');
    expect(result.samples).to.have.lengthOf(1);
    expect(result.samples[0]).to.equal('SAMPLE1');

    const variant1Record = result.vcfRecordMap.get('1-12345-A-G');
    expect(variant1Record).to.be.an('object');
    expect(variant1Record).to.have.property('genotypes');
    expect(variant1Record.genotypes).to.be.instanceOf(Map);
    expect(variant1Record.genotypes.has('SAMPLE1')).to.be.true;
    expect(result.headerLines[0]).to.equal('##fileformat=VCFv4.2');
    expect(result.headerLines[7]).to.equal(
      '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tSAMPLE1'
    );
  });

  it('should handle missing fileformat header gracefully', async () => {
    const noFileformatPath = path.join(tempDir, 'no-fileformat.vcf');
    const mockVcfContentWithoutFileformat = `##reference=GRCh38
##contig=<ID=1,length=248956422>
#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO
1\t12345\t.\tA\tG\t.\tPASS\tDP=50;AF=0.5
`;
    fs.writeFileSync(noFileformatPath, mockVcfContentWithoutFileformat, 'utf8');

    const result = await readVariantsFromVcf(noFileformatPath);

    expect(result).to.be.an('object');
    expect(result.variantsToProcess).to.be.an('array');
    expect(result.headerLines).to.be.an('array');
    expect(result.headerLines).to.have.lengthOf(3);
    expect(result.headerLines[0]).to.equal('##reference=GRCh38');
  });

  it('should throw an error if the VCF file does not exist', async () => {
    const missingPath = path.join(tempDir, 'missing.vcf');

    try {
      await readVariantsFromVcf(missingPath);
      expect.fail('Should have thrown an error');
    } catch (error) {
      expect(error.message).to.include('VCF file not found');
    }
  });
});

describe('VCF Reader original record contract', () => {
  // Reference-only and flag/escape cases exercise the fields the VCF serializer reads back.
  const vcfText = [
    '##fileformat=VCFv4.2',
    '##INFO=<ID=DP,Number=1,Type=Integer,Description="Total Depth">',
    '##INFO=<ID=DB,Number=0,Type=Flag,Description="dbSNP membership">',
    '##INFO=<ID=STR,Number=.,Type=String,Description="Free text">',
    '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1',
    'chr1\t100\trs1;rs2\tA\tG\t29.5\tPASS\tDP=14;DB;STR=a%3Ab\tGT\t0|1',
    '',
  ].join('\n');

  /** The fields the formatter and public typedef contract on; parser internals are excluded. */
  const columnFields = ['ALT', 'CHROM', 'FILTER', 'FORMAT', 'ID', 'INFO', 'POS', 'QUAL', 'REF'];

  it('carries exactly the VCF column fields, without parser internals', () => {
    const { vcfRecordMap } = parseVcfText(vcfText);
    const entry = vcfRecordMap.get('chr1-100-A-G');
    expect(entry).to.be.an('object');
    expect(Object.keys(entry.originalRecord).sort()).to.deep.equal(columnFields);
    expect(Object.getPrototypeOf(entry.originalRecord)).to.equal(Object.prototype);
  });

  it('preserves the parsed column values', () => {
    const { vcfRecordMap } = parseVcfText(vcfText);
    const record = vcfRecordMap.get('chr1-100-A-G').originalRecord;
    expect(record.CHROM).to.equal('chr1');
    expect(record.POS).to.equal(100);
    expect(record.ID).to.deep.equal(['rs1', 'rs2']);
    expect(record.REF).to.equal('A');
    expect(record.ALT).to.deep.equal(['G']);
    expect(record.QUAL).to.equal(29.5);
    expect(record.FILTER).to.equal('PASS');
    expect(record.FORMAT).to.equal('GT');
    expect(record.INFO.DP).to.deep.equal([14]);
    expect(record.INFO.DB).to.equal(true);
    expect(record.INFO.STR).to.deep.equal(['a:b']);
  });
});
