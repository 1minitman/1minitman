import assert from 'node:assert/strict';
import { test } from 'node:test';
import { problemsOf } from './check-security-txt.mjs';

const NOW = Date.parse('2027-01-01T00:00:00Z');
const file = (expires) =>
  `Contact: mailto:security@example.test\nExpires: ${expires}\nPreferred-Languages: en\n`;

test('a file with a contact and a distant expiry is good', () => {
  assert.deepEqual(problemsOf(file('2027-06-01T00:00:00Z'), NOW), []);
});

test('31 days is enough, 29 days is not', () => {
  assert.deepEqual(problemsOf(file('2027-02-01T00:00:00Z'), NOW), []);
  assert.match(problemsOf(file('2027-01-30T00:00:00Z'), NOW)[0], /expires in 29 days/);
});

test('an expired file, a missing date and a missing contact are each reported', () => {
  assert.deepEqual(problemsOf(file('2026-12-31T00:00:00Z'), NOW), ['it has expired']);
  assert.deepEqual(problemsOf('Contact: mailto:security@example.test\n', NOW), [
    'it has no valid Expires line',
  ]);
  assert.deepEqual(problemsOf('Expires: 2027-06-01T00:00:00Z\n', NOW), ['it has no Contact line']);
});

test('an HTML page is not a security.txt', () => {
  assert.equal(problemsOf('<!doctype html><title>Sign in</title>', NOW).length, 2);
});
