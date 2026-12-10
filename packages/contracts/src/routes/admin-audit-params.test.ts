import { describe, expect, test } from 'bun:test';
import { auditEntryRoute } from './admin';

/**
 * `GET /audit/{created_at}/{id}`: the id is a bigint written in digits. Anything else is a
 * validation failure, never a thrown error (a 500): MOD-01-API-followup-audit-id-param-422.
 */
const params = auditEntryRoute.request!.params!;
const parse = (id: string) => params.safeParse({ created_at: '2026-12-01T00:00:00Z', id });

describe('the audit row id', () => {
  test('digits up to the largest bigint pass', () => {
    for (const id of ['1', '42', '999999999999999999', '9223372036854775807']) {
      expect(parse(id).success).toBe(true);
    }
  });

  test('past the largest bigint, too long, or not digits fails without throwing', () => {
    for (const id of [
      '9223372036854775808',
      '9999999999999999999',
      '99999999999999999999',
      'abc',
      '12a',
      '-1',
      '1e5',
      ' 1',
      '',
    ]) {
      expect(() => parse(id)).not.toThrow();
      expect(parse(id).success).toBe(false);
    }
  });
});
