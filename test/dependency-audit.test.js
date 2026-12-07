'use strict';
const assert = require('node:assert/strict');
const { blocking } = require('../scripts/audit.cjs');

const advisory = (severity) => ({ severity, url: `https://github.com/advisories/${severity}` });
const report = (nodes, severity = 'high') => ({
  vulnerabilities: { tar: { via: [advisory(severity), 'other'], nodes } },
});

describe('Dependency audit exceptions', () => {
  it('excuses advisories only inside the npm CLI bundle before expiry', () => {
    assert.deepEqual(
      blocking(report(['node_modules/npm/node_modules/tar']), 'moderate', '2026-12-07'),
      []
    );
  });

  it('fails the same advisory anywhere else, after expiry, and ignores sub-level severities', () => {
    const mixed = report(['node_modules/npm/node_modules/tar', 'node_modules/tar']);
    assert.equal(blocking(mixed, 'moderate', '2026-12-07').length, 1);
    assert.equal(
      blocking(report(['node_modules/npm/node_modules/tar']), 'moderate', '2099-01-01').length,
      1
    );
    assert.deepEqual(blocking(report(['node_modules/tar'], 'low'), 'moderate', '2026-12-07'), []);
  });
});
