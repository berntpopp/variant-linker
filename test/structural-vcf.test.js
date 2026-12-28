'use strict';
const assert = require('node:assert/strict');
const sinon = require('sinon');
const axios = require('axios');
const { analyzeVariant } = require('../src/variantLinkerCore');
const { parseVcfText } = require('../src/vcfReader');
const { formatAnnotationsToVcf } = require('../src/vcfFormatter');

const HEADER = '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO';
/** @param {string[]} rows CHROM POS REF ALT INFO, space separated */
const parse = (...rows) =>
  parseVcfText(
    [
      HEADER,
      ...rows.map((row) =>
        row.replace(/^(\S+) (\S+) (\S+) (\S+) (\S+)$/, '$1\t$2\t.\t$3\t$4\t.\t.\t$5')
      ),
    ].join('\n')
  );
const keys = (...rows) => parse(...rows).variantsToProcess;

describe('Structural variants from VCF', () => {
  let post;
  beforeEach(() => {
    post = sinon.stub(axios, 'post').callsFake(async (_url, body) => ({
      data: body.variants.map((input) => ({ input, marker: input })),
    }));
  });
  afterEach(() => sinon.restore());
  const analyze = (vcf, output = 'JSON') =>
    analyzeVariant({
      vcfInput: true,
      variants: vcf.variantsToProcess,
      vcfRecordMap: vcf.vcfRecordMap,
      vcfHeaderLines: vcf.headerLines,
      output,
    });
  const sent = () => post.args.flatMap(([, body]) => body.variants);

  it('keeps the identity of small variants, breakends and spanning deletions', () => {
    assert.deepEqual(
      keys('1 5 A G,AT,* END=9;SVLEN=1,1,1', '2 5 G N[chr2:321681[ SVTYPE=BND', '3 5 G <*> END=90'),
      ['1-5-A-G', '1-5-A-AT', '1-5-A-*', '2-5-G-N[chr2:321681[', '3-5-G-<*>']
    );
  });
  it('gives deletions of different length their own key and annotation', async () => {
    const result = await analyze(
      parse('1 100 G <DEL> SVTYPE=DEL;END=200', '1 100 G <DEL> SVTYPE=DEL;END=900')
    );
    assert.deepEqual(sent(), [
      '1 100 . G <DEL> . . SVTYPE=DEL;END=200',
      '1 100 . G <DEL> . . SVTYPE=DEL;END=900',
    ]);
    assert.deepEqual(
      result.annotationData.map(({ variantKey, marker }) => [variantKey, marker]),
      [
        ['1-100-G-<DEL>-200', sent()[0]],
        ['1-100-G-<DEL>-900', sent()[1]],
      ]
    );
  });
  it('derives END from SVLEN and uses the length of each allele', () => {
    assert.deepEqual(keys('1 100 G <DEL> SVLEN=-50', '1 100 G <DUP:TANDEM> END=.;SVLEN=60'), [
      '1-100-G-<DEL>-150',
      '1-100-G-<DUP:TANDEM>-160',
    ]);
    assert.deepEqual(keys('1 100 G <DEL>,<DUP>,A END=200;SVLEN=-50,100,0'), [
      '1-100-G-<DEL>-150',
      '1-100-G-<DUP>-200',
      '1-100-G-A',
    ]);
    assert.deepEqual(keys('1 100 G <CN0>,<CN2> END=200'), [
      '1-100-G-<CN0>-200',
      '1-100-G-<CN2>-200',
    ]);
  });
  it('places insertions at POS and distinguishes them by length', async () => {
    const vcf = parse(
      '1 100 G <INS> SVLEN=300',
      '1 100 G <INS:ME:ALU> SVLEN=500',
      '1 100 G <INS> .'
    );
    assert.deepEqual(vcf.variantsToProcess, [
      '1-100-G-<INS>-100-300',
      '1-100-G-<INS:ME:ALU>-100-500',
      '1-100-G-<INS>-100',
    ]);
    await analyze(vcf);
    assert.equal(sent()[0], '1 100 . G <INS> . . SVTYPE=INS;END=100');
  });
  it('reports a missing or impossible span without asking VEP', async () => {
    const result = await analyze(
      parse('1 100 G <DUP> SVTYPE=DUP', '1 300 G <DEL> END=300', '1 400 A G .')
    );
    assert.deepEqual(sent(), ['1 400 . A G . . .']);
    assert.match(result.annotationData[0].error, /<DUP>.*END or SVLEN/);
    assert.match(result.annotationData[1].error, /<DEL>.*END or SVLEN/);
    assert.equal(result.annotationData[2].error, undefined);
    post.resetHistory();
    assert.equal((await analyze(parse('1 100 G <DUP> .'))).annotationData.length, 1);
    assert.equal(post.callCount, 0);
  });
  it('sends contigs and breakends that contain hyphens intact', async () => {
    await analyze(
      parse('HLA-A*01:01 5 G A .', '17 5 G G]HLA-A*01:01:5] SVTYPE=BND', 'HLA-B 5 G <CN0> END=9')
    );
    assert.deepEqual(sent(), [
      'HLA-A*01:01 5 . G A . . .',
      '17 5 . G G]HLA-A*01:01:5] . . .',
      'HLA-B 5 . G <CN0> . . SVTYPE=CNV;END=9',
    ]);
  });
  it('writes each annotation back to its own record and allele', async () => {
    post.callsFake(async (_url, body) => ({
      data: body.variants.map((input) => ({
        input,
        transcript_consequences: [
          { gene_symbol: `G${input.split('END=')[1]}`, consequence_terms: ['x'] },
        ],
      })),
    }));
    const output = await analyze(
      parse(
        '1 100 G <DEL> END=200',
        '1 100 G <DEL> END=900',
        '1 100 G <DEL>,<DEL> END=400;SVLEN=-200,-300'
      ),
      'VCF'
    );
    const rows = output.split('\n').filter((line) => line && !line.startsWith('#'));
    assert.deepEqual(
      rows.map((row) => row.match(/G\d+/g)),
      [['G200'], ['G900'], ['G300', 'G400']]
    );
  });
  it('gives equal symbolic ALTs of one record their own inheritance', () => {
    const vcf = parse('1 100 G <DEL>,<DEL> END=400;SVLEN=-200,-300');
    const [first, second] = vcf.variantsToProcess;
    const output = formatAnnotationsToVcf(
      [
        { variantKey: first, deducedInheritancePattern: 'autosomal_dominant' },
        { variantKey: second, deducedInheritancePattern: 'de_novo' },
      ],
      vcf.vcfRecordMap,
      vcf.headerLines,
      ['Allele']
    );
    assert.match(output, /VL_DED_INH=autosomal_dominant,de_novo$/m);
  });
});
