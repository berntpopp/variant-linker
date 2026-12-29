'use strict';
const { getDefaultColumnConfig } = require('./columns');

/** @typedef {{spreadsheetSafe?: boolean}} TabularOptions */
/** @typedef {(value: unknown, annotation?: import('../dataTypes').Annotation, parent?: import('../dataTypes').Annotation) => unknown} ColumnFormatter */
/**
 * @typedef {{
 *   kind: number, slotIndex: number, header: string, key: string, fieldId: number,
 *   parts: string[] | null, defaultValue: unknown, formatter: ColumnFormatter | null,
 *   serDefault: string, serInvalid: string, isCadd: boolean, usesParentFallback?: boolean
 * }} CompiledColumn
 * @typedef {{slotIndex: number, cols: CompiledColumn[], partsBuf: string[] | null}} TopColumnGroup
 * @typedef {{
 *   slotCount: number, topGroups: TopColumnGroup[], csqSimple: CompiledColumn[],
 *   csqFormatted: CompiledColumn[], csqOther: CompiledColumn[], csqAll: CompiledColumn[],
 *   slot0Csq: CompiledColumn | null
 * }} TabularPlan
 * @typedef {{
 *   KIND_SIMPLE: number,
 *   KIND_SIMPLE_FMT: number,
 *   buildTabularPlan: (
 *     columnConfig: import('../analysisTypes').Column[],
 *     mode: number,
 *     delimiter: string,
 *     spreadsheetSafe: boolean
 *   ) => TabularPlan,
 *   extractCompiled: (
 *     dataObject: unknown,
 *     col: CompiledColumn,
 *     parent?: import('../dataTypes').Annotation
 *   ) => unknown,
 *   readSimpleField: (source: Record<string,unknown>, fieldId: number, key: string) => unknown,
 *   countFlattenedRows: (annotationData: import('../dataTypes').Annotation[]) => number
 * }} AnnotationExtractorBridge
 */

