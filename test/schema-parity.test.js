'use strict';

const assert = require('node:assert/strict');
const Ajv = require('ajv').default;
const addFormats = require('ajv-formats').default;
const proxyquire = require('proxyquire').noCallThru();
const schema = require('../schema/variant_annotation.schema.json');
const {
  mapOutputToSchemaOrg,
  validateSchemaOrgOutput,
  addCustomFormats,
} = require('../src/schemaMapper');

function createAjvValidator() {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(schema);
}

function makeValidPayload(overrides = {}) {
  return {
    meta: {
      input: '1-100-A-C',
      inputFormat: 'VCF',
      stepsPerformed: ['VEP annotation'],
      startTime: '2026-01-01T00:00:00Z',
      endTime: '2026-01-01T00:00:01.250Z',
      durationMs: 1250,
      recoderCalled: false,
      ...(overrides.meta || {}),
    },
    variantData: null,
    annotationData: [
      {
        deducedInheritancePattern: {
          prioritizedPattern: 'de_novo',
          possiblePatterns: ['de_novo'],
          segregationStatus: { de_novo: 'consistent' },
          compHetDetails: {},
          compHetByGene: {},
        },
      },
    ],
    ...overrides,
    ...(overrides.meta
      ? {
          meta: {
            input: '1-100-A-C',
            inputFormat: 'VCF',
            stepsPerformed: ['VEP annotation'],
            startTime: '2026-01-01T00:00:00Z',
            endTime: '2026-01-01T00:00:01.250Z',
            durationMs: 1250,
            recoderCalled: false,
            ...overrides.meta,
          },
        }
      : {}),
  };
}

function validateWithMapper(payload) {
  try {
    validateSchemaOrgOutput(payload);
    return { valid: true, error: null };
  } catch (error) {
    return { valid: false, error };
  }
}

