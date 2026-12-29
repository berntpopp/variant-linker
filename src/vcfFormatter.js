// src/vcfFormatter.js
'use strict';

/**
 * @fileoverview Module for formatting annotation results into VCF format.
 * Handles both VCF and non-VCF original inputs, preparing header sections,
 * grouping variants by position, and formatting INFO fields with annotation data.
 * @module vcfFormatter
 */

const debugOutput = require('debug')('variant-linker:vcf-formatter');
const { formatVcfCsqString } = require('./dataExtractor');

const SYMBOLIC_ALT_REGEX = /^<[A-Z0-9:_.-]+>$/i;
const BATCH_ROWS = 256;

/**
 * Parses a non-VCF `CHROM-POS-REF-ALT` string, supporting hyphenated contigs by anchoring on POS/REF.
 *
 * @param {string} vcfString
 * @returns {{chrom: string, pos: number, ref: string, alt: string}|null}
 * @private
 */
function _parseVcfString(vcfString) {
  const parts = vcfString.split('-');
  if (parts.length < 4) return null;
  const at = parts.findIndex(
    (part, index) => index > 0 && /^\d+$/.test(part) && /^[A-Z]+$/i.test(parts[index + 1] || '')
  );
  if (at < 1) return null;
  const chrom = parts.slice(0, at).join('-');
  const pos = Number(parts[at]);
  const ref = parts[at + 1];
  const alt = parts.slice(at + 2).join('-');
  if (!chrom || !Number.isSafeInteger(pos) || !ref || !alt) return null;
  return { chrom, pos, ref, alt };
}

/**
 * Prepares VCF header lines with necessary INFO definitions for VL_CSQ.
 *
 * @param {Array<string>|undefined|null} originalHeaderLines - Original VCF header lines, if available.
 * @param {Array<string>} vlCsqFormatFields - Array defining fields for the VL_CSQ format.
 * @returns {Array<string>} The prepared VCF header lines.
 * @private
 */
function _prepareVcfHeader(originalHeaderLines, vlCsqFormatFields) {
  // Use provided header or generate a default one if missing
  let finalVcfHeaderLines =
    originalHeaderLines && originalHeaderLines.length > 0
      ? [...originalHeaderLines] // Use a copy
      : _generateDefaultVcfHeader();

  // Ensure ##fileformat=VCFv4.2 is always the first line
  const fileformatRegex = /^##fileformat=/i;
  const hasFileformat =
    finalVcfHeaderLines.length > 0 && fileformatRegex.test(finalVcfHeaderLines[0]);
  if (!hasFileformat) {
    // Remove any fileformat lines elsewhere (shouldn't happen, but KISS/DRY)
    finalVcfHeaderLines = finalVcfHeaderLines.filter((line) => !fileformatRegex.test(line));
    // Insert at the top
    finalVcfHeaderLines.unshift('##fileformat=VCFv4.2');
  }

  // The definitions must describe the values written below, so replace any carried in from the input.
  finalVcfHeaderLines = finalVcfHeaderLines.filter(
    (line) => !/^##INFO=<(?:.*,)?ID=(?:VL_CSQ|VL_DED_INH|VL_COMPHET)[,>]/.test(line)
  );
  const infoFieldDescBase = '##INFO=<ID=VL_CSQ,Number=.,Type=String,Description=';
  const infoFieldDescDesc = '"VariantLinker Consequence Annotation using VEP/Custom. ';
  const infoFieldDescFormat = `Format: ${vlCsqFormatFields.join('|')}">`;
  const infoFieldDescription = infoFieldDescBase + infoFieldDescDesc + infoFieldDescFormat;

  const vlCsqChromLineIdx = finalVcfHeaderLines.findIndex((line) => line.startsWith('#CHROM'));
  if (vlCsqChromLineIdx >= 0) {
    finalVcfHeaderLines.splice(vlCsqChromLineIdx, 0, infoFieldDescription);
  } else {
    // If #CHROM is missing (shouldn't happen with default header), add at the end before data
    finalVcfHeaderLines.push(infoFieldDescription);
    finalVcfHeaderLines.push('#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO'); // Add #CHROM line if missing
  }

  // One value per ALT allele, so that every allele keeps its own inheritance call
  finalVcfHeaderLines.splice(
    finalVcfHeaderLines.findIndex((line) => line.startsWith('#CHROM')),
    0,
    '##INFO=<ID=VL_COMPHET,Number=A,Type=String,Description="Compound Het details per ALT allele (partner variant keys and gene)">',
    '##INFO=<ID=VL_DED_INH,Number=A,Type=String,Description="Deduced inheritance pattern per ALT allele (VariantLinker)">'
  );

  return finalVcfHeaderLines;
}

