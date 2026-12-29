'use strict';

const schema = require('../schema/variant_annotation.schema.json');

const METADATA_KEYWORDS = new Set(['$schema', '@context', '@type', 'title', 'description']);
const VALIDATION_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'items',
  'oneOf',
  'additionalProperties',
  'format',
]);
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** @param {string} value @returns {boolean} */
function isRfc3339DateTime(value) {
  const m = RFC3339_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 60) return false;
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maxDay = month === 2 && isLeap ? 29 : DAYS_IN_MONTH[month - 1];
  if (day < 1 || day > maxDay) return false;
  let tzOffset = 0;
  if (m[7] !== 'Z' && m[7] !== 'z') {
    const tzH = Number(m[7].slice(1, 3));
    const tzM = Number(m[7].slice(4, 6));
    if (tzH > 23 || tzM > 59) return false;
    tzOffset = (m[7][0] === '+' ? 1 : -1) * (tzH * 60 + tzM);
  }
  if (second === 60 && (((hour * 60 + minute - tzOffset) % 1440) + 1440) % 1440 !== 1439) {
    return false;
  }
  return true;
}

/** @param {unknown} value @param {string} expected @param {string} path @returns {boolean} */
function matchesType(value, expected, path) {
  if (expected === 'object')
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'string') return typeof value === 'string';
  if (expected === 'number') return typeof value === 'number';
  if (expected === 'boolean') return typeof value === 'boolean';
  if (expected === 'null') return value === null;
  throw new Error(`Unsupported JSON Schema type "${expected}" at ${path}`);
}

/** @param {unknown} value @param {Record<string, any>} node @param {string} path @param {string[]} errors */
function validateNode(value, node, path, errors) {
  for (const key of Object.keys(node)) {
    if (!METADATA_KEYWORDS.has(key) && !VALIDATION_KEYWORDS.has(key)) {
      throw new Error(`Unsupported JSON Schema keyword "${key}" at ${path}`);
    }
  }
  if (node.type !== undefined && !matchesType(value, node.type, path)) {
    errors.push(`${path} must be ${node.type}`);
    return;
  }
  if (node.format !== undefined && typeof value === 'string') {
    if (node.format !== 'date-time') {
      throw new Error(`Unsupported JSON Schema format "${node.format}" at ${path}`);
    }
    if (!isRfc3339DateTime(value)) errors.push(`${path} must match format "date-time"`);
  }
  if (Array.isArray(node.oneOf)) {
    let matches = 0;
    for (const branch of node.oneOf) {
      /** @type {string[]} */
      const branchErrors = [];
      validateNode(value, branch, path, branchErrors);
      if (branchErrors.length === 0) matches++;
    }
    if (matches !== 1) errors.push(`${path} must match exactly one schema in oneOf`);
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = /** @type {Record<string, unknown>} */ (value);
    if (Array.isArray(node.required)) {
      for (const req of node.required) {
        if (!Object.prototype.hasOwnProperty.call(record, req) || record[req] === undefined) {
          errors.push(`${path} must have required property '${req}'`);
        }
      }
    }
    if (node.properties && typeof node.properties === 'object') {
      for (const [prop, propSchema] of Object.entries(node.properties)) {
        if (Object.prototype.hasOwnProperty.call(record, prop) && record[prop] !== undefined) {
          validateNode(record[prop], propSchema, `${path}/${prop}`, errors);
        }
      }
    }
    if (node.additionalProperties !== undefined && node.additionalProperties !== true) {
      const props = node.properties || {};
      for (const key of Object.keys(record)) {
        if (Object.prototype.hasOwnProperty.call(props, key) || record[key] === undefined) continue;
        if (node.additionalProperties === false) {
          errors.push(`${path} must NOT have additional property '${key}'`);
        } else if (
          typeof node.additionalProperties === 'object' &&
          node.additionalProperties !== null
        ) {
          validateNode(record[key], node.additionalProperties, `${path}/${key}`, errors);
        }
      }
    }
  }
  if (Array.isArray(value) && node.items && typeof node.items === 'object') {
    for (let i = 0; i < value.length; i++) {
      validateNode(value[i], node.items, `${path}/${i}`, errors);
    }
  }
}

/** Add a JSON-LD Dataset envelope while retaining the versioned annotation payload.
 * @template {object} T @param {T} output */
function mapOutputToSchemaOrg(output) {
  return {
    ...output,
    '@context': 'https://schema.org',
    '@type': 'Dataset',
    name: 'Genetic Variant Annotation Dataset',
    schemaVersion: '1',
  };
}

/** @param {unknown} output @param {string} [schemaPath] */
function validateSchemaOrgOutput(output, schemaPath) {
  void schemaPath; // Compatibility argument: the bundled schema is authoritative.
  /** @type {string[]} */
  const errors = [];
  validateNode(output, schema, 'data', errors);
  if (errors.length > 0) {
    throw new Error('Schema.org output validation failed: ' + errors.join(', '));
  }
}

/** Compatibility hook: standard formats are supported natively by the interpreter. */
function addCustomFormats() {}

module.exports = { mapOutputToSchemaOrg, validateSchemaOrgOutput, addCustomFormats };
