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
const { compileExpression, evaluateCompiled } = require('./scoring/expressionEvaluator');
const { checkName } = require('./scoring/expressionParser');
const {
  compileVariableMappings,
  extractCompiledVariables,
  isScopedVariables,
  _findPrioritizedTranscript,
  _extractAnnotationVariables,
  _extractTranscriptVariables,
} = require('./scoring/variableExtractor');

/** @typedef {import('./scoring/variableExtractor').CompiledMapping} CompiledMapping */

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
 * Flatten formula list into validated `[scoreName, formulaStr]` pairs with a lazy compiled program.
 * @param {Record<string,string>[]} formulaList
 * @returns {{scoreName: string, formulaStr: string, program: import('acorn').Program | null, namesKey: string | null}[]}
 */
function compileFormulaEntries(formulaList) {
  /** @type {{scoreName: string, formulaStr: string, program: import('acorn').Program | null, namesKey: string | null}[]} */
  const entries = [];
  for (let i = 0; i < formulaList.length; i++) {
    for (const [scoreName, formulaStr] of Object.entries(formulaList[i])) {
      checkName(scoreName);
      entries.push({ scoreName, formulaStr, program: null, namesKey: null });
    }
  }
  return entries;
}

/**
 * Builds the deduplicated ordered variable name list and cache key once per applyScoring call.
 * @param {(CompiledMapping[]|null)[]} groups
 * @returns {{names: string[], namesKey: string}}
 */
function buildVariableNames(groups) {
  /** @type {string[]} */
  const names = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (let g = 0; g < groups.length; g++) {
    const mappings = groups[g];
    if (!mappings) continue;
    for (let i = 0; i < mappings.length; i++) {
      const target = mappings[i].target;
      if (!seen.has(target)) {
        seen.add(target);
        names.push(target);
      }
    }
  }
  return { names, namesKey: names.join('\0') };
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
  /** @type {string[]} */
  let varNames = [];
  let varNamesKey = '';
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
      const built = buildVariableNames([compiledAggregates, compiledTranscriptFields]);
      varNames = built.names;
      varNamesKey = built.namesKey;
    } else {
      compiledLegacy = compileVariableMappings(variablesConfig);
      const built = buildVariableNames([compiledLegacy]);
      varNames = built.names;
      varNamesKey = built.namesKey;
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

      for (let f = 0; f < annotationFormulas.length; f++) {
        const entry = annotationFormulas[f];
        const scoreValue = evaluateFormulaEntry(entry, annotationVariables, varNames, varNamesKey);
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

        for (let f = 0; f < transcriptFormulas.length; f++) {
          const entry = transcriptFormulas[f];
          const scoreValue = evaluateFormulaEntry(
            entry,
            transcriptVariables,
            varNames,
            varNamesKey
          );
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
