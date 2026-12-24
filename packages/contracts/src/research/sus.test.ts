import { describe, expect, test } from 'bun:test';
import { SUS_TEST_VECTOR, susScore } from './sus';

// Rule 23 (P-0975): the shared SUS vector, checked against the preview's formula here and against
// the database's generated column in `packages/db/src/research-sus.test.ts`.
describe('the SUS score', () => {
  test('rule 23: the shared vector, scored by the preview formula', () => {
    for (const { answers, score } of SUS_TEST_VECTOR) {
      expect({ answers, score: susScore(answers) }).toEqual({ answers, score });
    }
  });

  test('ten answers of 1–5 only', () => {
    expect(() => susScore([3, 3, 3])).toThrow(RangeError);
    expect(() => susScore([3, 3, 3, 3, 3, 3, 3, 3, 3, 6])).toThrow(RangeError);
    expect(() => susScore([3, 3, 3, 3, 3, 3, 3, 3, 3, 0])).toThrow(RangeError);
    expect(() => susScore([3, 3, 3, 3, 3, 3, 3, 3, 3, 2.5])).toThrow(RangeError);
  });
});