describe('Schema.org zero-dep interpreter parity with Ajv + ajv-formats', () => {
  const ajvValidate = createAjvValidator();

  it('preserves CJS API exports and ignores schemaPath argument', () => {
    assert.equal(typeof mapOutputToSchemaOrg, 'function');
    assert.equal(typeof validateSchemaOrgOutput, 'function');
    assert.equal(typeof addCustomFormats, 'function');
    assert.doesNotThrow(() => addCustomFormats());
    const mapped = mapOutputToSchemaOrg(makeValidPayload());
    assert.equal(mapped['@context'], 'https://schema.org');
    assert.equal(mapped['@type'], 'Dataset');
    assert.equal(mapped.schemaVersion, '1');
    assert.doesNotThrow(() => validateSchemaOrgOutput(mapped, '/nonexistent/ignored.json'));
  });

  const cases = [
    ['valid minimal payload', makeValidPayload()],
    [
      'valid array input and variantData array',
      makeValidPayload({ meta: { input: ['1-100-A-C'] }, variantData: [{ id: 1 }] }),
    ],
    ['valid pedigreeData object', makeValidPayload({ pedigreeData: { proband: { sex: 1 } } })],
    ['root null', null],
    ['root array', []],
    ['root primitive', 'not-an-object'],
    ['missing meta', { annotationData: [] }],
    ['missing annotationData', { meta: makeValidPayload().meta }],
    ['meta is null', { meta: null, annotationData: [] }],
    ['meta is array', { meta: [], annotationData: [] }],
    [
      'undefined required property treated as missing',
      makeValidPayload({ meta: { startTime: undefined } }),
    ],
    ['meta.input invalid number (oneOf 0 matches)', makeValidPayload({ meta: { input: 123 } })],
    ['meta.input invalid array item', makeValidPayload({ meta: { input: ['ok', 42] } })],
    ['variantData invalid object (oneOf 0 matches)', makeValidPayload({ variantData: {} })],
    ['variantData invalid string', makeValidPayload({ variantData: 'bad' })],
    [
      'durationMs NaN (Ajv strict:false number parity)',
      makeValidPayload({ meta: { durationMs: NaN } }),
    ],
    [
      'durationMs Infinity (Ajv strict:false number parity)',
      makeValidPayload({ meta: { durationMs: Infinity } }),
    ],
    ['durationMs string rejected', makeValidPayload({ meta: { durationMs: '100' } })],
    ['recoderCalled non-boolean rejected', makeValidPayload({ meta: { recoderCalled: 'false' } })],
    ['annotationData item null rejected', makeValidPayload({ annotationData: [null] })],
    ['annotationData item array rejected', makeValidPayload({ annotationData: [[]] })],
    [
      'deducedInheritancePattern array rejected',
      makeValidPayload({ annotationData: [{ deducedInheritancePattern: [] }] }),
    ],
    [
      'segregationStatus non-string additionalProperty rejected',
      makeValidPayload({
        annotationData: [{ deducedInheritancePattern: { segregationStatus: { de_novo: 1 } } }],
      }),
    ],
    [
      'optional property with undefined value treated as missing',
      makeValidPayload({ pedigreeData: undefined }),
    ],
    ['pedigreeData null rejected', makeValidPayload({ pedigreeData: null })],
    ['pedigreeData array rejected', makeValidPayload({ pedigreeData: [] })],
  ];

  for (const [label, payload] of cases) {
    it(`matches Ajv oracle: ${label}`, () => {
      const expected = Boolean(ajvValidate(payload));
      const actual = validateWithMapper(payload);
      assert.equal(
        actual.valid,
        expected,
        `Mismatch for ${label}: ${actual.error?.message || 'passed'}`
      );
      if (!expected) {
        assert.match(actual.error.message, /^Schema\.org output validation failed: /);
      }
    });
  }

  const dateTimeCases = [
    '2026-01-01T00:00:00Z',
    '2026-01-01t00:00:00z',
    '2026-01-01 00:00:00Z',
    '2026-01-01T23:59:59.999+02:00',
    '2026-01-01T23:59:59-05:30',
    '2024-02-29T12:00:00Z',
    '2000-02-29T12:00:00Z',
    '2026-06-30T23:59:60Z',
    '2026-06-30T23:59:60.5Z',
    '2026-07-01T01:59:60+02:00',
    '2026-06-30T23:59:60+02:00',
    '2026-06-30T00:00:60Z',
    '2026-02-29T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2026-02-30T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-01-01T00:00:00',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:60:00Z',
    '2026-01-01T00:00:61Z',
    '2026-01-01T00:00:00+24:00',
    '2026-01-01T00:00:00+00:60',
    '2026/01/01',
    '1',
    '',
    'not-a-date',
  ];

  for (const dt of dateTimeCases) {
    it(`matches Ajv RFC 3339 date-time oracle for ${JSON.stringify(dt)}`, () => {
      const payload = makeValidPayload({ meta: { startTime: dt } });
      const expected = Boolean(ajvValidate(payload));
      const actual = validateWithMapper(payload);
      assert.equal(
        actual.valid,
        expected,
        `date-time mismatch for ${dt}: ${actual.error?.message || 'passed'}`
      );
    });
  }

  it('throws explicitly on unhandled JSON Schema keywords instead of silently ignoring them', () => {
    const customMapper = proxyquire('../src/schemaMapper', {
      '../schema/variant_annotation.schema.json': {
        type: 'object',
        minProperties: 1,
      },
    });
    assert.throws(
      () => customMapper.validateSchemaOrgOutput({ a: 1 }),
      /unsupported.*keyword|unhandled.*keyword|minProperties/i
    );
  });

  it('does not depend on ajv at runtime', () => {
    const pkg = require('../package.json');
    assert.equal(pkg.dependencies.ajv, undefined);
    assert.equal(pkg.dependencies['ajv-formats'], undefined);
    assert.ok(pkg.devDependencies.ajv);
    assert.ok(pkg.devDependencies['ajv-formats']);
  });
});
