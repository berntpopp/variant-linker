'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sinon = require('sinon');
const api = require('../src');
const { readVariantsFromVcf } = require('../src/vcfReader');
const { readPedigree } = require('../src/pedReader');
const { loadFeatures } = require('../src/featureParser');

describe('Public in-memory data parsers', () => {
  let directory;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-public-parsers-'));
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  it('shares VCF allele, genotype and original-record semantics with the file reader', async () => {
    const text =
      '##fileformat=VCFv4.2\n##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tchild\n1\t100\tmulti\tA\tC,G\t.\t.\t.\tGT\t1|2\n1\t200\tref\tA\t.\t.\t.\t.\tGT\t0/0\n';
    const file = path.join(directory, 'input.vcf');
    fs.writeFileSync(file, text);
    const memory = api.parseVcfText(text),
      disk = await readVariantsFromVcf(file);
    const shape = (parsed) => ({
      variants: parsed.variantsToProcess,
      headers: parsed.headerLines,
      samples: parsed.samples,
      entries: [...parsed.vcfRecordMap].map(([key, value]) => ({
        key,
        line: value.originalLine,
        genotypes: [...value.genotypes],
        altIndex: value.altIndex,
      })),
    });
    assert.deepEqual(shape(memory), shape(disk));
    const output = api.formatAnnotationsToVcf([], memory.vcfRecordMap, memory.headerLines, [
      'Allele',
    ]);
    assert.ok(output.includes('1\t200\tref\tA\t.\t.\t.\t.\tGT\t0/0'));
    assert.throws(() => api.parseVcfText('1\t100\t.\tA\tC'), /header/);
  });
  it('shares pedigree parsing and retains parent and affected-status information', async () => {
    const text = '# family\nfam child dad mom 1 2\nfam mom 0 0 2 1\nfam dad 0 0 1 1\n';
    const file = path.join(directory, 'family.ped');
    fs.writeFileSync(file, text);
    assert.deepEqual(api.parsePedigreeText(text), await readPedigree(file));
    assert.equal(api.parsePedigreeText(text).get('child').motherId, 'mom');
  });
  it('builds real interval trees and gene metadata from in-memory feature data', async () => {
    const bed = 'chr1\t100\t200\tregion\n';
    const genes = 'GENE1\n';
    const data = [{ symbol: 'GENE1', rank: 7 }];
    const bedPath = path.join(directory, 'regions.bed'),
      genePath = path.join(directory, 'genes.txt'),
      jsonPath = path.join(directory, 'genes.json');
    fs.writeFileSync(bedPath, bed);
    fs.writeFileSync(genePath, genes);
    fs.writeFileSync(jsonPath, JSON.stringify(data));
    const mapping = { identifier: 'symbol', dataFields: ['rank'] };
    const features = api.buildFeatures({
      beds: [{ source: bedPath, regions: api.parseBedText(bed) }],
      geneLists: [{ source: genePath, genes: api.parseGeneListText(genes, genePath) }],
      jsonGenes: [{ source: jsonPath, genes: api.parseJsonGenesData(data, mapping, jsonPath) }],
    });
    const disk = await loadFeatures({
      bedFile: [bedPath],
      geneList: [genePath],
      jsonGenes: [jsonPath],
      jsonGeneMapping: JSON.stringify(mapping),
    });
    const annotations = [100, 101, 200, 201].map((start) => ({
      seq_region_name: '1',
      start,
      end: start,
      transcript_consequences: [{ gene_symbol: 'GENE1' }],
    }));
    assert.deepEqual(
      api.annotateOverlaps(structuredClone(annotations), features),
      api.annotateOverlaps(structuredClone(annotations), disk)
    );
    assert.equal(features.featuresByChrom['1'].search(100, 100).length, 0);
    assert.equal(features.featuresByChrom['1'].search(101, 101).length, 1);
    assert.equal(features.geneSets.get('GENE1')[1].rank, 7);
  });
  it('matches mitochondrial regions regardless of chrM, M or MT naming', () => {
    for (const bedName of ['chrM', 'M', 'MT', 'chrMT']) {
      const features = api.buildFeatures({
        beds: [{ source: 'mt.bed', regions: api.parseBedText(`${bedName}\t3000\t4000\tmt`) }],
      });
      for (const name of ['MT', 'chrM', 'M']) {
        const [result] = api.annotateOverlaps(
          [{ seq_region_name: name, start: 3243, end: 3243 }],
          features
        );
        assert.equal(result.user_feature_overlap.length, 1, `${bedName} vs ${name}`);
        assert.equal(result.user_feature_overlap[0].chrom, 'MT');
      }
    }
  });
  it('reads space-separated BED lines and keeps spaces inside tab-separated names', () => {
    const warning = sinon.stub(console, 'warn');
    try {
      const regions = api.parseBedText('chr1 99  200 r1 7 +\nchr2\t99\t200\tmy region\n');
      assert.deepEqual(regions, [
        { chrom: '1', start: 99, end: 200, name: 'r1', score: 7, strand: '+' },
        { chrom: '2', start: 99, end: 200, name: 'my region', score: null, strand: null },
      ]);
      assert.equal(warning.callCount, 0);
    } finally {
      warning.restore();
    }
  });
  it('reports skipped malformed BED lines in one warning naming the file', async () => {
    const file = path.join(directory, 'bad.bed');
    fs.writeFileSync(file, '# comment\ntrack name=x\nchr1 5\nchr1\tx\t9\nchr1\t9\t5\nchr1\t1\t5\n');
    const warning = sinon.stub(console, 'warn');
    try {
      const features = await loadFeatures({ bedFile: [file] });
      assert.equal(features.featuresByChrom['1'].search(2, 5).length, 1);
      assert.equal(warning.callCount, 1);
      assert.match(warning.firstCall.args[0], /Skipped 3 malformed BED line.*bad\.bed/);
    } finally {
      warning.restore();
    }
  });
  it('exports feature defaults and independent inheritance analysis', () => {
    assert.equal(api.parseGeneListText('GENE1')[0].source, 'genes');
    assert.equal(
      api.parseJsonGenesData([{ id: 'GENE1' }], { identifier: 'id' })[0].source,
      'genes.json'
    );
    assert.throws(() => api.parseJsonGenesData([], {}), /identifier/);
    assert.throws(() => api.parseJsonGenesData(null, { identifier: 'id' }), /array or object/);
    assert.equal(typeof api.inheritance.analyzeInheritanceForSample, 'function');
    assert.equal(api.buildFeatures().geneSets.size, 0);
  });
});
