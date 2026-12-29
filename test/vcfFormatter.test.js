// test/vcfFormatter.test.js
'use strict';

/**
 * @fileoverview Unit tests for the vcfFormatter module.
 */

const { expect } = require('chai');
const { formatAnnotationsToVcf } = require('../src/vcfFormatter');
const { parseVcfText } = require('../src/vcfReader');
const { vlCsqFormat } = require('../src/output/vcfFields');
// Assuming dataExtractor provides the definition, or mock it here
// const { defaultColumnConfig } = require('../src/dataExtractor'); // If needed

describe('vcfFormatter', () => {
  describe('formatAnnotationsToVcf', () => {
    // Define a consistent mock CSQ format for testing
    // In a real scenario, derive this accurately from defaultColumnConfig or pass dynamically
    const mockVlCsqFormatFields = [
      'Allele',
      'Consequence',
      'IMPACT',
      'SYMBOL',
      'Gene',
      'Feature_type',
      'Feature',
      'BIOTYPE',
      'HGVSc',
      'HGVSp',
      // Simplified for brevity in tests, add more fields as needed for comprehensive CSQ testing
    ];

    // Test utility functions
    /**
     * Extracts the INFO field (8th column) from a VCF data line.
     * @param {string} vcfLine - A single VCF data line (tab-separated).
     * @returns {string|null} The INFO field content or null if format is wrong.
     */
    function extractInfoField(vcfLine) {
      if (!vcfLine || vcfLine.startsWith('#')) return null;
      const fields = vcfLine.split('\t');
      return fields.length > 7 ? fields[7] : null;
    }

    /**
     * Finds the first line matching a pattern (simple substring check).
     * @param {string} output - The complete VCF output string.
     * @param {string} pattern - The substring pattern to search for.
     * @returns {string|undefined} The matching line or undefined.
     */
    function findHeaderLine(output, pattern) {
      const lines = output.split('\n');
      return lines.find((line) => line.includes(pattern));
    }

    /**
     * Counts lines matching a pattern (simple substring check).
     * @param {string} output - The complete VCF output string.
     * @param {string} pattern - The substring pattern to search for.
     * @returns {number} The count of matching lines.
     */

    /**
     * Extracts data lines (non-header) from VCF output.
     * @param {string} output - The complete VCF output string.
     * @returns {Array<string>} Array of data lines.
     */
    function getDataLines(output) {
      return output.split('\n').filter((line) => !line.startsWith('#') && line.trim() !== '');
    }

    // --- Test Scenarios ---

    describe('Basic Non-VCF Input Tests', () => {
      it('should generate valid VCF output with default headers for non-VCF input', () => {
        const mockAnnotationData = [
          {
            // Input source doesn't matter here as we rely on vcfString
            vcfString: '1-100-A-T', // Essential for non-VCF input
            seq_region_name: '1',
            start: 100,
            end: 100,
            allele_string: 'A/T', // Used by formatVcfCsqString for Allele field
            most_severe_consequence: 'missense_variant', // Used by formatVcfCsqString
            transcript_consequences: [
              {
                consequence_terms: ['missense_variant'],
                impact: 'MODERATE',
                gene_symbol: 'GENE1',
                gene_id: 'ENSG001',
                feature_type: 'Transcript',
                transcript_id: 'ENST001', // Used for Feature
                biotype: 'protein_coding',
                hgvsc: 'ENST001:c.1A>T',
                hgvsp: 'ENSP001:p.Met1?',
                // Mock other fields needed by mockVlCsqFormatFields...
              },
            ],
          },
        ];

        const output = formatAnnotationsToVcf(
          mockAnnotationData,
          undefined, // No vcfRecordMap
          undefined, // No originalHeaderLines
          mockVlCsqFormatFields
        );

        expect(output).to.be.a('string').and.not.to.be.empty;
        const lines = output.split('\n');

        // Check headers
        expect(lines[0]).to.equal('##fileformat=VCFv4.2');
        expect(findHeaderLine(output, 'ID=VL_CSQ')).to.exist;
        expect(findHeaderLine(output, `Format: ${mockVlCsqFormatFields.join('|')}`)).to.exist;
        expect(findHeaderLine(output, '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO')).to.exist;

        // Check data line
        const dataLines = getDataLines(output);
        expect(dataLines).to.have.lengthOf(1);
        const fields = dataLines[0].split('\t');
        expect(fields[0]).to.equal('1'); // CHROM
        expect(fields[1]).to.equal('100'); // POS
        expect(fields[2]).to.equal('.'); // ID (default for non-VCF input)
        expect(fields[3]).to.equal('A'); // REF
        expect(fields[4]).to.equal('T'); // ALT
        expect(fields[5]).to.equal('.'); // QUAL (default)
        expect(fields[6]).to.equal('PASS'); // FILTER (default)

        // Check INFO field (presence and basic structure)
        const info = fields[7];
        expect(info).to.match(/^VL_CSQ=/); // Should start with VL_CSQ
        // Verify the allele in CSQ matches the ALT allele
        expect(info).to.include(encodeURIComponent('T') + '|'); // Allele=T

        expect(output.endsWith('\n')).to.be.true;
        // Ensure only one trailing newline
        expect(output.endsWith('\n\n')).to.be.false;
      });

      it('should preserve hyphenated contigs, extended symbolic ALT headers, and legacy string FILTER', () => {
        const output = formatAnnotationsToVcf(
          [
            {
              vcfString: 'HLA-A*01:01-5-G-A',
              transcript_consequences: [{ consequence_terms: ['missense_variant'] }],
            },
            {
              vcfString: '1-100-N-<CN0>',
              vcfInfo: { END: 200, SVTYPE: 'CNV' },
              transcript_consequences: [{ consequence_terms: ['copy_number_variation'] }],
            },
            {
              vcfString: '1-300-N-<DUP:TANDEM>',
              vcfInfo: { END: 500, SVTYPE: 'DUP' },
              transcript_consequences: [{ consequence_terms: ['transcript_amplification'] }],
            },
          ],
          undefined,
          undefined,
          mockVlCsqFormatFields
        );

        expect(findHeaderLine(output, '##ALT=<ID=CN0,')).to.exist;
        expect(findHeaderLine(output, '##ALT=<ID=DUP:TANDEM,')).to.exist;
        const dataLines = getDataLines(output);
        expect(dataLines).to.have.lengthOf(3);
        expect(dataLines[0]).to.match(/^HLA-A\*01:01\t5\t\.\tG\tA\t/);

        const legacyMap = new Map([
          [
            '1-100-A-G',
            {
              originalRecord: {
                CHROM: '1',
                POS: 100,
                REF: 'A',
                ALT: ['G'],
                QUAL: 30,
                FILTER: 'LowQual;q10',
                INFO: { DP: 12 },
              },
              alt: 'G',
            },
          ],
        ]);
        const legacyOut = formatAnnotationsToVcf(
          [{ variantKey: '1-100-A-G' }],
          legacyMap,
          undefined,
          mockVlCsqFormatFields
        );
        const legacyFields = getDataLines(legacyOut)[0].split('\t');
        expect(legacyFields[6]).to.equal('LowQual;q10');
      });

      it('should skip annotations without valid vcfString for non-VCF input', () => {
        const mockAnnotationData = [
          {
            input: 'valid',
            vcfString: '1-100-A-T', // Valid
            /* other required fields */
            most_severe_consequence: 'missense_variant',
            allele_string: 'A/T',
            transcript_consequences: [{ impact: 'MODERATE', gene_symbol: 'GENE1' }],
          },
          {
            input: 'no_vcf_string',
            // vcfString missing
            most_severe_consequence: 'stop_gained',
            allele_string: 'C/A',
            transcript_consequences: [{ impact: 'HIGH', gene_symbol: 'GENE2' }],
          },
          {
            input: 'malformed_vcf_string',
            vcfString: '2-200-C', // Malformed
            most_severe_consequence: 'intron_variant',
            allele_string: 'C/G',
            transcript_consequences: [{ impact: 'MODIFIER', gene_symbol: 'GENE3' }],
          },
        ];

        const output = formatAnnotationsToVcf(
          mockAnnotationData,
          undefined,
          undefined,
          mockVlCsqFormatFields
        );

        const dataLines = getDataLines(output);
        expect(dataLines).to.have.lengthOf(1); // Only the first annotation should produce a line
        expect(dataLines[0]).to.match(/^1\t100\t.\tA\tT\t/); // Check it's the correct one
      });
    });

    describe('VL_CSQ Tag Handling Tests', () => {
      it('should declare exactly the fields it writes when generating a default header', () => {
        const output = formatAnnotationsToVcf(
          [
            {
              vcfString: '1-100-A-G',
              existing_variation: ['rs1'],
              transcript_consequences: [
                { sift_prediction: 'deleterious', polyphen_prediction: 'benign' },
              ],
            },
          ],
          undefined,
          undefined,
          vlCsqFormat
        );
        const fields = findHeaderLine(output, 'ID=VL_CSQ')
          .match(/Format: ([^"]*)/)[1]
          .split('|');
        const values = output.match(/VL_CSQ=([^;\n]*)/)[1].split('|');
        expect(fields).to.deep.equal(vlCsqFormat);
        expect(values).to.have.length(fields.length);
        expect(values[fields.indexOf('Existing_variation')]).to.equal('rs1');
        expect(values[fields.indexOf('SIFT')]).to.equal('deleterious');
        expect(values[fields.indexOf('PolyPhen')]).to.equal('benign');
      });

      it('should omit VL_CSQ tag when no consequences', () => {
        const mockAnnotationData = [
          {
            originalInput: '1:100:A:T',
            vcfString: '1-100-A-T',
            seq_region_name: '1',
            start: 100,
            end: 100,
            allele_string: 'A/T',
            // No transcript_consequences or most_severe_consequence
          },
        ];

        const mockVcfRecordMap = new Map([
          [
            '1:100:A:T',
            {
              originalRecord: {
                CHROM: '1',
                POS: 100,
                ID: null,
                REF: 'A',
                ALT: ['T'],
                QUAL: null,
                FILTER: ['PASS'],
                INFO: { DP: 30 },
              },
              alt: 'T',
            },
          ],
        ]);

        const output = formatAnnotationsToVcf(
          mockAnnotationData,
          mockVcfRecordMap,
          undefined,
          mockVlCsqFormatFields
        );

        const dataLines = getDataLines(output);
        expect(dataLines).to.have.lengthOf(1);
        const info = extractInfoField(dataLines[0]);
        expect(info).to.equal('DP=30'); // Only original INFO, no VL_CSQ
      });

      it('should return "." for INFO when no fields present', () => {
        const mockAnnotationData = [
          {
            originalInput: '1:100:A:T',
            vcfString: '1-100-A-T',
            seq_region_name: '1',
            start: 100,
            end: 100,
            allele_string: 'A/T',
            // No consequences or original INFO
          },
        ];

        const output = formatAnnotationsToVcf(
          mockAnnotationData,
          undefined,
          undefined,
          mockVlCsqFormatFields
        );

        const dataLines = getDataLines(output);
        expect(dataLines).to.have.lengthOf(1);
        const info = extractInfoField(dataLines[0]);
        expect(info).to.equal('.'); // No INFO fields = '.'
      });

      it('should merge multiple CSQ strings with commas', () => {
        const mockAnnotationData = [
          {
            originalInput: '1:100:A:T',
            vcfString: '1-100-A-T',
            seq_region_name: '1',
            start: 100,
            end: 100,
            allele_string: 'A/T',
            most_severe_consequence: 'missense_variant',
            transcript_consequences: [
              {
                impact: 'MODERATE',
                gene_symbol: 'GENE1',
                gene_id: 'ENSG001',
                feature_type: 'Transcript',
                transcript_id: 'ENST001',
                consequence_terms: ['missense_variant'],
                biotype: 'protein_coding',
                hgvsc: 'c.123A>T',
                hgvsp: 'p.Met1?',
              },
              {
                impact: 'LOW',
                gene_symbol: 'GENE1',
                gene_id: 'ENSG001',
                feature_type: 'Transcript',
                transcript_id: 'ENST002',
                consequence_terms: ['synonymous_variant'],
                biotype: 'protein_coding',
                hgvsc: 'c.456A>T',
                hgvsp: 'p.Leu2=',
              },
            ],
          },
        ];

        const output = formatAnnotationsToVcf(
          mockAnnotationData,
          undefined,
          undefined,
          mockVlCsqFormatFields
        );

        const dataLines = getDataLines(output);
        expect(dataLines).to.have.lengthOf(1);
        const info = extractInfoField(dataLines[0]);
        const csqSection = info.split(';').find((s) => s.startsWith('VL_CSQ='));
        expect(csqSection).to.exist;
        const csqValues = csqSection.split('=')[1].split(',');
        expect(csqValues).to.have.lengthOf(2); // Should have two CSQ entries
        expect(csqValues[0]).to.include('missense_variant');
        expect(csqValues[1]).to.include('synonymous_variant');
      });

      it('should write inheritance for each ALT in the original ALT order', () => {
        const parsed = parseVcfText(
          [
            '##fileformat=VCFv4.2',
            '##INFO=<ID=VL_DED_INH,Number=1,Type=String,Description="Old">',
            '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
            '1\t100\t.\tA\tT\t.\t.\t.',
            '1\t100\t.\tA\tG,C,T\t.\t.\tVL_DED_INH=old',
            '1\t200\t.\tA\tG,C\t.\t.\tDP=3',
          ].join('\n')
        );
        const compHetDetails = {
          isCandidate: true,
          partnerVariantKeys: ['1-300-A-C', '1-400-A-C'],
          geneSymbol: 'GENE1',
        };
        const annotations = [
          ['1-100-A-T', { prioritizedPattern: 'de_novo', compHetDetails }],
          ['1-100-A-G', { prioritizedPattern: 'reference' }],
          ['1-200-A-G', { prioritizedPattern: 'unknown_missing_genotype' }],
        ].map(([variantKey, deducedInheritancePattern]) => ({
          variantKey,
          deducedInheritancePattern,
        }));
        const output = formatAnnotationsToVcf(
          annotations,
          parsed.vcfRecordMap,
          parsed.headerLines,
          []
        );
        const info = getDataLines(output).map((line) => extractInfoField(line).split(';'));
        const compHet = '1-300-A-C_1-400-A-C|GENE1';
        expect(info[0].slice(-2)).to.deep.equal(['VL_DED_INH=de_novo', `VL_COMPHET=${compHet}`]);
        expect(info[1].slice(-2)).to.deep.equal([
          'VL_DED_INH=.,.,de_novo',
          `VL_COMPHET=.,.,${compHet}`,
        ]);
        expect(info[2].join(';')).to.not.match(/VL_DED_INH|VL_COMPHET/);
        const definitions = output.split('\n').filter((line) => /VL_(DED_INH|COMPHET),/.test(line));
        expect(definitions).to.have.lengthOf(2);
        for (const line of definitions) expect(line).to.include('Number=A,Type=String');
      });

      it('should preserve order: original INFO, VL_CSQ, VL_DED_INH, VL_COMPHET', () => {
        const mockAnnotationData = [
          {
            originalInput: '1:100:A:T',
            vcfString: '1-100-A-T',
            seq_region_name: '1',
            start: 100,
            allele_string: 'A/T',
            most_severe_consequence: 'missense_variant',
            transcript_consequences: [
              {
                impact: 'MODERATE',
                gene_symbol: 'GENE1',
                consequence_terms: ['missense_variant'],
                biotype: 'protein_coding',
              },
            ],
            deducedInheritancePattern: {
              prioritizedPattern: 'AR',
              compHetDetails: {
                isCandidate: true,
                partnerVariantKeys: ['2:200:G:A'],
                geneSymbol: 'GENE1',
              },
            },
          },
        ];

        const mockVcfRecordMap = new Map([
          [
            '1:100:A:T',
            {
              originalRecord: {
                CHROM: '1',
                POS: 100,
                REF: 'A',
                ALT: ['T'],
                INFO: { DP: 30, AF: 0.5, VL_CSQ: 'OLD_CSQ' },
              },
              alt: 'T',
            },
          ],
        ]);

        const output = formatAnnotationsToVcf(
          mockAnnotationData,
          mockVcfRecordMap,
          undefined,
          mockVlCsqFormatFields
        );

        const dataLines = getDataLines(output);
        const info = extractInfoField(dataLines[0]);
        const parts = info.split(';');

        // Check order of parts
        expect(parts[0]).to.equal('DP=30');
        expect(parts[1]).to.equal('AF=0.5');
        expect(parts[2]).to.include('VL_CSQ=');
        expect(parts[3]).to.equal('VL_DED_INH=AR');
        expect(parts[4]).to.include('VL_COMPHET=');

        // Verify old VL_CSQ was excluded
        expect(info).to.not.include('OLD_CSQ');
      });
    });

    describe('Basic VCF Input Tests', () => {
      it('should preserve original VCF header and record info, merging VL_CSQ', () => {
        const mockAnnotationData = [
          {
            originalInput: '1:100:A:T', // Links to vcfRecordMap key
            vcfString: '1-100-A-T', // May also be present
            seq_region_name: '1',
            start: 100,
            allele_string: 'A/T',
            most_severe_consequence: 'missense_variant',
            transcript_consequences: [{ impact: 'MODERATE', gene_symbol: 'GENE1' }],
          },
        ];
        const mockOriginalInfo = { DP: 30, AF: 0.25 }; // INFO as object
        const mockVcfRecordMap = new Map([
          [
            '1:100:A:T', // Key matching annotation's originalInput
            {
              originalRecord: {
                CHROM: '1',
                POS: 100, // Use number for POS
                ID: 'rs123',
                REF: 'A',
                ALT: ['T'], // ALT is usually an array in parsed VCF
                QUAL: 50, // Use number for QUAL
                FILTER: ['LowQual'],
                INFO: mockOriginalInfo, // Pass the object
              },
              alt: 'T', // Specific ALT for this map entry
            },
          ],
        ]);
        const mockVcfHeaderLines = [
          '##fileformat=VCFv4.2',
          '##contig=<ID=1>',
          '##FILTER=<ID=LowQual,Description="Low quality">',
          '##INFO=<ID=DP,Number=1,Type=Integer,Description="Depth">',
          '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele Freq">',
          '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
        ];

        const output = formatAnnotationsToVcf(
          mockAnnotationData,
          mockVcfRecordMap,
          mockVcfHeaderLines,
          mockVlCsqFormatFields
        );

        // Check headers
        mockVcfHeaderLines.forEach((line) => expect(output).to.include(line));
        expect(findHeaderLine(output, 'ID=VL_CSQ')).to.exist; // Check VL_CSQ header added

        // Check data line
        const dataLines = getDataLines(output);
        expect(dataLines).to.have.lengthOf(1);
        const fields = dataLines[0].split('\t');
        expect(fields[0]).to.equal('1'); // CHROM from original
        expect(fields[1]).to.equal('100'); // POS from original
        expect(fields[2]).to.equal('rs123'); // ID from original
        expect(fields[3]).to.equal('A'); // REF from original
        expect(fields[4]).to.equal('T'); // ALT from original
        expect(fields[5]).to.equal('50'); // QUAL from original
        expect(fields[6]).to.equal('LowQual'); // FILTER from original

        // Check INFO merging
        const info = fields[7];
        expect(info).to.include('DP=30'); // Original INFO preserved
        expect(info).to.include('AF=0.25'); // Original INFO preserved
        expect(info).to.include(';VL_CSQ='); // New CSQ added correctly
        expect(info).to.match(/^DP=30;AF=0.25;VL_CSQ=/); // Check order (original first)
      });
    });
  });
});
