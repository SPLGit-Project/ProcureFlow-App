import test from 'node:test';
import assert from 'node:assert/strict';
import { dateForLastOrdered, formatLastOrdered, matchesLastOrdered, compareLastOrdered } from '../utils/catalogueLastOrdered.ts';

test('missing history stays null and is filterable without inventing dates', () => {
  assert.equal(dateForLastOrdered(undefined), null);
  assert.equal(dateForLastOrdered('2026-02-30'), null);
  assert.equal(formatLastOrdered(undefined), 'No request history');
  assert.equal(matchesLastOrdered(undefined, 'none', '', ''), true);
  assert.equal(matchesLastOrdered(undefined, 'all', '2026-01-01', ''), false);
});

test('receipt dates compare as calendar dates and export to a typed Date', () => {
  assert.equal(formatLastOrdered('2026-02-06'), '06 Feb 2026');
  assert.equal(dateForLastOrdered('2026-02-06').toISOString(), '2026-02-06T00:00:00.000Z');
  assert.equal(matchesLastOrdered('2026-02-06', 'history', '2026-02-06', '2026-02-06'), true);
  assert.ok(compareLastOrdered('2026-02-06', '2026-01-01', 'desc') < 0);
  assert.ok(compareLastOrdered(undefined, '2026-01-01', 'desc') > 0);
});
