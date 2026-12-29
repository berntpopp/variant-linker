'use strict';
const { formatUserFeatureOverlaps } = require('../featureAnnotator');

/**
 * Resolve the VEP-normalized target ALT allele from a transcript consequence's
 * `variant_allele` or, when unavailable (e.g. intergenic variants), from a strictly
 * biallelic `annotation.allele_string` (`REF/ALT`).
 *
 * @param {unknown} variantAllele
 * @param {import('../dataTypes').Annotation | undefined} annotation
 * @returns {string | null}
 */
function resolveTargetAllele(variantAllele, annotation) {
  if (typeof variantAllele === 'string' && variantAllele.trim() !== '') {
    return variantAllele.trim().toUpperCase();
  }
  if (typeof annotation?.allele_string === 'string') {
    const parts = annotation.allele_string.split('/');
    if (parts.length === 2 && parts[1].trim() !== '') {
      return parts[1].trim().toUpperCase();
    }
  }
  return null;
}

/**
 * Case-insensitive exact key lookup on a VEP `frequencies` map.
 * @param {Record<string, unknown>} frequencies
 * @param {string} targetAllele
 * @returns {Record<string, unknown> | null}
 */
function findAlleleEntry(frequencies, targetAllele) {
  if (Object.hasOwn(frequencies, targetAllele)) {
    const direct = frequencies[targetAllele];
    return direct && typeof direct === 'object' && !Array.isArray(direct)
      ? /** @type {Record<string, unknown>} */ (direct)
      : null;
  }
  for (const key of Object.keys(frequencies)) {
    if (key.toUpperCase() === targetAllele) {
      const matched = frequencies[key];
      return matched && typeof matched === 'object' && !Array.isArray(matched)
        ? /** @type {Record<string, unknown>} */ (matched)
        : null;
    }
  }
  return null;
}

/**
 * Strictly extract target-allele gnomAD exome/genome allele frequency from
 * `annotation.colocated_variants[].frequencies[allele][fieldName]`.
 * Never aggregates across other alleles and renders absent frequencies as `""`.
 *
 * @param {import('../dataTypes').Annotation | undefined} annotation
 * @param {unknown} variantAllele
 * @param {'gnomade' | 'gnomadg'} fieldName
 * @returns {number | string}
 */
function extractAlleleGnomadAf(annotation, variantAllele, fieldName) {
  const target = resolveTargetAllele(variantAllele, annotation);
  if (!target) return '';
  const colocated = annotation?.colocated_variants;
  if (!Array.isArray(colocated) || colocated.length === 0) return '';

  /** @type {number | null} */
  let matched = null;
  for (let i = 0; i < colocated.length; i++) {
    const cv = colocated[i];
    if (!cv || typeof cv !== 'object') continue;
    const freqs = /** @type {Record<string, unknown>} */ (cv).frequencies;
    if (!freqs || typeof freqs !== 'object' || Array.isArray(freqs)) continue;
    const alleleEntry = findAlleleEntry(/** @type {Record<string, unknown>} */ (freqs), target);
    if (!alleleEntry) continue;
    const val = alleleEntry[fieldName];
    if (typeof val === 'number' && Number.isFinite(val)) {
      if (matched === null || val > matched) matched = val;
    }
  }
  return matched === null ? '' : matched;
}

/**
 * Strictly extract target-allele ClinVar clinical significance from
 * `annotation.colocated_variants`. Uses `clin_sig_allele` whenever present; only falls
 * back to `clin_sig` when `clin_sig_allele` is absent AND `allele_string` is strictly
 * biallelic matching `target`.
 *
 * @param {import('../dataTypes').Annotation | undefined} annotation
 * @param {unknown} variantAllele
 * @returns {string}
 */
function extractAlleleClinVar(annotation, variantAllele) {
  const target = resolveTargetAllele(variantAllele, annotation);
  if (!target) return '';
  const colocated = annotation?.colocated_variants;
  if (!Array.isArray(colocated) || colocated.length === 0) return '';

  /** @type {Set<string>} */
  const sigs = new Set();
  for (let i = 0; i < colocated.length; i++) {
    const cv = colocated[i];
    if (!cv || typeof cv !== 'object') continue;
    const record = /** @type {Record<string, unknown>} */ (cv);
    if (typeof record.clin_sig_allele === 'string' && record.clin_sig_allele.trim() !== '') {
      const entries = record.clin_sig_allele.split(';');
      for (let j = 0; j < entries.length; j++) {
        const trimmed = entries[j].trim();
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx <= 0) continue;
        const allele = trimmed.slice(0, colonIdx).trim().toUpperCase();
        const sig = trimmed.slice(colonIdx + 1).trim();
        if (allele === target && sig) sigs.add(sig);
      }
      continue;
    }
    if (Array.isArray(record.clin_sig) && record.clin_sig.length > 0) {
      const parts = typeof record.allele_string === 'string' ? record.allele_string.split('/') : [];
      if (parts.length === 2 && parts[1].trim().toUpperCase() === target) {
        for (let j = 0; j < record.clin_sig.length; j++) {
          const sig = record.clin_sig[j];
          if (typeof sig === 'string' && sig.trim()) sigs.add(sig.trim());
        }
      }
    }
  }
  return sigs.size > 0 ? Array.from(sigs).join(';') : '';
}

