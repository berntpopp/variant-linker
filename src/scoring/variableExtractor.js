// src/scoring/variableExtractor.js
'use strict';

/**
 * @fileoverview Variable mapping compilation and extraction helpers for the scoring engine.
 * @module scoring/variableExtractor
 */

const debugDetailed = require('debug')('variant-linker:detailed');
const debugAll = require('debug')('variant-linker:all');
const { getValueByParts } = require('../utils/pathUtils');
const {
  evaluateExpression,
  compileExpression,
  evaluateCompiled,
} = require('./expressionEvaluator');
const { checkName } = require('./expressionParser');
const { limits } = require('./limits');

/**
 * @typedef {{
 *   path: string,
 *   parts: string[],
 *   target: string,
 *   aggregator: string | null,
 *   condition: string | null,
 *   conditionProgram?: import('acorn').Program | Error | null,
 *   defaultValue: unknown,
 *   rawMapping: string | import('../analysisTypes').Mapping
 * }} CompiledMapping
 */

const VALUE_NAMES = ['value'];

/**
 * Parses a legacy mapping string (e.g. "max:cadd_phred_variant|default:25")
 * into an object with explicit properties.
 *
 * @param {string} mappingStr - The mapping string.
 * @returns {{
 *   target: string,
 *   aggregator: (string|null),
 *   defaultValue: number|string
 * }}
 */
function parseMappingString(mappingStr) {
  let aggregator = null;
  let variableName = mappingStr;
  /** @type {number|string} */
  let defaultValue = 0;
  if (mappingStr.includes('|')) {
    const parts = mappingStr.split('|');
    const leftPart = parts[0].trim();
    const rightPart = parts[1].trim();
    if (rightPart.toLowerCase().startsWith('default:')) {
      const configuredDefault = rightPart.slice(rightPart.indexOf(':') + 1).trim();
      defaultValue = Number(configuredDefault);
      if (isNaN(defaultValue)) defaultValue = configuredDefault;
    }
    variableName = leftPart;
  }
  if (variableName.includes(':')) {
    const parts = variableName.split(':');
    aggregator = parts[0].toLowerCase();
    variableName = parts[1];
  }
  return {
    target: variableName,
    aggregator,
    defaultValue,
  };
}

/** @type {Set<string>} */
const conditionWarnings = new Set();

/** @param {string} condition @param {Error} error */
function warnConditionOnce(condition, error) {
  const diagnostic = JSON.stringify([condition, error.message]);
  if (!conditionWarnings.has(diagnostic)) {
    if (conditionWarnings.size >= limits.conditionWarningCacheSize) conditionWarnings.clear();
    conditionWarnings.add(diagnostic);
    console.warn(`Error evaluating condition "${condition}": ${error.message}`);
  }
}

/**
 * Evaluates an optional condition on the input value using a pre-compiled program when available.
 *
 * @param {unknown} inputValue
 * @param {CompiledMapping} config
 * @returns {unknown}
 */
function evaluateCompiledCondition(inputValue, config) {
  const condition = config.condition;
  if (!condition) return inputValue;
  try {
    if (config.conditionProgram === undefined) {
      try {
        config.conditionProgram = compileExpression(condition, VALUE_NAMES);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        config.conditionProgram = error;
      }
    }
    if (config.conditionProgram instanceof Error) throw config.conditionProgram;
    return config.conditionProgram
      ? evaluateCompiled(config.conditionProgram, { value: inputValue }, VALUE_NAMES)
      : evaluateExpression(condition, { value: inputValue });
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    warnConditionOnce(condition, e);
    return config.defaultValue;
  }
}

/**
 * Pre-parses a VariableMappings object into an array of CompiledMapping entries once per batch.
 * @param {import('../analysisTypes').VariableMappings} variablesConfig
 * @returns {CompiledMapping[]}
 */
function compileVariableMappings(variablesConfig) {
  /** @type {CompiledMapping[]} */
  const compiled = [];
  for (const [path, mapping] of Object.entries(variablesConfig)) {
    /** @type {CompiledMapping} */
    let entry;
    if (typeof mapping === 'string') {
      const parsed = parseMappingString(mapping);
      entry = {
        path,
        parts: path ? path.split('.') : [],
        target: parsed.target,
        aggregator: parsed.aggregator,
        condition: null,
        defaultValue: parsed.defaultValue,
        rawMapping: mapping,
      };
    } else if (mapping && typeof mapping === 'object') {
      entry = {
        path,
        parts: path ? path.split('.') : [],
        target: mapping.target || '',
        aggregator: mapping.aggregator?.toLowerCase() || null,
        condition: mapping.condition || null,
        defaultValue: mapping.default !== undefined ? mapping.default : 0,
        rawMapping: mapping,
      };
    } else {
      continue;
    }
    checkName(entry.target);
    compiled.push(entry);
  }
  return compiled;
}

