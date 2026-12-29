// src/scoring.js
'use strict';

/**
 * @fileoverview Provides scoring functionality including reading and parsing scoring configuration
 * and applying scoring formulas to VEP annotation data.
 * Supports flexible variable assignments with conditional transformations using
 * schema.org–style configuration objects.
 * @module scoring
 */

// Use fs only if in a Node environment with an actual readFileSync implementation
// (webpack's fs:false stub resolves to an empty object in Web Workers).
/** @type {typeof import('fs') | null} */
let fs = null;
try {
  const nodeFs = require('fs');
  if (typeof nodeFs?.readFileSync === 'function') fs = nodeFs;
} catch {
  fs = null;
}
const debug = require('debug')('variant-linker:main');
const debugDetailed = require('debug')('variant-linker:detailed');
const debugAll = require('debug')('variant-linker:all');
const { getValueByParts } = require('./utils/pathUtils');
const {
  evaluateExpression,
  compileExpression,
  evaluateCompiled,
} = require('./scoring/expressionEvaluator');
const { checkName } = require('./scoring/expressionParser');
const { limits } = require('./scoring/limits');

/**
 * @typedef {{
 *   path: string,
 *   parts: string[],
 *   target: string,
 *   aggregator: string | null,
 *   condition: string | null,
 *   conditionProgram?: import('acorn').Program | Error | null,
 *   defaultValue: unknown,
 *   rawMapping: string | import('./analysisTypes').Mapping
 * }} CompiledMapping
 */

const VALUE_NAMES = ['value'];

/**
 * Parses scoring configuration from the provided JSON objects.
 *
 * @param {{variables: import('./analysisTypes').ScoringConfig['variables']}} variableAssignmentJson - Parsed JSON containing a "variables" object.
 * @param {{formulas?: Record<string,string>[] | Partial<import('./analysisTypes').ScoringConfig['formulas']>, annotationLevel?:Record<string,string>[],transcriptLevel?:Record<string,string>[]}} formulaJson - Parsed JSON containing scoring formulas.
 * @returns {import('./analysisTypes').ScoringConfig} A structured configuration object with variables and formulas for scoring
 */
function parseScoringConfig(variableAssignmentJson, formulaJson) {
  const variables = variableAssignmentJson.variables;
  /** @type {import('./analysisTypes').ScoringConfig['formulas']} */
  let formulas = { annotationLevel: [], transcriptLevel: [] };

  if (formulaJson.formulas) {
    if (Array.isArray(formulaJson.formulas)) {
      formulas = {
        annotationLevel: formulaJson.formulas,
        transcriptLevel: [],
      };
    } else if (typeof formulaJson.formulas === 'object') {
      formulas = {
        annotationLevel: formulaJson.formulas.annotationLevel || [],
        transcriptLevel: formulaJson.formulas.transcriptLevel || [],
      };
    }
  } else {
    formulas = {
      annotationLevel: formulaJson.annotationLevel || [],
      transcriptLevel: formulaJson.transcriptLevel || [],
    };
  }

  return {
    variables,
    formulas,
  };
}

/**
 * Reads and parses the scoring configuration files from the specified directory.
 *
 * @param {string} configPath - The path to the scoring configuration directory.
 * @returns {import('./analysisTypes').ScoringConfig} A structured configuration object containing the parsed scoring variables and formulas
 * @throws {Error} If there is an error reading or parsing the configuration files.
 */
function readScoringConfigFromFiles(configPath) {
  if (!fs) {
    throw new Error(
      "readScoringConfigFromFiles requires Node's fs module which is not available in the browser."
    );
  }
  try {
    const variableAssignmentPath = `${configPath}/variable_assignment_config.json`;
    const formulaPath = `${configPath}/formula_config.json`;

    debug(`Reading scoring configuration files from: ${configPath}`);

    const variableAssignmentRaw = fs.readFileSync(variableAssignmentPath, 'utf-8');
    const formulaRaw = fs.readFileSync(formulaPath, 'utf-8');

    const variableAssignmentJson = JSON.parse(variableAssignmentRaw);
    const formulaJson = JSON.parse(formulaRaw);

    if (debugDetailed.enabled)
      debugDetailed(`Variable Assignment JSON: ${JSON.stringify(variableAssignmentJson)}`);
    if (debugDetailed.enabled) debugDetailed(`Formula JSON: ${JSON.stringify(formulaJson)}`);

    return parseScoringConfig(variableAssignmentJson, formulaJson);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    debugAll(`Error reading scoring configuration files: ${error.message}`);
    throw error;
  }
}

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
 * @param {import('./analysisTypes').VariableMappings} variablesConfig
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
            finalValue = Math.max(...rawValue.map(Number));
            break;
          case 'min':
            finalValue = Math.min(...rawValue.map(Number));
            break;
          case 'avg':
          case 'average':
            finalValue = rawValue.map(Number).reduce((a, b) => a + b, 0) / rawValue.length;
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
 * @param {import('./analysisTypes').VariableMappings} variablesConfig - The configuration mapping.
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
 * @param {import('./dataTypes').Annotation} annotation - The VEP annotation data.
 * @returns {import('./dataTypes').Transcript|null} The prioritized transcript consequence or null if none found.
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