/**
 * Groups annotation data by genomic position for VCF output.
 * Handles both VCF and non-VCF input sources appropriately.
 *
 * @param {import('./dataTypes').Annotation[]} annotationData - Array of annotation results.
 * @param {Map<string, import('./dataTypes').FormatterEntry>|null|undefined} vcfRecordMap - Optional map of variant keys to original VCF data.
 * @returns {Map<string|import('./dataTypes').OriginalVcfRecord, import('./dataTypes').VcfGroup>} Map keyed by position, containing grouped annotation data
 * and variant details.
 * @private
 */
function _groupAnnotationsByPosition(annotationData, vcfRecordMap) {
  /** @type {Map<string|import('./dataTypes').OriginalVcfRecord,import('./dataTypes').VcfGroup>} */
  const positionGroups = new Map();

  // Determine if the input was likely a VCF file based on presence of vcfRecordMap
  const hasVcfInput = vcfRecordMap && vcfRecordMap.size > 0;
  debugOutput(
    `_groupAnnotationsByPosition: Input annotation count=${annotationData?.length}, hasVcfInput=${hasVcfInput}`
  );

  // Logic depends on whether original input was VCF
  if (hasVcfInput) {
    /** @type {Map<string|undefined,import('./dataTypes').Annotation[]>} */
    const annotationsByKey = new Map();
    for (const annotation of annotationData) {
      const key =
        annotation.originalVariantKey ||
        annotation.variantKey ||
        annotation.originalInput ||
        annotation.input;
      if (!annotationsByKey.has(key)) annotationsByKey.set(key, []);
      annotationsByKey.get(key)?.push(annotation);
    }
    for (const [key, value] of vcfRecordMap) {
      for (const entry of value.records || [value]) {
        const record = entry.originalRecord;
        if (!record) continue;
        // Object identity is the compatibility fallback for manually constructed maps.
        const recordId = entry.originalRecordId || record;
        if (!positionGroups.has(recordId)) {
          positionGroups.set(recordId, {
            chrom: record.CHROM,
            pos: record.POS,
            ref: record.REF,
            id: Array.isArray(record.ID) ? record.ID.join(';') : record.ID || '.',
            originalLine: entry.originalLine,
            recordOrder: entry.originalRecordId
              ? Number(entry.originalRecordId.split(':')[1])
              : positionGroups.size,
            alts: new Map(),
            altAnnotations: [],
          });
        }
        const { alts, altAnnotations = [] } = positionGroups.get(recordId) || {};
        const annotations = annotationsByKey.get(key) || [];
        if (entry.altIndex) altAnnotations[entry.altIndex - 1] = annotations;
        // One record can hold the same symbolic ALT twice, with different lengths.
        const sameAlt = alts?.get(entry.alt)?.annotations || [];
        alts?.set(entry.alt, {
          annotations: [...new Set([...sameAlt, ...annotations])],
          originalInfo: record.INFO,
          originalQual: record.QUAL,
          originalFilter: record.FILTER,
        });
      }
    }
    return new Map(
      [...positionGroups].sort(([, a], [, b]) => (a.recordOrder || 0) - (b.recordOrder || 0))
    );
  } else {
    // Handle non-VCF input: Construct VCF fields primarily from annotationData.vcfString
    debugOutput('Processing results assuming non-VCF input. Using annotation.vcfString.');
    for (const annotation of annotationData) {
      if (!annotation || !annotation.vcfString) {
        if (debugOutput.enabled) {
          debugOutput(
            `Warning: Skipping annotation due to missing 'vcfString'. ` +
              `Input: ${annotation?.originalInput || annotation?.input}`
          );
        }
        continue;
      }

      // Parse vcfString: CHROM-POS-REF-ALT (supports hyphenated contigs)
      const parsedVcf = _parseVcfString(annotation.vcfString);
      if (!parsedVcf) {
        if (debugOutput.enabled) {
          debugOutput(
            `Warning: Skipping due to unexpected vcfString format: '${annotation.vcfString}'. ` +
              `Expected CHROM-POS-REF-ALT. Input: ${annotation?.originalInput}`
          );
        }
        continue;
      }
      const { chrom, pos, ref, alt } = parsedVcf;

      // Determine ID: Use original input (rsID, HGVS) or fallback
      const id =
        annotation.originalInput && annotation.originalInput !== annotation.vcfString
          ? annotation.originalInput
          : '.';

      const info = annotation.vcfInfo;
      const structuralInfo =
        info &&
        typeof info === 'object' &&
        'END' in info &&
        typeof info.END === 'number' &&
        'SVTYPE' in info &&
        typeof info.SVTYPE === 'string'
          ? { END: info.END, SVTYPE: info.SVTYPE }
          : undefined;
      const posKey = structuralInfo
        ? `${chrom}:${pos}:${ref}:${alt}:${structuralInfo.END}`
        : `${chrom}:${pos}:${ref}`;
      // Use assigned key if available
      const key = annotation.variantKey || `${chrom}-${pos}-${ref}-${alt}`;

      // *** DEBUG POINT 18: Processing Non-VCF Annotation ***
      if (debugOutput.enabled) {
        debugOutput(
          `_groupAnnotationsByPosition (Non-VCF Path): Processing annotation ` +
            `Key='${key}', PosKey='${posKey}', ALT='${alt}'`
        );
      }

      if (!positionGroups.has(posKey)) {
        positionGroups.set(posKey, {
          chrom,
          pos,
          ref,
          id, // Use ID from the first annotation encountered for this position
          alts: new Map(), // Map<altAllele, { annotations: [] }>
        });
      }

      const group = positionGroups.get(posKey);
      if (!group) continue;
      // Use the ID from the *first* annotation seen for this posKey, but allow others if '.'
      if (group.id === '.' && id !== '.') {
        group.id = id;
      }

      if (!group.alts.has(alt)) {
        group.alts.set(alt, { annotations: [annotation], originalInfo: structuralInfo });
      } else {
        // If this ALT allele already exists for the position, add the annotation
        // This could happen if the same variant was input multiple times (e.g., rsID and HGVS)
        group.alts.get(alt)?.annotations.push(annotation);
      }
      if (debugOutput.enabled) {
        debugOutput(
          ` -> Updated group for PosKey='${posKey}', ALT='${alt}'. ` +
            `Annotations count: ${group.alts.get(alt)?.annotations.length || 0}`
        );
      }
    }
  }
  // *** DEBUG POINT 19: Final Position Groups ***
  if (debugOutput.enabled) {
    debugOutput(
      `_groupAnnotationsByPosition: Final positionGroups size=${positionGroups.size}. ` +
        `Keys: ${JSON.stringify(Array.from(positionGroups.keys()))}`
    );
  }
  return positionGroups;
}

