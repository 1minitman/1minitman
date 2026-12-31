import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { inetOrNull } from './inet';

// P-1332 (TRX-1106): IP values validated before storage, against PostgreSQL's own `inet` input.
// The control: the character filter the consent routes used before lets each malformed value
// through, and PostgreSQL refuses it at the cast (22P02); `inetOrNull` turns each into null.
// Every value it keeps, PostgreSQL takes.

const url = process.env.DATABASE_URL;

/** The filter `member-consent-routes.ts` and `member-setup-routes.ts` used before P-1332. */
const OLD_FILTER = /^[0-9a-fA-F:.]{2,45}$/;

const MALFORMED = [
  '1.2.3',
  '999.1.1.1',
  '1.2.3.4.5',
  'abc',
  '::g',
  'fe80::1%eth0',
  '1.2.3.4, 5.6.7.8',
];
const VALID = ['192.0.2.1', '2001:db8::7', '::1', '::ffff:192.0.2.1', 'FE80::1'];

/** The first driver code in an error's `cause` chain. */
const codeOf = (error: unknown): string | undefined => {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
};

describe.skipIf(!url)('IP values validated before storage (P-1332)', () => {
  let database: Database;
  beforeAll(() => {
    database = createDatabase({ url: url!, surface: 'member', appEnv: 'local' });
  });
  afterAll(async () => {
    await database.close();
  });

  const cast = (value: string | null) =>
    database.db.execute<{ ip: string | null }>(sql`SELECT host(${value}::inet) AS ip`);

  test('control: what the old filter let through, the inet cast refuses with 22P02', async () => {
    const passedOld = MALFORMED.filter((value) => OLD_FILTER.test(value));
    // Every malformed value made only of address characters reached the cast before.
    expect(passedOld).toEqual(['1.2.3', '999.1.1.1', '1.2.3.4.5', 'abc']);
    for (const value of [...passedOld, 'fe80::1%eth0']) {
      const failure = await cast(value).then(
        () => 'cast',
        (error: unknown) => codeOf(error),
      );
      expect({ value, failure }).toEqual({ value, failure: '22P02' });
    }
  });

  test('inetOrNull: every malformed value is stored as null', async () => {
    for (const value of MALFORMED) {
      const [row] = await cast(inetOrNull(value));
      expect({ value, ip: row!.ip }).toEqual({ value, ip: null });
    }
  });

  test('inetOrNull: every valid value is stored as the address', async () => {
    for (const value of VALID) {
      const [row] = await cast(inetOrNull(value));
      expect(row!.ip).toBe(
        (await database.db.execute<{ ip: string }>(sql`SELECT host(${value}::inet) AS ip`))[0]!.ip,
      );
      expect(row!.ip).not.toBeNull();
    }
  });
});
