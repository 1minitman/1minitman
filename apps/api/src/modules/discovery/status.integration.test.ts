import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { createLogger } from '../../platform/logger';
import type { ProblemError } from '../../platform/errors';
import {
  createAbuseRuleEvaluator,
  postgresAbuseHitRecorder,
  postgresAbuseRuleSource,
} from '../member-identity';
import { createMemberStatus, INVISIBLE_ENTITLEMENT, postgresStatusStore } from './index';

// D2 status on PostgreSQL (MOD-07-API-07, P-0433; rule 24; TRX-236): the member connection writes
// its own profile (RLS), and the note meets the seeded `contact_details` abuse rule for
// `status_note`. Every row is this run's own and removed after.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)('D2 status on PostgreSQL (MOD-07-API-07)', () => {
  let database: Database;
  let admin: Database;
  let n = 0;

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
  });
  afterAll(async () => {
    await withSharedTablesLock(
      () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`status.${run}.%`}`),
      adminUrl,
    );
    await database.close();
    await admin.close();
  });

  const member = async (profile = true) => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`status.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    if (profile) {
      await admin.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
        VALUES (${row!.id}::uuid, ${`Sts${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    }
    return row!.id;
  };
  const stored = async (id: string) => {
    const [row] = await admin.db.execute<{ presence: string; note: string | null }>(sql`
      SELECT presence_pref::text AS presence, status_note AS note FROM profiles
       WHERE user_id = ${id}::uuid`);
    return row;
  };
  const service = (invisible: boolean) => {
    const entitlements: EntitlementResolver = {
      resolve: () =>
        Promise.resolve({ entitlements: { [INVISIBLE_ENTITLEMENT]: invisible } } as never),
    };
    return createMemberStatus({
      store: postgresStatusStore(database),
      entitlements,
      abuse: createAbuseRuleEvaluator({
        source: postgresAbuseRuleSource(database),
        hits: postgresAbuseHitRecorder(database),
        logger: createLogger('error'),
      }),
    });
  };

  test('the member saves both fields on their own profile; a replay changes nothing; a PUT without a note clears it', async () => {
    const id = await member();
    expect(await service(false).set(id, { presence: 'dnd', note: 'At the gym' })).toEqual({
      presence: 'dnd',
      note: 'At the gym',
    });
    expect(await stored(id)).toEqual({ presence: 'dnd', note: 'At the gym' });
    await service(false).set(id, { presence: 'dnd', note: 'At the gym' });
    expect(await stored(id)).toEqual({ presence: 'dnd', note: 'At the gym' });
    await service(false).set(id, { presence: 'away' });
    expect(await stored(id)).toEqual({ presence: 'away', note: null });
    await service(true).set(id, { presence: 'invisible', note: 'Brb' });
    expect(await stored(id)).toEqual({ presence: 'invisible', note: 'Brb' });
  });

  test('GAP-MOD07-41: what GET /v1/me reads back: the saved status, the default, a cleared note', async () => {
    const id = await member();
    // A new profile: the column defaults.
    expect(await service(false).own(id)).toEqual({ presence_pref: 'online', status_note: null });
    await service(false).set(id, { presence: 'dnd', note: 'At the gym' });
    expect(await service(false).own(id)).toEqual({
      presence_pref: 'dnd',
      status_note: 'At the gym',
    });
    // A PUT without a note clears it: null, not an empty string.
    await service(false).set(id, { presence: 'away', note: null });
    expect(await service(false).own(id)).toEqual({ presence_pref: 'away', status_note: null });
    // Invisible reads back as the PUT answers it: online once the entitlement is gone.
    await service(true).set(id, { presence: 'invisible', note: 'Brb' });
    expect(await service(true).own(id)).toEqual({ presence_pref: 'invisible', status_note: 'Brb' });
    expect(await service(false).own(id)).toEqual({ presence_pref: 'online', status_note: 'Brb' });
    // No profile yet: online and no note, read through the member's own connection.
    expect(await service(false).own(await member(false))).toEqual({
      presence_pref: 'online',
      status_note: null,
    });
  });

  test('the seeded contact-detail rule refuses a phone number, a handle or a link, records the hit, and saves nothing', async () => {
    const id = await member();
    for (const note of ['Call 0803 123 4567', 'dm @ada_k_99', 'whatsapp me', 'www.ada.ng']) {
      let error: unknown;
      try {
        await service(false).set(id, { presence: 'online', note });
      } catch (caught) {
        error = caught;
      }
      expect((error as ProblemError).code).toBe('validation');
      expect((error as ProblemError).details).toMatchObject({
        errors: [{ path: 'note', code: 'contact_details' }],
      });
    }
    expect(await stored(id)).toEqual({ presence: 'online', note: null });
    const [hits] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM abuse_rule_hits h JOIN abuse_rules r ON r.id = h.rule_id
       WHERE h.user_id = ${id}::uuid AND h.surface = 'status_note' AND r.key = 'contact_details'`);
    expect(hits!.n).toBe(4);
  });

  test('a member with no profile yet gets illegal_state; the store reads the member’s language', async () => {
    const id = await member(false);
    let error: unknown;
    try {
      await service(false).set(id, { presence: 'online' });
    } catch (caught) {
      error = caught;
    }
    expect((error as ProblemError).code).toBe('illegal_state');
    expect(await postgresStatusStore(database).locale(id)).toBe('en');
  });
});
