/**
 * @fileoverview PED file parser for family structure and affected status.
 * This module reads and parses standard 6-column PED (pedigree) files.
 * @module pedReader
 */

'use strict';

const fs = require('fs').promises;
const debug = require('debug')('variant-linker:ped-reader');
const { readTextMaybeGzip } = require('./utils/gunzipStream');

/**
 * Reads and parses a standard 6-column PED file.
 *
 * @param {string} filePath - Path to the PED file
 * @returns {Promise<import('./dataTypes').Pedigree>} A Map with SampleID as key and parsed PED data as value
 * @throws {Error} If the file doesn't exist, is not readable, or has parsing errors
 *
 * @example
 * // PED file format (tab or space delimited):
 * // FamilyID  SampleID  FatherID  MotherID  Sex  AffectedStatus
 *
 * // Returns a Map with structure:
 * // Map<SampleID, {
 * //   familyId: string,
 * //   fatherId: string, // '0' for founder
 * //   motherId: string, // '0' for founder
 * //   sex: number,      // 1=male, 2=female, 0=unknown
 * //   affectedStatus: number // 0=unknown, 1=unaffected, 2=affected
 * // }>
 */
async function readPedigree(filePath) {
  try {
    // Read directly so path checks cannot race with acquisition.
    const fileContent = await readTextMaybeGzip(filePath, { readFile: fs.readFile });

    return parsePedigreeText(fileContent);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (('code' in error ? error.code : undefined) === 'ENOENT') {
      throw new Error(`PED file not found: ${filePath}`, { cause: error });
    } else if (('code' in error ? error.code : undefined) === 'EACCES') {
      throw new Error(`Cannot read PED file (permission denied): ${filePath}`, { cause: error });
    } else {
      throw new Error(`Error reading PED file: ${error.message}`, { cause: error });
    }
  }
}

/** Parse PED text into a sample-keyed pedigree, shared by Node and browser callers.
 * @param {string} text @returns {import('./dataTypes').Pedigree}
 * @throws {Error} If two families use the same sample ID
 */
function parsePedigreeText(text) {
  // Split into lines and filter out empty lines and comments
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  // Initialize Map to store parsed data
  const pedigreeData = new Map();

  // Parse each line
  for (let i = 0; i < lines.length; i++) {
    // Allow both tab and space delimiters by splitting on whitespace
    const columns = lines[i].split(/\s+/);

    // Standard PED has 6 required columns
    if (columns.length < 6) {
      debug(`Line ${i + 1}: Skipping invalid line with fewer than 6 columns: "${lines[i]}"`);
      continue;
    }

    const [familyId, sampleId, fatherId, motherId, sexCode, affectedStatusCode] = columns;

    // Parse sex (0=unknown, 1=male, 2=female) and affected status (0=unknown, 1=unaffected, 2=affected) strictly
    const validSex = /^[012]$/.test(sexCode);
    const sex = validSex ? Number(sexCode) : 0;
    if (!validSex) {
      debug(`Line ${i + 1}: Invalid sex code "${sexCode}" for "${sampleId}". Using 0.`);
    }

    const validStatus = /^[012]$/.test(affectedStatusCode);
    const affectedStatus = validStatus ? Number(affectedStatusCode) : 0;
    if (!validStatus) {
      debug(`Line ${i + 1}: Bad status "${affectedStatusCode}" (${sampleId}). Set to 0.`);
    }

    // VCF samples carry no family ID, so sample IDs must be unique across the PED file.
    const previous = pedigreeData.get(sampleId);
    if (previous) {
      if (previous.familyId !== familyId) {
        throw new Error(
          `Sample ID "${sampleId}" is used in families "${previous.familyId}" and "${familyId}". ` +
            'Sample IDs must be unique in the PED file.'
        );
      }
      throw new Error(
        `Duplicate sample ID "${sampleId}" in family "${familyId}". ` +
          'Sample IDs must be unique in the PED file.'
      );
    }

    // Store parsed data
    pedigreeData.set(sampleId, {
      familyId,
      fatherId,
      motherId,
      sex,
      affectedStatus,
    });
  }

  debug(`Successfully parsed ${pedigreeData.size} samples from PED file`);
  return pedigreeData;
}

module.exports = {
  parsePedigreeText,
  readPedigree,
};
