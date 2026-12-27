import { describe, expect, test } from 'bun:test';
import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { constraintOf, insertUnlessEmailTaken, LIVE_EMAIL_INDEX } from './new-account';

// The savepoint insert of a new account (P-0459): a duplicate live e-mail is "taken", anything
// else is raised. The real race is in the sign-up and OAuth PostgreSQL tests.

const txFailing = (error: unknown) =>
  ({ transaction: () => Promise.reject(error) }) as unknown as Tx;

describe('insertUnlessEmailTaken', () => {
  test('the constraint is read from the driver error or drizzle’s wrapper', () => {
    expect(constraintOf({ constraint_name: LIVE_EMAIL_INDEX })).toBe(LIVE_EMAIL_INDEX);
    expect(constraintOf({ cause: { constraint_name: 'users_pkey' } })).toBe('users_pkey');
    expect(constraintOf(null)).toBeUndefined();
  });

  test('rows when inserted; none when the live e-mail is taken; any other error raised', async () => {
    const ok = {
      transaction: (run: (sp: unknown) => unknown) =>
        run({ execute: () => Promise.resolve([{ id: 'x' }]) }),
    } as unknown as Tx;
    expect(await insertUnlessEmailTaken(ok, sql`SELECT 1`)).toEqual([{ id: 'x' }]);
    expect(
      await insertUnlessEmailTaken(
        txFailing({ cause: { constraint_name: LIVE_EMAIL_INDEX } }),
        sql`SELECT 1`,
      ),
    ).toEqual([]);
    const other = { cause: { constraint_name: 'users_pkey' } };
    await expect(insertUnlessEmailTaken(txFailing(other), sql`SELECT 1`)).rejects.toBe(other);
  });
});
