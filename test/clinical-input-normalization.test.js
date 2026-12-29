'use strict';
const assert = require('node:assert/strict');
const sinon = require('sinon');
const axios = require('axios');
const {
  detectInputFormat,
  hasTranscriptVersion,
  stripTranscriptVersion,
  normalizeClinicalInput,
} = require('../src/core/input');
const { parseVcfVariant } = require('../src/assemblyConverter');
const { processSingleVariant } = require('../src/core/singleVariant');
const { processBatchVariants } = require('../src/core/batchVariants');
const { performLiftover } = require('../src/core/liftover');
const { detectScoringFields } = require('../src/dataExtractor');

describe('Clinical input normalization, transcript fallback allowlist & coordinate syntax', () => {
  afterEach(() => sinon.restore());

  describe('Transcript-only fallback allowlist', () => {
    it('allows only transcript/protein accessions and never genomic NC_/NG_/NT_/NW_', () => {
      for (const allowed of [
        'NM_000059.4:c.5946del',
        'NR_123456.1:n.100A>G',
        'NP_000050.2:p.Val600Glu',
        'XM_047434208.1:c.540dup',
        'XR_001737579.2:n.10C>T',
        'ENST00000366667.8:c.803C>T',
        'ENSP00000354687.2:p.Val600Glu',
      ]) {
        assert.equal(hasTranscriptVersion(allowed), true, allowed);
        assert.notEqual(stripTranscriptVersion(allowed), allowed, allowed);
      }
      for (const forbidden of [
        'NC_000017.10:g.41245466G>A',
        'NG_012772.3:g.5000A>G',
        'NT_010783.15:g.100A>G',
        'NW_003315950.2:g.100A>G',
        'NC_000023.11(NM_004006.3):c.100A>G',
      ]) {
        assert.equal(hasTranscriptVersion(forbidden), false, forbidden);
        assert.equal(stripTranscriptVersion(forbidden), forbidden, forbidden);
      }
    });

    it('never strips NC_ genomic versions on Recoder failure in single or batch mode', async () => {
      const singleRecoder = sinon
        .stub()
        .rejects(Object.assign(new Error('bad request'), { response: { status: 400 } }));
      await assert.rejects(
        processSingleVariant(
          'NC_000017.10:g.41245466G>A',
          {},
          { variantRecoder: singleRecoder, vepRegionsAnnotation: async () => [] }
        ),
        /bad request/
      );
      assert.equal(singleRecoder.callCount, 1);

      const batchRecoder = sinon
        .stub()
        .resolves([{ input: 'NC_000017.10:g.41245466G>A', error: 'Unable to parse' }]);
      const batch = await processBatchVariants(
        ['NC_000017.10:g.41245466G>A'],
        {},
        { variantRecoderPost: batchRecoder, vepRegionsAnnotation: async () => [] }
      );
      assert.equal(batchRecoder.callCount, 1);
      assert.match(batch.annotationData[0].error, /Unable to parse/);
    });
  });

  describe('normalizeClinicalInput & single/batch parity', () => {
    it('strips (GENE) only immediately after allowlisted transcript accessions', () => {
      assert.deepEqual(normalizeClinicalInput('NM_000059.4(BRCA2):c.5946del'), {
        normalized: 'NM_000059.4:c.5946del',
        strippedGene: 'BRCA2',
      });
      assert.deepEqual(normalizeClinicalInput('ENST00000380152.7(BRCA2):c.5946del'), {
        normalized: 'ENST00000380152.7:c.5946del',
        strippedGene: 'BRCA2',
      });
      assert.deepEqual(normalizeClinicalInput('NC_000023.11(NM_004006.3):c.100A>G'), {
        normalized: 'NC_000023.11(NM_004006.3):c.100A>G',
        strippedGene: null,
      });
      assert.deepEqual(normalizeClinicalInput('NM_000059.4:p.(Val600Glu)'), {
        normalized: 'NM_000059.4:p.(Val600Glu)',
        strippedGene: null,
      });
    });

    it('provides single and batch parity for ENST.v fallback with provenance, stderr warning, and no score leak', async () => {
      const warnSpy = sinon.stub(console, 'error');
      const input = 'ENST00000366667.8:c.803C>T';
      const stripped = 'ENST00000366667:c.803C>T';

      const singleRecoder = sinon.stub();
      singleRecoder
        .onFirstCall()
        .rejects(Object.assign(new Error('bad request'), { response: { status: 400 } }));
      singleRecoder
        .onSecondCall()
        .resolves([{ T: { input: stripped, vcf_string: ['1-100-C-T'] } }]);
      const vep = async (inputs) =>
        inputs.map((item) => ({
          input: item,
          transcript_consequences: [{ gene_symbol: 'BRCA2' }],
        }));

      const single = await processSingleVariant(
        input,
        {},
        { variantRecoder: singleRecoder, vepRegionsAnnotation: vep }
      );
      assert.equal(single.annotationData[0].originalInput, input);
      assert.equal(single.annotationData[0].transcriptVersionFallback.fallbackVariant, stripped);
      assert.equal(single.transcriptVersionFallback.fallbackVariant, stripped);
      assert(warnSpy.calledWithMatch(/ENST00000366667\.8:c\.803C>T/));

      warnSpy.resetHistory();
      const batchRecoder = sinon.stub();
      batchRecoder.onFirstCall().resolves([{ input, error: 'Unable to parse' }]);
      batchRecoder.onSecondCall().resolves([{ T: { input: stripped, vcf_string: ['1-100-C-T'] } }]);
      const batch = await processBatchVariants(
        [input],
        {},
        { variantRecoderPost: batchRecoder, vepRegionsAnnotation: vep }
      );
      assert.equal(batch.annotationData[0].originalInput, input);
      assert.deepEqual(
        batch.annotationData[0].transcriptVersionFallback,
        single.annotationData[0].transcriptVersionFallback
      );
      assert(warnSpy.calledWithMatch(/ENST00000366667\.8:c\.803C>T/));
      assert.deepEqual(detectScoringFields(batch.annotationData), []);
    });

    it('normalizes NM_(GENE):c., preserves originalInput, and warns only when stripped GENE is absent', async () => {
      const warnSpy = sinon.stub(console, 'error');
      const okInput = 'NM_000059.4(BRCA2):c.5946del';
      const mismatchInput = 'NM_000059.4(TP53):c.5946del';
      const normalized = 'NM_000059.4:c.5946del';

      const recoderPost = sinon
        .stub()
        .callsFake(async (ids) =>
          ids.map((id) => ({ del: { input: id, vcf_string: ['13-32340300-GT-G'] } }))
        );
      const vep = async (inputs) =>
        inputs.map((item) => ({
          input: item,
          transcript_consequences: [{ gene_symbol: 'BRCA2', transcript_id: 'ENST00000380152' }],
        }));

      const singleOk = await processSingleVariant(
        okInput,
        {},
        {
          variantRecoder: async (id) => {
            assert.equal(id, normalized);
            return [{ del: { input: id, vcf_string: ['13-32340300-GT-G'] } }];
          },
          vepRegionsAnnotation: vep,
        }
      );
      assert.equal(singleOk.annotationData[0].originalInput, okInput);
      assert.equal(warnSpy.callCount, 0);

      const batch = await processBatchVariants(
        [okInput, mismatchInput],
        {},
        { variantRecoderPost: recoderPost, vepRegionsAnnotation: vep }
      );
      assert.deepEqual(recoderPost.firstCall.args[0], [normalized]);
      assert.deepEqual(
        batch.annotationData.map((a) => a.originalInput),
        [okInput, mismatchInput]
      );
      assert.equal(warnSpy.callCount, 1);
      assert(warnSpy.firstCall.args[0].includes('TP53'));
    });

    it('partitions batch fallbackQueue by format class (1-colon HGVS vs 3-colon SPDI)', async () => {
      sinon.stub(console, 'error');
      const hgvs = 'ENST00000366667.8:c.803C>T';
      const spdi = 'NM_000059.4:100:A:G';
      const calls = [];
      const recoderPost = sinon.stub().callsFake(async (ids) => {
        calls.push([...ids]);
        if (ids.some((id) => /\.\d+:/.test(id))) {
          return ids.map((input) => ({ input, error: 'Unable to parse version' }));
        }
        return ids.map((input) => ({ A: { input, vcf_string: ['1-100-A-G'] } }));
      });
      const result = await processBatchVariants(
        [hgvs, spdi],
        {},
        {
          variantRecoderPost: recoderPost,
          vepRegionsAnnotation: async (ids) => ids.map((input) => ({ input })),
        }
      );
      assert.equal(result.annotationData.length, 2);
      assert.deepEqual(calls, [
        [hgvs],
        [spdi],
        ['ENST00000366667:c.803C>T'],
        ['NM_000059:100:A:G'],
      ]);
    });
  });

  describe('Clinical coordinate syntax', () => {
    it('parses chr1:12345 A>G and 1:12345:A>G substitutions/MNVs and rejects malformed/anchorless indels', () => {
      assert.deepEqual(parseVcfVariant('chr1:12345 A>G'), {
        chr: '1',
        pos: 12345,
        ref: 'A',
        alt: 'G',
      });
      assert.deepEqual(parseVcfVariant('1:12345:A>G'), {
        chr: '1',
        pos: 12345,
        ref: 'A',
        alt: 'G',
      });
      assert.deepEqual(parseVcfVariant('chrX:500 AC>GT'), {
        chr: 'X',
        pos: 500,
        ref: 'AC',
        alt: 'GT',
      });
      assert.equal(detectInputFormat('chr1:12345 A>G'), 'VCF');
      assert.equal(detectInputFormat('1:12345:A>G'), 'VCF');

      for (const bad of [
        '1:12345 >G',
        'chr1:12345 A>',
        '1:12345 delA',
        '1:12345:delA',
        '1:12345:->G',
      ]) {
        assert.equal(parseVcfVariant(bad), null, bad);
        assert.throws(() => detectInputFormat(bad), /coordinate/i, bad);
      }
    });

    it('supports chr1:12345 A>G through hg19tohg38 liftover', async () => {
      sinon.stub(axios, 'get').callsFake(async (url) => ({
        data: url.includes('/map/')
          ? {
              mappings: [
                {
                  original: { start: 12345, end: 12345, seq_region_name: '1', strand: 1 },
                  mapped: { start: 22345, end: 22345, seq_region_name: '1', strand: 1 },
                },
              ],
            }
          : { seq: 'A' },
      }));
      const lifted = await performLiftover(['chr1:12345 A>G'], false);
      assert.deepEqual(lifted.liftedVariants, ['1-22345-A-G']);
      assert.equal(lifted.originalToLiftedMap['1-22345-A-G'], 'chr1:12345 A>G');
      assert.equal(lifted.liftoverMeta['chr1:12345 A>G'].status, 'success');
    });
  });
});