/**
 * Returns opt-in clinical annotation columns (`Exon`, `ClinVar`, `gnomADe_AF`, `gnomADg_AF`).
 * @returns {import('../analysisTypes').Column[]}
 */
function getClinicalColumns() {
  return [
    {
      header: 'Exon',
      path: 'exon',
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'ClinVar',
      path: 'variant_allele',
      isConsequenceLevel: true,
      defaultValue: '',
      formatter: (value, _consequence, annotation) => extractAlleleClinVar(annotation, value),
    },
    {
      header: 'gnomADe_AF',
      path: 'variant_allele',
      isConsequenceLevel: true,
      defaultValue: '',
      formatter: (value, _consequence, annotation) =>
        extractAlleleGnomadAf(annotation, value, 'gnomade'),
    },
    {
      header: 'gnomADg_AF',
      path: 'variant_allele',
      isConsequenceLevel: true,
      defaultValue: '',
      formatter: (value, _consequence, annotation) =>
        extractAlleleGnomadAf(annotation, value, 'gnomadg'),
    },
  ];
}

/**
 * Default column configuration for CSV/TSV output.
 * Each entry defines a column with:
 * - header: The column header name
 * - path: Dot-notation path to the data within the object
 * - isConsequenceLevel: Whether the path is relative to a consequence (true) or annotation (false)
 * - defaultValue: Value to use if the path is not found
 * - formatter: Optional function to format the extracted value
 */
/**
 * Gets the default column configuration for data extraction.
 * @param {{includeInheritance?:boolean,includeUserFeatures?:boolean,includeCnv?:boolean,includeClinicalColumns?:boolean,scoringFields?:string[],transcriptScoringFields?:string[]}} options - Optional settings for column generation
 * @returns {import('../analysisTypes').Column[]} Array of column configuration objects
 */