/**
 * Stack-safe loop-based maximum matching Math.max(...values.map(Number)) semantics.
 * @param {unknown[]} values
 * @returns {number}
 */
function aggregateMax(values) {
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    max = Math.max(max, Number(values[i]));
  }
  return max;
}

/**
 * Stack-safe loop-based minimum matching Math.min(...values.map(Number)) semantics.
 * @param {unknown[]} values
 * @returns {number}
 */
function aggregateMin(values) {
  let min = Infinity;
  for (let i = 0; i < values.length; i++) {
    min = Math.min(min, Number(values[i]));
  }
  return min;
}

/**
 * Loop-based arithmetic mean without allocating an intermediate mapped array.
 * @param {unknown[]} values
 * @returns {number}
 */
function aggregateAvg(values) {
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += Number(values[i]);
  }
  return sum / values.length;
}

/**
 * Extracts variables from an object using pre-compiled variable mappings.
 *
 * @param {Record<string,unknown>} obj - The object to extract variables from.
 * @param {CompiledMapping[]} compiledMappings - Pre-compiled variable mappings.
 * @param {Record<string,unknown>} [context] - Optional additional context for extraction.
 * @param {Record<string,unknown>} [target] - Optional destination object to populate.
 * @returns {Record<string,unknown>}
 */
function extractCompiledVariables(obj, compiledMappings, context, target = {}) {
  for (let i = 0; i < compiledMappings.length; i++) {
    const config = compiledMappings[i];
    let rawValue = config.parts.length === 0 ? obj : getValueByParts(obj, config.parts, context, 0);

    // Wrap scalar values in array if using an aggregator to avoid substitution with default value
    if (config.aggregator && rawValue !== undefined && !Array.isArray(rawValue)) {
      rawValue = [rawValue];
      if (debugDetailed.enabled)
        debugDetailed(`Wrapped scalar value in array for aggregation: ${JSON.stringify(rawValue)}`);
    }

    if (debugDetailed.enabled)
      debugDetailed(
        `Raw value for mapping "${config.rawMapping}" (target: ${config.target})` +
          ` from path "${config.path}": ${JSON.stringify(rawValue)}`
      );

    // Normalize [] to undefined
    if (Array.isArray(rawValue) && rawValue.length === 0) {
      rawValue = undefined;
      debugDetailed(`Normalized raw value = [] to undefined`);
    }

    if (Array.isArray(rawValue) && rawValue.some((item) => Array.isArray(item))) {
      rawValue = rawValue.flat(Infinity);
      if (debugDetailed.enabled) debugDetailed(`Flattened raw value: ${JSON.stringify(rawValue)}`);
    }

    let finalValue;
    if (config.aggregator) {
      if (!Array.isArray(rawValue) || rawValue.length === 0) {
        finalValue =
          config.aggregator === 'unique'
            ? Array.isArray(config.defaultValue)
              ? config.defaultValue
              : [config.defaultValue]
            : config.defaultValue;
        debugDetailed(
          `Using default value for aggregator "${config.aggregator}"` +
            ` for target "${config.target}" (${typeof finalValue})`
        );
      } else {
        switch (config.aggregator) {
          case 'max':
            finalValue = aggregateMax(rawValue);
            break;
          case 'min':
            finalValue = aggregateMin(rawValue);
            break;
          case 'avg':
          case 'average':
            finalValue = aggregateAvg(rawValue);
            break;
          case 'unique':
            finalValue = Array.from(new Set(rawValue)).sort();
            break;
          default:
            debugAll(
              `Unknown aggregator "${config.aggregator}"` +
                ` for target "${config.target}". Using raw value.`
            );
            finalValue = rawValue;
        }
        if (debugDetailed.enabled)
          debugDetailed(
            `Applied aggregator "${config.aggregator}"` +
              ` on value: ${JSON.stringify(rawValue)} -> ${typeof finalValue}`
          );
      }
    } else {
      finalValue = rawValue !== undefined ? rawValue : config.defaultValue;
    }

    if (config.condition) {
      const conditionInput = config.aggregator ? finalValue : rawValue;
      finalValue = evaluateCompiledCondition(conditionInput, config);
      debugDetailed(
        `Condition "${config.condition}" applied for target "${config.target}" (${typeof finalValue})`
      );
    }
    target[config.target] = finalValue;
  }

  if (debugDetailed.enabled) debugDetailed(`Extracted variables: ${JSON.stringify(target)}`);
  return target;
}

/**
 * Extracts variables from an object (annotation or transcript) based on the
 * provided configuration.
 *
 * @param {Record<string,unknown>} obj - The object to extract variables from.
 * @param {import('../analysisTypes').VariableMappings} variablesConfig - The configuration mapping.
 * @param {Record<string,unknown>} [context] - Optional additional context for extraction.
 * @returns {Record<string,unknown>} An object mapping variable names to their computed values.
 */