/**
 * Formats the inheritance values of one ALT allele; '.' marks an allele without a call.
 *
 * @param {import('./dataTypes').Annotation[]|undefined} annotations - Annotations of the allele, if any.
 * @returns {{pattern: string, compHet: string}} VL_DED_INH and VL_COMPHET values.
 * @private
 */
function _formatInheritance(annotations) {
  const inheritance = annotations?.find(
    (annotation) => annotation.deducedInheritancePattern
  )?.deducedInheritancePattern;
  const result = { pattern: '.', compHet: '.' };
  if (!inheritance) return result;

  const isObject = typeof inheritance === 'object';
  const pattern = isObject ? inheritance.prioritizedPattern : inheritance;
  if (pattern && !/^(?:unknown|reference)$|^(?:unknown|error)_/.test(pattern)) {
    result.pattern = _safeInfoValue(pattern);
  }
  const details = isObject ? inheritance.compHetDetails : undefined;
  if ((details?.isCandidate || details?.isPossible) && details.partnerVariantKeys?.length) {
    const partners = _safeInfoValue(details.partnerVariantKeys.join(','));
    result.compHet = `${partners}|${_safeInfoValue(details.geneSymbol || '')}`;
  }
  return result;
}

/**
 * @param {string} value
 * @returns {string} Value without characters that delimit INFO fields or VL_COMPHET parts.
 * @private
 */