function getDefaultColumnConfig(options = {}) {
  const {
    includeInheritance = false,
    includeUserFeatures = false,
    includeCnv = false,
    includeClinicalColumns = false,
    scoringFields = [],
    transcriptScoringFields = [],
  } = options;

  // Start with core columns that are always included
  /** @type {import('../analysisTypes').Column[]} */
  const defaultColumns = [
    {
      header: 'OriginalInput',
      path: 'originalInput', // <-- FIX: Use originalInput field added by processor
      isConsequenceLevel: false,
      defaultValue: '',
    },
  ];

  // Add inheritance pattern columns if requested
  if (includeInheritance) {
    defaultColumns.push(
      {
        header: 'DeducedInheritancePattern',
        path: 'deducedInheritancePattern.prioritizedPattern',
        isConsequenceLevel: false,
        defaultValue: '',
      },
      {
        header: 'CompHetPartner',
        path: 'deducedInheritancePattern.compHetDetails.partnerVariantKeys',
        isConsequenceLevel: false,
        defaultValue: '',
        formatter: (value) => (Array.isArray(value) ? value.join(',') : value),
      },
      {
        header: 'CompHetGene',
        path: 'deducedInheritancePattern.compHetDetails.geneSymbol',
        isConsequenceLevel: false,
        defaultValue: '',
      }
    );
  }

  // Add remaining standard columns
  defaultColumns.push(
    {
      header: 'VEPInput',
      path: 'input', // <-- FIX: Use the 'input' field which holds the VEP-formatted input
      isConsequenceLevel: false,
      defaultValue: '',
    },
    {
      header: 'Location',
      path: 'seq_region_name',
      isConsequenceLevel: false,
      defaultValue: '',
      formatter: (value, obj) => {
        if (!value) return '';
        const start = obj?.start || '';
        const end = obj?.end || '';
        const strand = obj?.strand || '';
        return `${value}:${start}-${end}(${strand || '1'})`; // Ensure strand defaults to 1 if missing
      },
    },
    {
      header: 'Allele',
      path: 'allele_string',
      isConsequenceLevel: false,
      defaultValue: '',
    },
    {
      header: 'MostSevereConsequence',
      path: 'most_severe_consequence',
      isConsequenceLevel: false,
      defaultValue: '',
    },
    {
      header: 'Impact',
      path: 'impact', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'GeneSymbol',
      path: 'gene_symbol', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'GeneID',
      path: 'gene_id', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'FeatureType',
      path: 'feature_type', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'TranscriptID',
      path: 'transcript_id', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'ConsequenceTerms',
      path: 'consequence_terms', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
      formatter: (value) => (Array.isArray(value) ? value.join('&') : value),
    },
    {
      header: 'MANE',
      path: 'mane_select', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
      formatter: (value, obj) => {
        const mane = obj?.mane_select || obj?.mane_plus_clinical || obj?.mane || value;
        return Array.isArray(mane)
          ? mane.map(String).join(',')
          : typeof mane === 'string'
            ? mane
            : '';
      },
    },
    {
      header: 'HGVSc',
      path: 'hgvsc', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'HGVSp',
      path: 'hgvsp', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'ProteinPosition',
      path: 'protein_start', // Base path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
      formatter: (value, obj) => {
        // obj here is the consequence object
        if (!value) return '';
        const end = obj?.protein_end || value;
        return `${value}-${end}`;
      },
    },
    {
      header: 'Amino_acids',
      path: 'amino_acids', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'Codons',
      path: 'codons', // Correct path relative to consequence
      isConsequenceLevel: true,
      defaultValue: '',
    },
    {
      header: 'ExistingVariation',
      path: 'existing_variation',
      isConsequenceLevel: false, // This IS annotation level
      defaultValue: '',
      formatter: (value) => (Array.isArray(value) ? value.join('&') : value),
    },
    {
      header: 'CADD',
      path: 'cadd_phred',
      isConsequenceLevel: true,
      defaultValue: '',
      formatter: (value, _consequence, annotation) =>
        value !== undefined && value !== null && value !== ''
          ? value
          : (annotation?.cadd_phred ?? ''),
    },
    {
      header: 'SIFT',
      path: 'sift_prediction', // <-- FIX: Path relative to consequence
      isConsequenceLevel: true, // Should be true
      defaultValue: '',
    },
    {
      header: 'PolyPhen',
      path: 'polyphen_prediction', // <-- FIX: Path relative to consequence
      isConsequenceLevel: true, // Should be true
      defaultValue: '',
    }
    // Add any other custom score columns here if needed
    // e.g., from the scoring module output, which might be top-level or consequence-level
  );

  // Add user feature overlap column if requested
  if (includeUserFeatures) {
    defaultColumns.push({
      header: 'UserFeatureOverlap',
      path: 'user_feature_overlap',
      isConsequenceLevel: false,
      defaultValue: '',
      formatter: (value) => (Array.isArray(value) ? formatUserFeatureOverlaps(value) : ''),
    });
  }

  // Add CNV-specific columns if requested
  if (includeCnv) {
    defaultColumns.push(
      {
        header: 'BP_Overlap',
        path: 'bp_overlap',
        isConsequenceLevel: true, // This is a per-consequence field from VEP
        defaultValue: '',
      },
      {
        header: 'Percentage_Overlap',
        path: 'percentage_overlap',
        isConsequenceLevel: true, // This is a per-consequence field from VEP
        defaultValue: '',
      },
      {
        header: 'Phenotypes',
        path: 'phenotypes',
        isConsequenceLevel: false, // This is a top-level annotation field
        defaultValue: '',
        formatter: (value) => {
          if (!value) return '';
          if (Array.isArray(value)) {
            return value.map((p) => p.phenotype || p).join(';');
          }
          return value;
        },
      },
      {
        header: 'DosageSensitivity',
        path: 'dosage_sensitivity',
        isConsequenceLevel: false, // This is a top-level annotation field
        defaultValue: '',
        formatter: (value) => {
          if (!value) return '';
          if (typeof value === 'object') {
            // Format dosage sensitivity information
            const parts = [];
            if ('gene_name' in value && value.gene_name) parts.push(`Gene:${value.gene_name}`);
            if ('phaplo' in value && value.phaplo) parts.push(`Haplo:${value.phaplo}`);
            if ('ptriplo' in value && value.ptriplo) parts.push(`Triplo:${value.ptriplo}`);
            return parts.join(';');
          }
          return value;
        },
      }
    );
  }

  // Add opt-in clinical columns if requested
  if (includeClinicalColumns) {
    defaultColumns.push(...getClinicalColumns());
  }

  const existingHeaders = new Set(defaultColumns.map((column) => column.header));
  /** @param {string} fieldName */
  const toHeader = (fieldName) =>
    fieldName
      .split('_')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join('');

  // Add annotation-level scoring columns if provided
  if (scoringFields && scoringFields.length > 0) {
    scoringFields.forEach((fieldName) => {
      const header = toHeader(fieldName);
      if (existingHeaders.has(header)) return;
      existingHeaders.add(header);
      defaultColumns.push({
        header,
        path: fieldName,
        isConsequenceLevel: false,
        defaultValue: '',
      });
    });
  }

  // Add transcript-level scoring columns if provided
  if (transcriptScoringFields && transcriptScoringFields.length > 0) {
    transcriptScoringFields.forEach((fieldName) => {
      const header = toHeader(fieldName);
      if (existingHeaders.has(header)) return;
      existingHeaders.add(header);
      defaultColumns.push({
        header,
        path: fieldName,
        isConsequenceLevel: true,
        defaultValue: '',
      });
    });
  }

  return defaultColumns;
}

module.exports = {
  getDefaultColumnConfig,
  getClinicalColumns,
  resolveTargetAllele,
  extractAlleleGnomadAf,
  extractAlleleClinVar,
};
