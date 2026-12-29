'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nock = require('nock');

const { analyzeVariant } = require('../src/variantLinkerCore');
const { readVariantsFromVcf, parseVcfText } = require('../src/vcfReader');
const { parsePedigreeText } = require('../src/pedReader');
const apiConfig = require('../config/apiConfig.json');
const qcDefaults = require('../config/inheritanceQc.json');
const { attachDeNovoQcWarnings } = require('../src/inheritance/callQc');

const apiBaseUrl = process.env.ENSEMBL_BASE_URL || apiConfig.ensembl.baseUrl;
const vepEndpoint = apiConfig.ensembl.endpoints.vepRegions;

const TRIO_PED = [
  'FAM1\tCHILD\tFATHER\tMOTHER\t1\t2',
  'FAM1\tFATHER\t0\t0\t1\t1',
  'FAM1\tMOTHER\t0\t0\t2\t1',
].join('\n');

const VCF_HEADER = [
  '##fileformat=VCFv4.2',
  '##FILTER=<ID=PASS,Description="All filters passed">',
  '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
  '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read Depth">',
  '##FORMAT=<ID=GQ,Number=1,Type=Integer,Description="Genotype Quality">',
  '##FORMAT=<ID=AD,Number=R,Type=Integer,Description="Allelic Depths">',
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tCHILD\tMOTHER\tFATHER',
].join('\n');

function mockVepPost() {
  return nock(apiBaseUrl)
    .post(vepEndpoint)
    .query(true)
    .reply(200, (_uri, body) =>
      (body.variants || []).map((variantInput) => {
        const [chrom, posStr, , ref, alt] = variantInput.split(' ');
        const pos = Number(posStr);
        return {
          input: variantInput,
          id: `${chrom}_${pos}_${ref}_${alt}`,
          assembly_name: 'GRCh38',
          seq_region_name: chrom,
          start: pos,
          end: pos,
          allele_string: `${ref}/${alt}`,
          most_severe_consequence: 'missense_variant',
          transcript_consequences: [
            {
              gene_symbol: `GENE_${chrom}_${pos}`,
              transcript_id: 'ENST00000303395',
              consequence_terms: ['missense_variant'],
              impact: 'MODERATE',
              variant_allele: alt,
            },
          ],
        };
      })
    );
}

async function runVcfAnalysis(tmpDir, vcfLines, extraParams = {}) {
  const vcfPath = path.join(tmpDir, `trio-${Date.now()}-${Math.random()}.vcf`);
  fs.writeFileSync(vcfPath, `${VCF_HEADER}\n${vcfLines.join('\n')}\n`, 'utf8');
  const vcf = await readVariantsFromVcf(vcfPath);
  const pedigreeData = parsePedigreeText(TRIO_PED);
  return analyzeVariant({
    vcfInput: vcfPath,
    variants: vcf.variantsToProcess,
    vcfRecordMap: vcf.vcfRecordMap,
    vcfHeaderLines: vcf.headerLines,
    samples: vcf.samples,
    pedigreeData,
    calculateInheritance: true,
    output: 'JSON',
    cache: false,
    vepOptions: {},
    ...extraParams,
  });
}