function extractVariables(obj, variablesConfig, context) {
  return extractCompiledVariables(obj, compileVariableMappings(variablesConfig), context);
}

/**
 * Finds the prioritized transcript from annotation based on biological relevance.
 * Priority order: pick=1 > mane=1 > canonical=1 > first transcript
 *
 * @param {import('../dataTypes').Annotation} annotation - The VEP annotation data.
 * @returns {import('../dataTypes').Transcript|null} The prioritized transcript consequence or null if none found.
 */
function _findPrioritizedTranscript(annotation) {
  if (
    !Array.isArray(annotation.transcript_consequences) ||
    annotation.transcript_consequences.length === 0
  ) {
    return null;
  }

  const transcripts = annotation.transcript_consequences;

  // 1. Find first transcript with pick === 1
  let prioritized = transcripts.find((tc) => tc.pick === 1);
  if (prioritized) {
    debugDetailed(`Found prioritized transcript with pick=1: ${prioritized.transcript_id}`);
    return prioritized;
  }

  // 2. Find first transcript with mane === 1
  prioritized =
    transcripts.find((tc) => tc.mane_select || tc.mane === 1) ||
    transcripts.find((tc) => tc.mane_plus_clinical);
  if (prioritized) {
    debugDetailed(`Found prioritized transcript with mane=1: ${prioritized.transcript_id}`);
    return prioritized;
  }

  // 3. Find first transcript with canonical === 1
  prioritized = transcripts.find((tc) => tc.canonical === 1);
  if (prioritized) {
    debugDetailed(`Found prioritized transcript with canonical=1: ${prioritized.transcript_id}`);
    return prioritized;
  }

  // 4. Return first transcript as fallback
  debugDetailed(`Using first transcript as fallback: ${transcripts[0].transcript_id}`);
  return transcripts[0];
}

/** @param {import('../analysisTypes').ScoringConfig['variables']} config
 * @returns {config is import('../analysisTypes').ScopedVariables}
 */
function isScopedVariables(config) {
  return 'aggregates' in config || 'transcriptFields' in config;
}

/**
 * Extracts variables for annotation-level scoring using scoped variable extraction.
 *
 * @param {import('../dataTypes').Annotation} annotation - The VEP annotation data.
 * @param {import('../analysisTypes').ScoringConfig['variables']} variablesConfig - The variables configuration.
 * @returns {Record<string,unknown>} An object mapping variable names to their computed values.
 */
function _extractAnnotationVariables(annotation, variablesConfig) {
  /** @type {Record<string,unknown>} */
  const variables = {};
  const prioritizedTranscript = _findPrioritizedTranscript(annotation);

  if (isScopedVariables(variablesConfig)) {
    if (variablesConfig.aggregates) {
      Object.assign(variables, extractVariables(annotation, variablesConfig.aggregates));
    }
    if (variablesConfig.transcriptFields) {
      Object.assign(
        variables,
        extractVariables(prioritizedTranscript || {}, variablesConfig.transcriptFields)
      );
    }
  } else {
    Object.assign(variables, extractVariables(annotation, variablesConfig));
  }

  if (debugDetailed.enabled) debugDetailed(`Annotation variables: ${JSON.stringify(variables)}`);
  return variables;
}

/**
 * Extracts variables for transcript-level scoring using scoped variable extraction.
 *
 * @param {import('../dataTypes').Transcript} transcript - The transcript consequence data.
 * @param {import('../dataTypes').Annotation} annotation - The full VEP annotation data for context.
 * @param {import('../analysisTypes').ScoringConfig['variables']} variablesConfig - The variables configuration.
 * @returns {Record<string,unknown>} An object mapping variable names to their computed values.
 */
function _extractTranscriptVariables(transcript, annotation, variablesConfig) {
  /** @type {Record<string,unknown>} */
  const variables = {};

  if (isScopedVariables(variablesConfig)) {
    if (variablesConfig.aggregates) {
      Object.assign(variables, extractVariables(annotation, variablesConfig.aggregates));
    }
    if (variablesConfig.transcriptFields) {
      Object.assign(variables, extractVariables(transcript, variablesConfig.transcriptFields));
    }
  } else {
    Object.assign(variables, extractVariables(transcript, variablesConfig, annotation));
  }

  if (debugDetailed.enabled) debugDetailed(`Transcript variables: ${JSON.stringify(variables)}`);
  return variables;
}

module.exports = {
  parseMappingString,
  compileVariableMappings,
  extractCompiledVariables,
  extractVariables,
  isScopedVariables,
  _findPrioritizedTranscript,
  _extractAnnotationVariables,
  _extractTranscriptVariables,
};
