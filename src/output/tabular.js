'use strict';
const { getDefaultColumnConfig } = require('./columns');

/** @typedef {{spreadsheetSafe?: boolean}} TabularOptions */

const TSV_SPECIAL_RE = /[\\\t\r\n]/;
const CSV_SPECIAL_RE = /["\r\n]/;
const FORMULA_PREFIX_RE = /^\s*[=+@-]/;
const NUMERIC_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

/**
 * TSV uses reversible backslash escapes for literal backslashes, tabs and newlines.
 * CSV uses quoted fields with doubled quotes. Spreadsheet protection is opt-in;
 * signed numbers and scientific notation retain their numeric representation.
 * @param {unknown} value
 * @param {string} delimiter
 * @param {TabularOptions} options
 * @returns {string}
 */
function serializeCell(value, delimiter, options) {
  let text =
    value === null || value === undefined
      ? ''
      : typeof value === 'string'
        ? value
        : Array.isArray(value)
          ? value.join(';')
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value);
  if (options.spreadsheetSafe && FORMULA_PREFIX_RE.test(text) && !NUMERIC_RE.test(text.trim())) {
    text = "'" + text;
  }
  if (delimiter === '\t') {
    if (!TSV_SPECIAL_RE.test(text)) return text;
    return text
      .replace(/\\/g, '\\\\')
      .replace(/\t/g, '\\t')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
  }
  if (text.includes(delimiter) || CSV_SPECIAL_RE.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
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
  const colCount = columnConfig.length;
  const headers = new Array(colCount);
  for (let i = 0; i < colCount; i++) headers[i] = columnConfig[i].header;
  const lines = includeHeader
    ? [headers.map((header) => serializeCell(header, delimiter, options)).join(delimiter)]
    : [];
  if (Array.isArray(flatRows)) {
    const cells = new Array(colCount);
    for (let r = 0; r < flatRows.length; r++) {
      const row = flatRows[r];
      for (let i = 0; i < colCount; i++) {
        cells[i] = serializeCell(row[headers[i]], delimiter, options);
      }
      lines.push(cells.join(delimiter));
    }
  }
  return lines.join('\n');
}

module.exports = { formatToTabular, serializeCell };