/** @param {import('./analysisTypes').ScoringConfig['variables']} config
 * @returns {config is import('./analysisTypes').ScopedVariables}
 */
function isScopedVariables(config) {
  return 'aggregates' in config || 'transcriptFields' in config;
}

/**
 * Extracts variables for annotation-level scoring using scoped variable extraction.
 *
 * @param {import('./dataTypes').Annotation} annotation - The VEP annotation data.
 * @param {import('./analysisTypes').ScoringConfig['variables']} variablesConfig - The variables configuration.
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
 * @param {import('./dataTypes').Transcript} transcript - The transcript consequence data.
 * @param {import('./dataTypes').Annotation} annotation - The full VEP annotation data for context.
 * @param {import('./analysisTypes').ScoringConfig['variables']} variablesConfig - The variables configuration.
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

/**
 * Flatten formula list into validated `[scoreName, formulaStr]` pairs with a lazy compiled program.
 * @param {Record<string,string>[]} formulaList
 * @returns {{scoreName: string, formulaStr: string, program: import('acorn').Program | null, namesKey: string | null}[]}
 */
function compileFormulaEntries(formulaList) {
  /** @type {{scoreName: string, formulaStr: string, program: import('acorn').Program | null, namesKey: string | null}[]} */
  const entries = [];
  for (let i = 0; i < formulaList.length; i++) {
    for (const [scoreName, formulaStr] of Object.entries(formulaList[i])) {
      entries.push({ scoreName, formulaStr, program: null, namesKey: null });
    }
  }
  return entries;
}

/**
 * Evaluates a pre-flattened formula entry, compiling once for a stable variable name list.
 * @param {{scoreName: string, formulaStr: string, program: import('acorn').Program | null, namesKey: string | null}} entry
 * @param {Record<string,unknown>} variables
 * @param {string[]} names
 * @param {string} namesKey
 * @returns {unknown}
 */
function evaluateFormulaEntry(entry, variables, names, namesKey) {
  debugDetailed(`Evaluating formula: ${entry.formulaStr}`);
  if (debugDetailed.enabled) debugDetailed(`Variables for formula: ${JSON.stringify(variables)}`);
  if (!entry.program || entry.namesKey !== namesKey) {
    entry.program = compileExpression(entry.formulaStr, names);
    entry.namesKey = namesKey;
  }
  const result = evaluateCompiled(entry.program, variables, names);
  debugDetailed(`Result of formula has type: ${typeof result}`);
  return result;
}

/**
 * Applies scoring algorithms to the provided VEP annotation data.
 *
 * @param {import('./dataTypes').Annotation[]} annotationData - The VEP annotation data.
 * @param {import('./analysisTypes').ScoringConfig} scoringConfig
 *        The scoring configuration containing variables and formulas.
 * @returns {import('./dataTypes').Annotation[]} The original annotation data enhanced with calculated score fields
 */