describe('Additive lazy FORMAT de novo QC warnings (Track 2D)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vl-qc-'));
    nock.cleanAll();
  });

  afterEach(() => {
    nock.cleanAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('loads tunable thresholds from config/inheritanceQc.json', () => {
    for (const key of [
      'minDepth',
      'minGq',
      'maxParentalAltReads',
      'maxParentalVaf',
      'minChildHetVaf',
      'maxChildHetVaf',
    ]) {
      assert.equal(typeof qcDefaults[key], 'number', `Expected numeric threshold ${key}`);
      assert.ok(Number.isFinite(qcDefaults[key]), `Expected finite threshold ${key}`);
    }
  });

  it('emits no qcWarnings for a clean trio de_novo call', async () => {
    mockVepPost();
    const res = await runVcfAnalysis(tmpDir, [
      '1\t100000\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:40:99:20,20\t0/0:35:99:35,0\t0/0:38:99:38,0',
    ]);
    const inh = res.annotationData[0].deducedInheritancePattern;
    assert.equal(inh.prioritizedPattern, 'de_novo');
    assert.equal(inh.qcWarnings, undefined);
  });

  it('emits additive warnings for low parental DP/GQ without downgrading de_novo', async () => {
    mockVepPost();
    const res = await runVcfAnalysis(tmpDir, [
      '1\t100001\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:30:99:15,15\t0/0:6:12:6,0\t0/0:8:15:8,0',
    ]);
    const inh = res.annotationData[0].deducedInheritancePattern;
    assert.equal(inh.prioritizedPattern, 'de_novo');
    assert.deepEqual(inh.qcWarnings, [
      'low_mother_dp',
      'low_mother_gq',
      'low_father_dp',
      'low_father_gq',
    ]);
  });

  it('emits warnings for parental mosaic ALT reads and VAF on de_novo and de_novo_candidate', async () => {
    mockVepPost();
    const res = await runVcfAnalysis(
      tmpDir,
      [
        '1\t100002\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:30:99:15,15\t0/0:30:99:27,3\t0/0:30:99:30,0',
        '1\t100003\t.\tC\tT\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:5:10:3,2\t0/0:30:99:30,0\t./.:.:.:.',
      ],
      {
        pedigreeData: null,
        sampleMap: { index: 'CHILD', mother: 'MOTHER', father: 'FATHER' },
      }
    );
    const [mosaic, candidate] = res.annotationData;
    assert.equal(mosaic.deducedInheritancePattern.prioritizedPattern, 'de_novo');
    assert.deepEqual(mosaic.deducedInheritancePattern.qcWarnings, [
      'mother_alt_reads',
      'high_mother_vaf',
    ]);
    assert.equal(candidate.deducedInheritancePattern.prioritizedPattern, 'de_novo_candidate');
    assert.deepEqual(candidate.deducedInheritancePattern.qcWarnings, [
      'low_child_dp',
      'low_child_gq',
    ]);
  });

  it('detects skewed child het VAF via AD[altIndex] / sum(AD), never AD[altIndex] / DP', async () => {
    mockVepPost();
    // Child DP=100, AD=10,10 -> sum(AD)=20 -> VAF=0.5 (clean!), whereas AD[1]/DP=0.10 would falsely warn.
    // Second variant: Child DP=40, AD=36,4 -> sum(AD)=40 -> VAF=0.10 (skewed low).
    // Third variant: Child DP=40, AD=4,36 -> sum(AD)=40 -> VAF=0.90 (skewed high).
    // Fourth variant: Child hom-alt 1/1 with AD=0,40 -> not het, so no skewed_child_vaf.
    const res = await runVcfAnalysis(tmpDir, [
      '1\t100010\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:100:99:10,10\t0/0:30:99:30,0\t0/0:30:99:30,0',
      '1\t100011\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:40:99:36,4\t0/0:30:99:30,0\t0/0:30:99:30,0',
      '1\t100012\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:40:99:4,36\t0/0:30:99:30,0\t0/0:30:99:30,0',
      '1\t100013\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t1/1:40:99:0,40\t0/0:30:99:30,0\t0/0:30:99:30,0',
    ]);
    assert.equal(res.annotationData[0].deducedInheritancePattern.qcWarnings, undefined);
    assert.deepEqual(res.annotationData[1].deducedInheritancePattern.qcWarnings, [
      'skewed_child_vaf',
    ]);
    assert.deepEqual(res.annotationData[2].deducedInheritancePattern.qcWarnings, [
      'skewed_child_vaf',
    ]);
    assert.equal(res.annotationData[3].deducedInheritancePattern.qcWarnings, undefined);
  });

  it('projects multiallelic AD strictly via AD[altIndex] (altIndex = 2) over sum(AD)', async () => {
    mockVepPost();
    // Multiallelic A -> T,G:
    // ALT1 (T, altIndex=1): inherited from mother (0/1 in child, 0/1 in mother) -> not de_novo.
    // ALT2 (G, altIndex=2): de_novo in child (1/2 -> projected 0/1; parents 0/1 & 0/0 -> projected 0/0 & 0/0).
    // Mother AD=15,15,0 -> AD[1]=15 (ALT1), AD[2]=0 (ALT2)! Must NOT warn on mother_alt_reads!
    // Father AD=27,0,3 -> AD[2]=3 -> MUST warn father_alt_reads and high_father_vaf (3/30=0.10).
    // Child AD=0,15,15 -> sum(AD)=30, AD[2]=15 -> VAF=0.50 (clean).
    const res = await runVcfAnalysis(tmpDir, [
      '1\t100020\t.\tA\tT,G\t100\tPASS\t.\tGT:DP:GQ:AD\t1/2:30:99:0,15,15\t0/1:30:99:15,15,0\t0/0:30:99:27,0,3',
    ]);
    const alt1 = res.annotationData.find((a) => a.variantKey === '1-100020-A-T');
    const alt2 = res.annotationData.find((a) => a.variantKey === '1-100020-A-G');
    assert.ok(alt1 && alt2);
    assert.notEqual(alt1.deducedInheritancePattern.prioritizedPattern, 'de_novo');
    assert.equal(alt1.deducedInheritancePattern.qcWarnings, undefined);
    assert.equal(alt2.deducedInheritancePattern.prioritizedPattern, 'de_novo');
    assert.deepEqual(alt2.deducedInheritancePattern.qcWarnings, [
      'father_alt_reads',
      'high_father_vaf',
    ]);
  });

  it('guards sum(AD) === 0 without NaN or spurious VAF warnings', async () => {
    mockVepPost();
    const res = await runVcfAnalysis(tmpDir, [
      '1\t100030\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:20:50:0,0\t0/0:20:50:0,0\t0/0:20:50:0,0',
    ]);
    const inh = res.annotationData[0].deducedInheritancePattern;
    assert.equal(inh.prioritizedPattern, 'de_novo');
    assert.equal(inh.qcWarnings, undefined);
  });

  it('treats missing or "." FORMAT subfields as not assessed (no warnings emitted)', async () => {
    mockVepPost();
    const res = await runVcfAnalysis(tmpDir, [
      '1\t100040\t.\tA\tG\t100\tPASS\t.\tGT\t0/1\t0/0\t0/0',
      '1\t100041\t.\tC\tT\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:.:.:.\t0/0:.:.:.\t0/0:.:.:.',
    ]);
    assert.equal(res.annotationData[0].deducedInheritancePattern.prioritizedPattern, 'de_novo');
    assert.equal(res.annotationData[0].deducedInheritancePattern.qcWarnings, undefined);
    assert.equal(res.annotationData[1].deducedInheritancePattern.prioritizedPattern, 'de_novo');
    assert.equal(res.annotationData[1].deducedInheritancePattern.qcWarnings, undefined);
  });

  it('evaluates duplicate VCF records and deduplicates warnings across observations', async () => {
    mockVepPost();
    const res = await runVcfAnalysis(tmpDir, [
      '1\t100050\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:30:99:15,15\t0/0:30:99:30,0\t0/0:30:99:30,0',
      '1\t100050\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:30:99:15,15\t0/0:30:99:30,0\t0/0:5:10:5,0',
    ]);
    assert.equal(res.annotationData.length, 1);
    const inh = res.annotationData[0].deducedInheritancePattern;
    assert.equal(inh.prioritizedPattern, 'de_novo');
    assert.deepEqual(inh.qcWarnings, ['low_father_dp', 'low_father_gq']);
  });

  it('resolves vcfRecordMap entries for hg19tohg38 lifted variant keys', async () => {
    // Mock Phase 1 /map (GRCh37 -> GRCh38)
    nock('https://grch37.rest.ensembl.org')
      .get('/map/human/GRCh37/17:7578406-7578406/GRCh38')
      .query(true)
      .reply(200, {
        mappings: [
          {
            original: { seq_region_name: '17', start: 7578406, end: 7578406, strand: 1 },
            mapped: {
              seq_region_name: '17',
              start: 7675088,
              end: 7675088,
              strand: 1,
              coord_system: 'chromosome',
            },
          },
        ],
      });
    // Mock Phase 2 /sequence/region/human/17:7675088..7675088:1 on GRCh38
    nock(apiBaseUrl)
      .get('/sequence/region/human/17:7675088..7675088:1')
      .query(true)
      .reply(200, { seq: 'C' });
    // Mock VEP POST on GRCh38
    mockVepPost();

    const res = await runVcfAnalysis(
      tmpDir,
      [
        '17\t7578406\t.\tC\tA\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:30:99:15,15\t0/0:4:9:4,0\t0/0:30:99:30,0',
      ],
      { assembly: 'hg19tohg38' }
    );
    const ann = res.annotationData[0];
    assert.equal(ann.variantKey, '17-7675088-C-A');
    assert.equal(ann.originalVariantKey, '17-7578406-C-A');
    assert.equal(ann.deducedInheritancePattern.prioritizedPattern, 'de_novo');
    assert.deepEqual(ann.deducedInheritancePattern.qcWarnings, ['low_mother_dp', 'low_mother_gq']);
  });

  it('never parses originalLine for non-de-novo variants', () => {
    const vcfText = [
      VCF_HEADER,
      '1\t200000\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:5:5:1,4\t0/1:5:5:1,4\t0/0:5:5:5,0',
    ].join('\n');
    const parsed = parseVcfText(vcfText);
    const entry = parsed.vcfRecordMap.get('1-200000-A-G');
    let touched = false;
    Object.defineProperty(entry, 'originalLine', {
      get() {
        touched = true;
        throw new Error('originalLine must not be read for non-de-novo records');
      },
    });
    const annotations = [
      {
        variantKey: '1-200000-A-G',
        deducedInheritancePattern: {
          prioritizedPattern: 'autosomal_dominant',
          possiblePatterns: ['autosomal_dominant'],
          segregationStatus: { autosomal_dominant: 'consistent' },
        },
      },
    ];
    attachDeNovoQcWarnings(annotations, {
      vcfRecordMap: parsed.vcfRecordMap,
      vcfHeaderLines: parsed.headerLines,
      samples: parsed.samples,
      pedigreeData: parsePedigreeText(TRIO_PED),
      sampleMap: null,
    });
    assert.equal(touched, false);
    assert.equal(annotations[0].deducedInheritancePattern.qcWarnings, undefined);
  });

  it('respects informative parents on non-PAR X and Y chromosomes', async () => {
    mockVepPost();
    // Male child (sex=1 in TRIO_PED): on non-PAR X, only mother is informative (father transmits Y).
    // On Y, only father is informative (mother has no Y).
    const res = await runVcfAnalysis(tmpDir, [
      'X\t50100000\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t1\t0/0:30:99:30,0\t0:2:5:2,0',
      'Y\t15000000\t.\tC\tT\t100\tPASS\t.\tGT:DP:GQ:AD\t1:30:99:0,30\t./.:0:0:0,0\t0:30:99:30,0',
    ]);
    assert.equal(res.annotationData[0].deducedInheritancePattern.prioritizedPattern, 'de_novo');
    assert.equal(res.annotationData[0].deducedInheritancePattern.qcWarnings, undefined);
    assert.equal(res.annotationData[1].deducedInheritancePattern.prioritizedPattern, 'de_novo');
    assert.equal(res.annotationData[1].deducedInheritancePattern.qcWarnings, undefined);
  });

  it('preserves default CSV, TSV, and VCF output columns and GT values', async () => {
    mockVepPost();
    const csv = await runVcfAnalysis(
      tmpDir,
      [
        '1\t100060\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:30:99:15,15\t0/0:5:10:5,0\t0/0:30:99:30,0',
      ],
      { output: 'CSV' }
    );
    const header = csv.split('\n')[0];
    assert.ok(!header.includes('qcWarnings'));
    assert.ok(csv.includes('de_novo'));

    mockVepPost();
    const vcfOut = await runVcfAnalysis(
      tmpDir,
      [
        '1\t100060\t.\tA\tG\t100\tPASS\t.\tGT:DP:GQ:AD\t0/1:30:99:15,15\t0/0:5:10:5,0\t0/0:30:99:30,0',
      ],
      { output: 'VCF' }
    );
    const dataLine = vcfOut.split('\n').find((line) => line.startsWith('1\t100060\t'));
    assert.ok(dataLine);
    assert.ok(dataLine.includes('VL_DED_INH=de_novo'));
    assert.ok(dataLine.endsWith('\t0/1:30:99:15,15\t0/0:5:10:5,0\t0/0:30:99:30,0'));
  });
});