function _safeInfoValue(value) {
  return String(value).replace(/[;=,\s|]/g, '_');
}

/**
 * Formats the INFO field for a VCF line using the grouped annotations.
 *
 * @param {import('./dataTypes').VcfGroup} positionGroupData - Object containing data for a position and its ALTs.
 * @param {Array<string>} vlCsqFormatFields - Array defining fields for the VL_CSQ format.
 * @param {string[]|null} [originalColumns] - Pre-split columns of originalLine, if available.
 * @returns {string} The formatted INFO field string.
 * @private
 */
function _formatVcfInfoField(positionGroupData, vlCsqFormatFields, originalColumns = null) {
  const allCsqStringsForLine = [];
  const firstAltData = positionGroupData.alts?.values().next().value; // For original INFO

  // *** DEBUG POINT 20: Formatting INFO for Position ***
  if (debugOutput.enabled) {
    debugOutput(
      `_formatVcfInfoField: Formatting INFO for ` +
        `PosKey='${positionGroupData.chrom}:${positionGroupData.pos}:${positionGroupData.ref}'`
    );
  }

  // --- Collect CSQ ---
  for (const [altAllele, altData] of positionGroupData.alts.entries()) {
    // *** DEBUG POINT 21: Processing ALT within INFO ***
    if (debugOutput.enabled) {
      debugOutput(
        ` -> Processing ALT='${altAllele}'. Has ${altData.annotations?.length} annotation(s).`
      );
    }

    if (altData.annotations && altData.annotations.length > 0) {
      for (const annotation of altData.annotations) {
        // *** DEBUG POINT 22: Formatting CSQ String ***
        const csqString = formatVcfCsqString(annotation, vlCsqFormatFields, altAllele);
        if (debugOutput.enabled) {
          debugOutput(
            `  -> CSQ for Annotation (Input='${annotation.originalInput || annotation.input}'): '${csqString}'`
          );
        }
        if (csqString) {
          allCsqStringsForLine.push(csqString);
        }
      }
    }
  }

  // --- Prepare INFO parts ---
  const infoParts = [];

  // Add original INFO fields first (excluding managed tags)
  // *** DEBUG POINT 24: Original INFO Check ***
  if (debugOutput.enabled) {
    debugOutput(` -> Original INFO from first ALT: ${JSON.stringify(firstAltData?.originalInfo)}`);
  }
  if (originalColumns) {
    const originalInfo = originalColumns[7];
    if (originalInfo && originalInfo !== '.') {
      infoParts.push(
        ...originalInfo
          .split(';')
          .filter((part) => !['VL_CSQ', 'VL_DED_INH', 'VL_COMPHET'].includes(part.split('=')[0]))
      );
    }
  } else if (firstAltData?.originalInfo) {
    const originalInfoString = Object.entries(firstAltData.originalInfo)
      .filter(([key]) => !['VL_CSQ', 'VL_DED_INH', 'VL_COMPHET'].includes(key))
      .map(([key, value]) =>
        value === true || value === 'true' || value === '' ? key : `${key}=${value}`
      ) // Handle flags correctly
      .join(';');
    if (originalInfoString) {
      infoParts.push(originalInfoString);
    }
  }

  // Add VL_CSQ tag if there were consequences
  // *** DEBUG POINT 25: Adding CSQ and Inheritance Tags ***
  if (debugOutput.enabled) {
    debugOutput(
      ` -> Adding VL_CSQ: ${allCsqStringsForLine.length > 0 ? 'Yes' : 'No'}. Count: ${allCsqStringsForLine.length}`
    );
  }
  if (allCsqStringsForLine.length > 0) {
    infoParts.push(`VL_CSQ=${allCsqStringsForLine.join(',')}`);
  }
  // *** NOTE: If no CSQ strings, the tag is omitted entirely ***

  // *** ADD INHERITANCE TAGS ***
  // Number=A: one value per ALT, in the order of the ALT column written by _constructVcfLine
  const altAlleles = originalColumns
    ? originalColumns[4].split(',')
    : [...positionGroupData.alts.keys()];
  const inheritance = altAlleles.map((alt, index) =>
    _formatInheritance(
      positionGroupData.altAnnotations?.[index] || positionGroupData.alts.get(alt)?.annotations
    )
  );
  const patterns = inheritance.map(({ pattern }) => pattern);
  const compHets = inheritance.map(({ compHet }) => compHet);
  if (patterns.some((value) => value !== '.')) infoParts.push(`VL_DED_INH=${patterns.join(',')}`);
  if (compHets.some((value) => value !== '.')) infoParts.push(`VL_COMPHET=${compHets.join(',')}`);
  // *** END INHERITANCE TAGS ***

  const finalInfoString = infoParts.length > 0 ? infoParts.join(';') : '.';
  // *** DEBUG POINT 26: Final INFO String ***
  if (debugOutput.enabled) {
    debugOutput(` -> Final INFO string: '${finalInfoString}'`);
  }
  return finalInfoString;
}