function applyScoring(annotationData, scoringConfig) {
  if (debug.enabled) debug(`Applying scoring: ${JSON.stringify(scoringConfig)}`);
  const variablesConfig = scoringConfig.variables;
  const formulasConfig = scoringConfig.formulas;
  const annotationFormulas = compileFormulaEntries(formulasConfig.annotationLevel || []);
  const transcriptFormulas = compileFormulaEntries(formulasConfig.transcriptLevel || []);

  if (annotationFormulas.length === 0 && transcriptFormulas.length === 0) {
    return annotationData;
  }

  const scoped = isScopedVariables(variablesConfig);
  /** @type {CompiledMapping[]|null} */
  let compiledAggregates = null;
  /** @type {CompiledMapping[]|null} */
  let compiledTranscriptFields = null;
  /** @type {CompiledMapping[]|null} */
  let compiledLegacy = null;
  let mappingsInitialized = false;

  const ensureMappings = () => {
    if (mappingsInitialized) return;
    mappingsInitialized = true;
    if (scoped) {
      if (variablesConfig.aggregates) {
        compiledAggregates = compileVariableMappings(variablesConfig.aggregates);
      }
      if (variablesConfig.transcriptFields) {
        compiledTranscriptFields = compileVariableMappings(variablesConfig.transcriptFields);
      }
    } else {
      compiledLegacy = compileVariableMappings(variablesConfig);
    }
  };

  for (let a = 0; a < annotationData.length; a++) {
    const annotation = annotationData[a];
    // Mapping defaults would turn a failed annotation into a plausible low score.
    if (annotation.error) continue;

    ensureMappings();

    const hasTranscriptWork =
      transcriptFormulas.length > 0 &&
      Array.isArray(annotation.transcript_consequences) &&
      annotation.transcript_consequences.length > 0;

    // Compute scoped aggregates ONCE per annotation and share across annotation + transcript scoring.
    /** @type {Record<string,unknown>|null} */
    const aggregateVars =
      scoped && compiledAggregates && (annotationFormulas.length > 0 || hasTranscriptWork)
        ? extractCompiledVariables(annotation, compiledAggregates)
        : null;

    if (annotationFormulas.length > 0) {
      /** @type {Record<string,unknown>} */
      const annotationVariables = aggregateVars ? { ...aggregateVars } : {};
      if (scoped) {
        if (compiledTranscriptFields) {
          const prioritized = _findPrioritizedTranscript(annotation);
          extractCompiledVariables(
            prioritized || {},
            compiledTranscriptFields,
            undefined,
            annotationVariables
          );
        }
      } else if (compiledLegacy) {
        extractCompiledVariables(annotation, compiledLegacy, undefined, annotationVariables);
      }

      if (debugDetailed.enabled)
        debugDetailed(`Annotation variables: ${JSON.stringify(annotationVariables)}`);

      const annNames = Object.keys(annotationVariables);
      const annNamesKey = annNames.join('\0');
      for (let f = 0; f < annotationFormulas.length; f++) {
        const entry = annotationFormulas[f];
        checkName(entry.scoreName);
        const scoreValue = evaluateFormulaEntry(entry, annotationVariables, annNames, annNamesKey);
        annotation[entry.scoreName] = scoreValue;
        debugDetailed(`Calculated ${entry.scoreName} for annotation (${typeof scoreValue})`);
      }
    }

    if (hasTranscriptWork) {
      const originalTranscripts = /** @type {import('./dataTypes').Transcript[]} */ (
        annotation.transcript_consequences
      );
      // Transcript objects are shared with the API cache; score copies.
      const clonedTranscripts = new Array(originalTranscripts.length);
      for (let t = 0; t < originalTranscripts.length; t++) {
        const transcript = { ...originalTranscripts[t] };
        clonedTranscripts[t] = transcript;

        /** @type {Record<string,unknown>} */
        const transcriptVariables = aggregateVars ? { ...aggregateVars } : {};
        if (scoped) {
          if (compiledTranscriptFields) {
            extractCompiledVariables(
              transcript,
              compiledTranscriptFields,
              undefined,
              transcriptVariables
            );
          }
        } else if (compiledLegacy) {
          extractCompiledVariables(transcript, compiledLegacy, annotation, transcriptVariables);
        }

        if (debugDetailed.enabled)
          debugDetailed(`Transcript variables: ${JSON.stringify(transcriptVariables)}`);

        const txNames = Object.keys(transcriptVariables);
        const txNamesKey = txNames.join('\0');
        for (let f = 0; f < transcriptFormulas.length; f++) {
          const entry = transcriptFormulas[f];
          checkName(entry.scoreName);
          const scoreValue = evaluateFormulaEntry(entry, transcriptVariables, txNames, txNamesKey);
          transcript[entry.scoreName] = scoreValue;
          debugDetailed(`Calculated ${entry.scoreName} for transcript (${typeof scoreValue})`);
        }
      }
      annotation.transcript_consequences = clonedTranscripts;
    }
  }

  return annotationData;
}

module.exports = {
  readScoringConfigFromFiles,
  parseScoringConfig,
  applyScoring,
  _findPrioritizedTranscript,
  _extractAnnotationVariables,
  _extractTranscriptVariables,
};