const TSV_SPECIAL_RE = /[\\\t\r\n]/;
const CSV_SPECIAL_RE = /["\r\n]/;
const CSV_COMMA_SPECIAL_RE = /[,"\r\n]/;
const FORMULA_PREFIX_RE = /^\s*[=+@-]/;
const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

const MODE_TSV = 0;
const MODE_CSV = 1;
const MODE_TSV_SAFE = 2;
const MODE_CSV_SAFE = 3;
const MODE_CUSTOM = 4;

const BATCH_ROWS = 256;

/**
 * Resolve a compact integer serialization mode once per table so hot loops
 * avoid repeated delimiter and option branching.
 * @param {string} delimiter
 * @param {TabularOptions} [options]
 * @returns {number}
 */
function getSerializeMode(delimiter, options) {
  const safe = Boolean(options && options.spreadsheetSafe);
  if (delimiter === '\t') return safe ? MODE_TSV_SAFE : MODE_TSV;
  if (delimiter === ',') return safe ? MODE_CSV_SAFE : MODE_CSV;
  return MODE_CUSTOM;
}

/**
 * @param {string} text
 * @returns {string}
 */
function guardSpreadsheetFormula(text) {
  const c0 = text.charCodeAt(0);
  if (c0 >= 48 && c0 <= 122 && c0 !== 61 && c0 !== 64) {
    return text;
  }
  if (FORMULA_PREFIX_RE.test(text) && !NUMERIC_RE.test(text.trim())) {
    return "'" + text;
  }
  return text;
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeTsvText(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

/**
 * @param {string} text
 * @param {string} delimiter
 * @returns {string}
 */
function escapeCustomText(text, delimiter) {
  if (text.includes(delimiter) || CSV_SPECIAL_RE.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Cold path for spreadsheet-safe and custom-delimiter string serialization.
 * Kept separate so the common TSV/CSV fast path stays small enough for V8 inlining.
 * @param {string} text
 * @param {number} mode
 * @param {string} delimiter
 * @param {boolean} spreadsheetSafe
 * @returns {string}
 */
function serializeStringSlow(text, mode, delimiter, spreadsheetSafe) {
  if (mode === MODE_TSV) return TSV_SPECIAL_RE.test(text) ? escapeTsvText(text) : text;
  if (mode === MODE_CSV) {
    return CSV_COMMA_SPECIAL_RE.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }
  if (mode === MODE_TSV_SAFE) {
    const safeText = guardSpreadsheetFormula(text);
    return TSV_SPECIAL_RE.test(safeText) ? escapeTsvText(safeText) : safeText;
  }
  if (mode === MODE_CSV_SAFE) {
    const safeText = guardSpreadsheetFormula(text);
    return CSV_COMMA_SPECIAL_RE.test(safeText) ? `"${safeText.replace(/"/g, '""')}"` : safeText;
  }
  return escapeCustomText(spreadsheetSafe ? guardSpreadsheetFormula(text) : text, delimiter);
}

/**
 * Cold path for non-string, non-finite-number cell values.
 * @param {unknown} value
 * @param {number} mode
 * @param {string} delimiter
 * @param {boolean} spreadsheetSafe
 * @returns {string}
 */
function serializeNonStringSlow(value, mode, delimiter, spreadsheetSafe) {
  if (mode !== MODE_CUSTOM && typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  const text = Array.isArray(value)
    ? value.join(';')
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);
  return serializeStringSlow(text, mode, delimiter, spreadsheetSafe);
}

/**
 * Compact monomorphic cell serializer driven by a pre-resolved mode enum so V8
 * inlines the common TSV/CSV/empty/numeric fast paths across hot loops.
 * @param {unknown} value
 * @param {number} mode
 * @param {string} delimiter
 * @param {boolean} spreadsheetSafe
 * @returns {string}
 */
function serializeCellWithMode(value, mode, delimiter, spreadsheetSafe) {
  if (value === '' || value === null || value === undefined) {
    return mode === MODE_CUSTOM && delimiter === '' ? '""' : '';
  }
  if (typeof value === 'string') {
    if (mode === MODE_TSV) return TSV_SPECIAL_RE.test(value) ? escapeTsvText(value) : value;
    if (mode === MODE_CSV) {
      return CSV_COMMA_SPECIAL_RE.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
    }
    return serializeStringSlow(value, mode, delimiter, spreadsheetSafe);
  }
  if (mode !== MODE_CUSTOM && typeof value === 'number' && Number.isFinite(value)) {
    return '' + value;
  }
  return serializeNonStringSlow(value, mode, delimiter, spreadsheetSafe);
}

/**
 * TSV uses reversible backslash escapes for literal backslashes, tabs and newlines.
 * CSV uses quoted fields with doubled quotes. Spreadsheet protection is opt-in;
 * signed numbers and scientific notation retain their numeric representation.
 * @param {unknown} value
 * @param {string} delimiter
 * @param {TabularOptions} [options]
 * @returns {string}
 */
function serializeCell(value, delimiter, options = {}) {
  const spreadsheetSafe = Boolean(options && options.spreadsheetSafe);
  const mode = getSerializeMode(delimiter, options);
  return serializeCellWithMode(value, mode, delimiter, spreadsheetSafe);
}

/**
 * @param {Record<string,unknown>[]} flatRows
 * @param {import('../analysisTypes').Column[]} columnConfig
 * @param {string} delimiter
 * @param {boolean} [includeHeader]
 * @param {TabularOptions} [options]
 * @returns {string}
 */
function formatToTabular(
  flatRows,
  columnConfig = getDefaultColumnConfig(),
  delimiter = ',',
  includeHeader = true,
  options = {}
) {
  const spreadsheetSafe = Boolean(options && options.spreadsheetSafe);
  const mode = getSerializeMode(delimiter, options);
  const colCount = columnConfig.length;
  const headers = new Array(colCount);
  const headerCells = includeHeader ? new Array(colCount) : null;
  for (let i = 0; i < colCount; i++) {
    const header = columnConfig[i].header;
    headers[i] = header;
    if (headerCells) {
      headerCells[i] = serializeCellWithMode(header, mode, delimiter, spreadsheetSafe);
    }
  }
  const chunks = headerCells ? [headerCells.join(delimiter)] : [];

  if (!Array.isArray(flatRows) || flatRows.length === 0) {
    return chunks.length > 0 ? chunks[0] : '';
  }

  const rowCount = flatRows.length;
  if (colCount === 0) {
    const emptyRows = rowCount > 1 ? '\n'.repeat(rowCount - 1) : '';
    if (chunks.length > 0) chunks.push(emptyRows);
    else return emptyRows;
    return chunks.join('\n');
  }

  if (colCount === 1) {
    const key = headers[0];
    const lines = new Array(rowCount);
    for (let r = 0; r < rowCount; r++) {
      lines[r] = serializeCellWithMode(flatRows[r][key], mode, delimiter, spreadsheetSafe);
    }
    return chunks.length > 0 ? `${chunks[0]}\n${lines.join('\n')}` : lines.join('\n');
  }

  const stride = colCount - 1;
  const batchCells = new Array(BATCH_ROWS * stride + 1);
  let batchRows = 0;

  for (let r = 0; r < rowCount; r++) {
    const row = flatRows[r];
    const base = batchRows * stride;
    const firstCell = serializeCellWithMode(row[headers[0]], mode, delimiter, spreadsheetSafe);
    if (batchRows === 0) batchCells[0] = firstCell;
    else batchCells[base] += '\n' + firstCell;
    for (let i = 1; i < colCount; i++) {
      batchCells[base + i] = serializeCellWithMode(
        row[headers[i]],
        mode,
        delimiter,
        spreadsheetSafe
      );
    }
    batchRows++;
    if (batchRows === BATCH_ROWS) {
      chunks.push(batchCells.join(delimiter));
      batchRows = 0;
    }
  }

  if (batchRows > 0) {
    batchCells.length = batchRows * stride + 1;
    chunks.push(batchCells.join(delimiter));
  }

  return chunks.length === 1 ? chunks[0] : chunks.join('\n');
}

/**
 * Create the direct annotation-to-tabular formatters wired to the compiled field extractor.
 * Keeps tabular layout, batch joining, and cell escaping owned by `src/output/tabular.js`.
 * @param {AnnotationExtractorBridge} extractor
 */
function createAnnotationTabularFormatters(extractor) {
  const {
    KIND_SIMPLE,
    KIND_SIMPLE_FMT,
    buildTabularPlan,
    extractCompiled,
    readSimpleField,
    countFlattenedRows,
  } = extractor;

  /** @typedef {{mode: number, delimiter: string, spreadsheetSafe: boolean}} SerCtx */

  /** @param {unknown} consequence @param {CompiledColumn} col @param {import('../dataTypes').Annotation} annotation @param {SerCtx} ctx @returns {string} */
  function serializeConsequenceCol(consequence, col, annotation, ctx) {
    if (!consequence || typeof consequence !== 'object') return col.serInvalid;
    const source = /** @type {Record<string,unknown>} */ (consequence);
    if (col.kind === KIND_SIMPLE) {
      const raw = readSimpleField(source, col.fieldId, col.key);
      return raw === undefined || raw === null
        ? col.serDefault
        : serializeCellWithMode(raw, ctx.mode, ctx.delimiter, ctx.spreadsheetSafe);
    }
    if (col.kind === KIND_SIMPLE_FMT) {
      const raw = readSimpleField(source, col.fieldId, col.key);
      const fn = /** @type {ColumnFormatter} */ (col.formatter);
      return serializeCellWithMode(
        fn(raw === undefined || raw === null ? col.defaultValue : raw, source, annotation),
        ctx.mode,
        ctx.delimiter,
        ctx.spreadsheetSafe
      );
    }
    return serializeCellWithMode(
      extractCompiled(source, col, annotation),
      ctx.mode,
      ctx.delimiter,
      ctx.spreadsheetSafe
    );
  }

  /** @param {import('../dataTypes').Annotation} annotation @param {TopColumnGroup} group @param {SerCtx} ctx @returns {string} */
  function serializeTopGroup(annotation, group, ctx) {
    const gCols = group.cols;
    if (gCols.length === 1) {
      return serializeCellWithMode(
        extractCompiled(annotation, gCols[0]),
        ctx.mode,
        ctx.delimiter,
        ctx.spreadsheetSafe
      );
    }
    const parts = /** @type {string[]} */ (group.partsBuf);
    for (let j = 0; j < gCols.length; j++) {
      parts[j] = serializeCellWithMode(
        extractCompiled(annotation, gCols[j]),
        ctx.mode,
        ctx.delimiter,
        ctx.spreadsheetSafe
      );
    }
    return parts.join(ctx.delimiter);
  }

  /** @param {CompiledColumn} col @param {import('../dataTypes').Annotation} ann @param {boolean} hasTopCadd @param {string} topCaddSer @param {SerCtx} ctx @returns {string} */
  function serializeFallbackCol(col, ann, hasTopCadd, topCaddSer, ctx) {
    if (col.isCadd && hasTopCadd) return topCaddSer;
    if (col.usesParentFallback && col.formatter) {
      return serializeCellWithMode(
        col.formatter(col.defaultValue, undefined, ann),
        ctx.mode,
        ctx.delimiter,
        ctx.spreadsheetSafe
      );
    }
    return col.serDefault;
  }

  /** @param {import('../analysisTypes').Column[]} columnConfig @param {SerCtx} ctx @returns {string} */
  function buildHeader(columnConfig, ctx) {
    const cells = new Array(columnConfig.length);
    for (let i = 0; i < columnConfig.length; i++) {
      cells[i] = serializeCellWithMode(
        columnConfig[i].header,
        ctx.mode,
        ctx.delimiter,
        ctx.spreadsheetSafe
      );
    }
    return cells.join(ctx.delimiter);
  }

  /** @param {import('../dataTypes').Annotation[]} annotationData @param {TabularPlan} plan @param {SerCtx} ctx @param {{rowCount: number}} counter @returns {Generator<string>} */
  function* iterateTabularDataBatches(annotationData, plan, ctx, counter) {
    const { slotCount, topGroups, csqSimple, csqFormatted, csqOther, csqAll, slot0Csq } = plan;
    const { mode, delimiter, spreadsheetSafe } = ctx;

    if (slotCount === 1) {
      /** @type {string[]} */
      const batch = [];
      for (let a = 0; a < annotationData.length; a++) {
        const ann = annotationData[a];
        const consequences =
          ann && typeof ann === 'object' ? ann.transcript_consequences : undefined;
        if (topGroups.length === 1) {
          const line = serializeTopGroup(ann, topGroups[0], ctx);
          const n =
            Array.isArray(consequences) && consequences.length > 0 ? consequences.length : 1;
          for (let r = 0; r < n; r++) {
            batch.push(line);
            counter.rowCount++;
            if (batch.length === BATCH_ROWS) {
              yield batch.join('\n');
              batch.length = 0;
            }
          }
        } else {
          const onlyCsq = /** @type {CompiledColumn} */ (slot0Csq);
          if (Array.isArray(consequences) && consequences.length > 0) {
            for (let c = 0; c < consequences.length; c++) {
              batch.push(serializeConsequenceCol(consequences[c], onlyCsq, ann, ctx));
              counter.rowCount++;
              if (batch.length === BATCH_ROWS) {
                yield batch.join('\n');
                batch.length = 0;
              }
            }
          } else {
            const hasTopCadd = Boolean(
              ann && typeof ann === 'object' && ann.cadd_phred !== undefined
            );
            const topCaddSer = hasTopCadd
              ? serializeCellWithMode(ann.cadd_phred, mode, delimiter, spreadsheetSafe)
              : '';
            batch.push(serializeFallbackCol(onlyCsq, ann, hasTopCadd, topCaddSer, ctx));
            counter.rowCount++;
            if (batch.length === BATCH_ROWS) {
              yield batch.join('\n');
              batch.length = 0;
            }
          }
        }
      }
      if (batch.length > 0) yield batch.join('\n');
      return;
    }

    const stride = slotCount - 1;
    const batchCells = new Array(BATCH_ROWS * stride + 1);
    let batchRows = 0;
    const topLen = topGroups.length;
    /** @type {string[]} */
    const topVals = new Array(topLen);
    const topSlotIdx = topGroups.map((g) => g.slotIndex);
    const slot0IsTop = topLen > 0 && topSlotIdx[0] === 0;
    const simpLen = csqSimple.length;
    const fmtLen = csqFormatted.length;
    const othLen = csqOther.length;
    const csqFallback = slot0IsTop ? csqAll : csqAll.slice(1);
    const fbLen = csqFallback.length;

    for (let a = 0; a < annotationData.length; a++) {
      const ann = annotationData[a];
      for (let g = 0; g < topLen; g++) topVals[g] = serializeTopGroup(ann, topGroups[g], ctx);
      const top0Nl = slot0IsTop ? '\n' + topVals[0] : '';
      const consequences = ann && typeof ann === 'object' ? ann.transcript_consequences : undefined;
      if (Array.isArray(consequences) && consequences.length > 0) {
        for (let c = 0; c < consequences.length; c++) {
          const csq = consequences[c];
          const base = batchRows * stride;
          if (slot0IsTop) {
            if (batchRows === 0) batchCells[0] = topVals[0];
            else batchCells[base] += top0Nl;
            for (let g = 1; g < topLen; g++) batchCells[base + topSlotIdx[g]] = topVals[g];
          } else {
            const v0 = serializeConsequenceCol(
              csq,
              /** @type {CompiledColumn} */ (slot0Csq),
              ann,
              ctx
            );
            if (batchRows === 0) batchCells[0] = v0;
            else batchCells[base] += '\n' + v0;
            for (let g = 0; g < topLen; g++) batchCells[base + topSlotIdx[g]] = topVals[g];
          }

          if (csq && typeof csq === 'object') {
            const csqObj = /** @type {Record<string,unknown>} */ (csq);
            for (let k = 0; k < simpLen; k++) {
              const col = csqSimple[k];
              const raw = readSimpleField(csqObj, col.fieldId, col.key);
              batchCells[base + col.slotIndex] =
                raw === undefined || raw === null
                  ? col.serDefault
                  : serializeCellWithMode(raw, mode, delimiter, spreadsheetSafe);
            }
            for (let k = 0; k < fmtLen; k++) {
              const col = csqFormatted[k];
              const raw = readSimpleField(csqObj, col.fieldId, col.key);
              const fn = /** @type {ColumnFormatter} */ (col.formatter);
              batchCells[base + col.slotIndex] = serializeCellWithMode(
                fn(raw === undefined || raw === null ? col.defaultValue : raw, csqObj, ann),
                mode,
                delimiter,
                spreadsheetSafe
              );
            }
            for (let k = 0; k < othLen; k++) {
              const col = csqOther[k];
              batchCells[base + col.slotIndex] = serializeCellWithMode(
                extractCompiled(csqObj, col, ann),
                mode,
                delimiter,
                spreadsheetSafe
              );
            }
          } else {
            for (let k = 0; k < fbLen; k++) {
              batchCells[base + csqFallback[k].slotIndex] = csqFallback[k].serInvalid;
            }
          }
          batchRows++;
          counter.rowCount++;
          if (batchRows === BATCH_ROWS) {
            yield batchCells.join(delimiter);
            batchRows = 0;
          }
        }
      } else {
        const base = batchRows * stride;
        const hasTopCadd = Boolean(ann && typeof ann === 'object' && ann.cadd_phred !== undefined);
        const topCaddSer = hasTopCadd
          ? serializeCellWithMode(ann.cadd_phred, mode, delimiter, spreadsheetSafe)
          : '';
        if (slot0IsTop) {
          if (batchRows === 0) batchCells[0] = topVals[0];
          else batchCells[base] += top0Nl;
          for (let g = 1; g < topLen; g++) batchCells[base + topSlotIdx[g]] = topVals[g];
        } else {
          const v0 = serializeFallbackCol(
            /** @type {CompiledColumn} */ (slot0Csq),
            ann,
            hasTopCadd,
            topCaddSer,
            ctx
          );
          if (batchRows === 0) batchCells[0] = v0;
          else batchCells[base] += '\n' + v0;
          for (let g = 0; g < topLen; g++) batchCells[base + topSlotIdx[g]] = topVals[g];
        }
        for (let k = 0; k < fbLen; k++) {
          const col = csqFallback[k];
          batchCells[base + col.slotIndex] = serializeFallbackCol(
            col,
            ann,
            hasTopCadd,
            topCaddSer,
            ctx
          );
        }
        batchRows++;
        counter.rowCount++;
        if (batchRows === BATCH_ROWS) {
          yield batchCells.join(delimiter);
          batchRows = 0;
        }
      }
    }

    if (batchRows > 0) {
      batchCells.length = batchRows * stride + 1;
      yield batchCells.join(delimiter);
    }
  }

  /** @param {import('../dataTypes').Annotation[]} annotationData @param {import('../analysisTypes').Column[]} columnConfig @param {string} delimiter @param {TabularOptions} [options] @returns {{header: string, data: string, rowCount: number}} */
  function formatAnnotationsToTabular(
    annotationData,
    columnConfig = getDefaultColumnConfig(),
    delimiter = ',',
    options = {}
  ) {
    const ctx = {
      mode: getSerializeMode(delimiter, options),
      delimiter,
      spreadsheetSafe: Boolean(options && options.spreadsheetSafe),
    };
    const header = buildHeader(columnConfig, ctx);
    if (!Array.isArray(annotationData) || annotationData.length === 0) {
      return { header, data: '', rowCount: 0 };
    }
    if (columnConfig.length === 0) {
      const rowCount = countFlattenedRows(annotationData);
      return { header, data: rowCount > 1 ? '\n'.repeat(rowCount - 1) : '', rowCount };
    }
    const plan = buildTabularPlan(columnConfig, ctx.mode, delimiter, ctx.spreadsheetSafe);
    const counter = { rowCount: 0 };
    /** @type {string[]} */
    const chunks = [];
    for (const chunk of iterateTabularDataBatches(annotationData, plan, ctx, counter)) {
      chunks.push(chunk);
    }
    return {
      header,
      data: chunks.length === 0 ? '' : chunks.length === 1 ? chunks[0] : chunks.join('\n'),
      rowCount: counter.rowCount,
    };
  }

  /** @param {import('../dataTypes').Annotation[]} annotationData @param {import('../analysisTypes').Column[]} columnConfig @param {string} delimiter @param {TabularOptions} [options] @returns {Generator<string>} */
  function* formatAnnotationsToTabularPieces(
    annotationData,
    columnConfig = getDefaultColumnConfig(),
    delimiter = ',',
    options = {}
  ) {
    const ctx = {
      mode: getSerializeMode(delimiter, options),
      delimiter,
      spreadsheetSafe: Boolean(options && options.spreadsheetSafe),
    };
    const header = buildHeader(columnConfig, ctx);
    if (header !== '') yield header;
    if (!Array.isArray(annotationData) || annotationData.length === 0) return;
    if (columnConfig.length === 0) {
      const rowCount = countFlattenedRows(annotationData);
      if (rowCount > 1) {
        for (let rem = rowCount; rem > 0; rem -= BATCH_ROWS) {
          yield '\n'.repeat(Math.min(rem, BATCH_ROWS));
        }
      }
      return;
    }
    const plan = buildTabularPlan(columnConfig, ctx.mode, delimiter, ctx.spreadsheetSafe);
    const counter = { rowCount: 0 };
    let yieldedData = false;
    for (const chunk of iterateTabularDataBatches(annotationData, plan, ctx, counter)) {
      if (yieldedData || chunk !== '') {
        yield '\n' + chunk;
        yieldedData = true;
      }
    }
  }

  return { formatAnnotationsToTabular, formatAnnotationsToTabularPieces };
}

/**
 * Legacy factory returning only `formatAnnotationsToTabular`.
 * @param {AnnotationExtractorBridge} extractor
 */
function createAnnotationTabularFormatter(extractor) {
  return createAnnotationTabularFormatters(extractor).formatAnnotationsToTabular;
}

module.exports = {
  createAnnotationTabularFormatter,
  createAnnotationTabularFormatters,
  formatToTabular,
  getSerializeMode,
  serializeCell,
  serializeCellWithMode,
};