/**
 * Constructs a VCF data line from the position group data and INFO string.
 *
 * @param {import('./dataTypes').VcfGroup} positionGroupData - Object containing data for a position and its ALTs.
 * @param {string} infoString - The formatted INFO field string.
 * @param {string[]|null} [originalColumns] - Pre-split columns of originalLine, if available.
 * @returns {string} The formatted VCF data line.
 * @private
 */
function _constructVcfLine(positionGroupData, infoString, originalColumns = null) {
  if (originalColumns) {
    originalColumns[7] = infoString;
    return originalColumns.join('\t');
  }
  const alts = Array.from(positionGroupData.alts.keys());
  const altAllelesString = alts.join(',');

  // Determine QUAL and FILTER values
  const firstAltData = positionGroupData.alts.values().next().value || null;

  // Get QUAL and FILTER from the first ALT data, if available
  const qual =
    firstAltData && firstAltData.originalQual !== undefined && firstAltData.originalQual !== null
      ? firstAltData.originalQual
      : '.';

  // Handle FILTER field according to VCF spec (accept both array and string representations)
  let filter = 'PASS'; // Default to PASS for non-VCF input or undefined filter
  const rawFilter = firstAltData?.originalFilter;
  const filterItems = Array.isArray(rawFilter)
    ? rawFilter
    : typeof rawFilter === 'string'
      ? rawFilter.split(';')
      : [];
  if (filterItems.length > 0) {
    const validFilters = filterItems.filter((f) => f && f !== 'PASS' && f !== '.');
    if (validFilters.length > 0) {
      filter = validFilters.join(';');
    }
  }

  // Construct the VCF data line
  return [
    positionGroupData.chrom,
    positionGroupData.pos,
    positionGroupData.id, // Use the determined ID for the position
    positionGroupData.ref,
    altAllelesString,
    qual,
    filter,
    infoString,
  ].join('\t');
}

/**
 * Generates default VCF header lines when original VCF data is not available.
 *
 * @returns {Array<string>} Array of default VCF header lines
 * @private
 */
function _generateDefaultVcfHeader() {
  // Create a minimal VCF header with variant linker specific fields
  const headerLines = [
    '##fileformat=VCFv4.2',
    `##fileDate=${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`,
    '##source=variant-linker',
    '##INFO=<ID=VARIANT_LINKER,Number=0,Type=Flag,Description="Variant processed by variant-linker">',
    '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO',
  ];

  return headerLines;
}

/**
 * Builds complete VCF header lines including SV INFO/ALT declarations when needed.
 *
 * @param {import('./dataTypes').Annotation[]} annotationData
 * @param {Array<string>|undefined|null} vcfHeaderLines
 * @param {Array<string>} vlCsqFormatFields
 * @returns {Array<string>}
 * @private
 */
function _buildVcfHeaderLines(annotationData, vcfHeaderLines, vlCsqFormatFields) {
  const finalHeaderLines = _prepareVcfHeader(vcfHeaderLines, vlCsqFormatFields);
  if (annotationData?.some((annotation) => annotation.vcfInfo)) {
    const declarations = [
      '##INFO=<ID=END,Number=1,Type=Integer,Description="End position of the structural variant">',
      '##INFO=<ID=SVTYPE,Number=1,Type=String,Description="Structural variant type">',
    ];
    const symbolicAlleles = new Set(
      annotationData
        .map((annotation) =>
          annotation.vcfString ? _parseVcfString(annotation.vcfString)?.alt : undefined
        )
        .filter((allele) => allele && SYMBOLIC_ALT_REGEX.test(allele))
    );
    for (const allele of symbolicAlleles) {
      declarations.push(
        `##ALT=<ID=${allele?.slice(1, -1)},Description="Symbolic structural variant">`
      );
    }
    for (const declaration of declarations) {
      const prefix = declaration.slice(0, declaration.indexOf(','));
      if (!finalHeaderLines.some((line) => line.startsWith(`${prefix},`))) {
        finalHeaderLines.splice(
          finalHeaderLines.findIndex((line) => line.startsWith('#CHROM')),
          0,
          declaration
        );
      }
    }
  }
  return finalHeaderLines;
}

