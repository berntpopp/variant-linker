// src/utils/pathUtils.js
'use strict';

/**
 * @fileoverview Utility functions for working with object paths
 * @module utils/pathUtils
 */

const debug = require('debug')('variant-linker:detailed');
const debugAll = require('debug')('variant-linker:all');

/**
 * Traverses an object using pre-split dot-notation path segments.
 * Supports wildcard (*) for array iteration and object traversal.
 *
 * @param {unknown} obj - The object to extract value from
 * @param {readonly string[]} parts - Pre-split path segments
 * @param {Record<string,unknown>} [context] - Optional context object to fall back to
 * @param {number} [startIndex] - Index into `parts` to begin traversal
 * @returns {unknown} The value at the path, or undefined if not found
 */
function getValueByParts(obj, parts, context, startIndex = 0) {
  let value = obj;

  for (let i = startIndex; i < parts.length; i++) {
    const part = parts[i];
    if (part === '*') {
      const nextIndex = i + 1;
      if (Array.isArray(value)) {
        if (debug.enabled) debug(`Wildcard found, iterating over array: ${JSON.stringify(value)}`);
        const results = [];
        for (let j = 0; j < value.length; j++) {
          const v =
            nextIndex < parts.length
              ? getValueByParts(value[j], parts, context, nextIndex)
              : value[j];
          if (v !== null && v !== undefined) results.push(v);
        }
        return results.length === 1 ? results[0] : results;
      } else if (value && typeof value === 'object') {
        if (debug.enabled)
          debug(`Wildcard encountered but value is not an array: ${JSON.stringify(value)}`);
        const results = [];
        for (const key in value) {
          if (Object.prototype.hasOwnProperty.call(value, key)) {
            const entry = /** @type {Record<string,unknown>} */ (value)[key];
            const nestedValue =
              nextIndex < parts.length ? getValueByParts(entry, parts, context, nextIndex) : entry;
            if (nestedValue !== undefined) {
              results.push(nestedValue);
            }
          }
        }
        return results.length === 1 ? results[0] : results;
      } else {
        if (debug.enabled)
          debug(`Wildcard found but value is not traversable: ${JSON.stringify(value)}`);
        return [];
      }
    } else if (value && Object.prototype.hasOwnProperty.call(value, part)) {
      value = /** @type {Record<string,unknown>} */ (value)[part];
      if (debug.enabled) debug(`Navigated to part: ${part}, value: ${JSON.stringify(value)}`);
    } else if (context && Object.prototype.hasOwnProperty.call(context, part)) {
      value = context[part];
      if (debug.enabled) debug(`Using context for part ${part}; value: ${JSON.stringify(value)}`);
    } else {
      debugAll(`Part not found: ${part}`);
      return undefined;
    }
  }

  if (debugAll.enabled) debugAll(`Final value: ${JSON.stringify(value)}`);
  return value;
}

/**
 * Gets a value from an object using dot notation path.
 * Supports wildcard (*) for array iteration and object traversal.
 *
 * @param {unknown} obj - The object to extract value from
 * @param {string} path - The dot notation path (e.g., "field.subfield" or "array.*.property")
 * @param {Record<string,unknown>} [context] - Optional context object to fall back to if path not found in obj
 * @returns {unknown} The value at the path, or undefined if not found
 */
function getValueByPath(obj, path, context) {
  if (!path) return obj;
  if (!path.includes('.')) {
    if (path === '*') return getValueByParts(obj, ['*'], context, 0);
    if (obj && Object.prototype.hasOwnProperty.call(obj, path)) {
      const value = /** @type {Record<string,unknown>} */ (obj)[path];
      if (debugAll.enabled) debugAll(`Final value: ${JSON.stringify(value)}`);
      return value;
    }
    if (context && Object.prototype.hasOwnProperty.call(context, path)) {
      const value = context[path];
      if (debugAll.enabled) debugAll(`Final value: ${JSON.stringify(value)}`);
      return value;
    }
    debugAll(`Part not found: ${path}`);
    return undefined;
  }
  return getValueByParts(obj, path.split('.'), context, 0);
}

module.exports = {
  getValueByPath,
  getValueByParts,
};