/**
 * Yields VCF header and batched (BATCH_ROWS = 256) data lines whose concatenation
 * matches `formatAnnotationsToVcf` byte-for-byte without materializing one giant string.
 *
 * @param {import('./dataTypes').Annotation[]} annotationData - Array of annotation results.
 * @param {Map<string, import('./dataTypes').FormatterEntry>|null|undefined} vcfRecordMap - Optional map from VCF input.
 * @param {Array<string>|undefined|null} vcfHeaderLines - Optional original VCF header lines.
 * @param {Array<string>} vlCsqFormatFields - Fields for the VL_CSQ tag format.
 * @returns {Generator<string>}
 */
function* formatAnnotationsToVcfPieces(
  annotationData,
  vcfRecordMap,
  vcfHeaderLines,
  vlCsqFormatFields
) {
  if (debugOutput.enabled) {
    debugOutput(
      `formatAnnotationsToVcf: Starting formatting. ` +
        `Annotation count=${annotationData?.length}, vcfRecordMap size=${vcfRecordMap?.size}`
    );
  }
  const finalHeaderLines = _buildVcfHeaderLines(annotationData, vcfHeaderLines, vlCsqFormatFields);
  if (finalHeaderLines.length > 0) {
    yield finalHeaderLines.join('\n') + '\n';
  }

  if (
    (!annotationData || !Array.isArray(annotationData) || annotationData.length === 0) &&
    !vcfRecordMap?.size
  ) {
    debugOutput('No annotation data provided for VCF output. Returning header only.');
    return;
  }

  const positionGroups = _groupAnnotationsByPosition(annotationData, vcfRecordMap);
  debugOutput(`Grouped annotations into ${positionGroups.size} positions.`);

  /** @type {string[]} */
  const batch = [];
  let totalDataLines = 0;
  for (const [, groupData] of positionGroups.entries()) {
    if (!groupData.alts || groupData.alts.size === 0) continue;
    const originalColumns = groupData.originalLine ? groupData.originalLine.split('\t') : null;
    const infoString = _formatVcfInfoField(groupData, vlCsqFormatFields, originalColumns);
    batch.push(_constructVcfLine(groupData, infoString, originalColumns));
    totalDataLines++;
    if (batch.length === BATCH_ROWS) {
      yield batch.join('\n') + '\n';
      batch.length = 0;
    }
  }
  if (batch.length > 0) {
    yield batch.join('\n') + '\n';
  }

  if (debugOutput.enabled) {
    debugOutput(`formatAnnotationsToVcf: Generated ${totalDataLines} data lines.`);
    if (totalDataLines === 0 && annotationData.length > 0) {
      debugOutput(
        'Warning: VCF output contains only header lines, but there were annotations to process. Check grouping or formatting logic.'
      );
    }
  }
}

/**
 * Formats annotation results into a complete VCF string.
 *
 * @param {import('./dataTypes').Annotation[]} annotationData - Array of annotation results.
 * @param {Map<string, import('./dataTypes').FormatterEntry>|null|undefined} vcfRecordMap - Optional map from VCF input.
 * @param {Array<string>|undefined|null} vcfHeaderLines - Optional original VCF header lines.
 * @param {Array<string>} vlCsqFormatFields - Fields for the VL_CSQ tag format.
 * @returns {string} The complete VCF formatted content.
 */
function formatAnnotationsToVcf(annotationData, vcfRecordMap, vcfHeaderLines, vlCsqFormatFields) {
  return Array.from(
    formatAnnotationsToVcfPieces(annotationData, vcfRecordMap, vcfHeaderLines, vlCsqFormatFields)
  ).join('');
}

module.exports = {
  formatAnnotationsToVcf,
  formatAnnotationsToVcfPieces,
  // Do NOT export internal helpers
};
