import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import {
  parsePeakWindow,
  spotlightConfig,
  spotlightConfigured,
  spotlightEligible,
  spotlightLiveKey,
} from './spotlight';
import { databaseReady, withSharedTablesLock } from './test-env';
import { withWorkerTx } from './transactions';

// Spotlight's shared rules (MOD-07-WRK-02, P-0436, TRX-240; rule 23; GAP-MOD07-05, GAP-MOD07-29).
// The config values are set inside the shared-tables lock and put back to not set.

const workerUrl = process.env.WORKER_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe('Spotlight keys and windows', () => {
  test('the live set of a city, and of members with none', () => {
    expect(spotlightLiveKey(12)).toBe('spotlight:live:12');
    expect(spotlightLiveKey(null)).toBe('spotlight:live:none');
  });

  test('peak_window: local start and end hour, 0 to 24, end after start; anything else is not set', () => {
    expect(parsePeakWindow({ start_hour: 19, end_hour: 22 })).toEqual({
      startHour: 19,
      endHour: 22,
    });
    expect(parsePeakWindow({ start_hour: 0, end_hour: 24 })).toEqual({ startHour: 0, endHour: 24 });
    for (const bad of [
      null,
      [19, 22],
      'x',
      { start_hour: 22, end_hour: 19 },
      { start_hour: 19, end_hour: 19 },
      { start_hour: 19.5, end_hour: 22 },
      { start_hour: -1, end_hour: 22 },
      { start_hour: 19, end_hour: 25 },
      { start_hour: '19', end_hour: 22 },
    ]) {
      expect(parsePeakWindow(bad)).toBeNull();
    }
  });
});

describe.skipIf(!databaseReady || !workerUrl)(
  'Spotlight config and eligibility on PostgreSQL',
  () => {
    let db: Database;
    /** Config is changed as the owner: the worker only reads it (migration 0095). */
    let configOwner: Database;
    let n = 0;

    const setConfig = (key: string, value: unknown) =>
      configOwner.db.execute(sql`
      UPDATE remote_config SET value = ${JSON.stringify(value)}::jsonb WHERE key = ${key}`);
    const setFlag = (enabled: boolean) =>
      db.db.execute(
        sql`UPDATE feature_flags SET enabled = ${enabled} WHERE key = 'spotlight.enabled'`,
      );

    beforeAll(() => {
      db = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 2 });
      configOwner = createDatabase({
        url: process.env.DATABASE_MIGRATION_URL ?? '',
        surface: 'worker',
        appEnv: 'local',
        max: 1,
      });
    });
    afterAll(async () => {
      await withSharedTablesLock(async () => {
        await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`spl.${run}.%`}`);
      }, workerUrl);
      await db.close();
      await configOwner.close();
    });

    const member = async (role = 'CLASSIC', status = 'active') => {
      n += 1;
      const verified = role !== 'BASIC';
      const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, role, is_verified,
                         verified_at)
      VALUES (${`spl.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status}::account_status_t,
              10, ${role}::member_role_t, ${verified}, ${verified ? sql`now()` : sql`NULL`})
      RETURNING id::text AS id`);
      await db.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Spl${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
      return row!.id;
    };
    const eligible = (id: string) => withWorkerTx(db, (tx) => spotlightEligible(tx, id));

    test('off until the flag is on and the owner sets peak_window and turn_minutes', async () => {
      await withSharedTablesLock(async () => {
        try {
          await setFlag(true);
          await setConfig('spotlight.peak_window', null);
          await setConfig('spotlight.turn_minutes', null);
          expect((await withWorkerTx(db, spotlightConfig)).off).toBe('peak_window_not_set');
          await setConfig('spotlight.peak_window', { start_hour: 19, end_hour: 21 });
          expect((await withWorkerTx(db, spotlightConfig)).off).toBe('turn_minutes_not_set');
          await setConfig('spotlight.turn_minutes', 30);
          const on = await withWorkerTx(db, spotlightConfig);
          expect(on).toMatchObject({
            off: null,
            peakWindow: { startHour: 19, endHour: 21 },
            turnMinutes: 30,
            weekdays: [1, 3, 5],
            rotationsPerWeek: 3,
            goldPriority: true,
          });
          expect(await withWorkerTx(db, spotlightConfigured)).toBe(true);
          // At most three rotations a week, whatever is configured (the turn_no CHECK).
          await setConfig('spotlight.rotations_per_week', 5);
          expect((await withWorkerTx(db, spotlightConfig)).rotationsPerWeek).toBe(3);
          await setConfig('spotlight.rotations_per_week', 3);
          await setFlag(false);
          expect((await withWorkerTx(db, spotlightConfig)).off).toBe('disabled');
          expect(await withWorkerTx(db, spotlightConfigured)).toBe(false);
        } finally {
          await setConfig('spotlight.rotations_per_week', 3);
          await setFlag(true);
          await setConfig('spotlight.peak_window', null);
          await setConfig('spotlight.turn_minutes', null);
        }
      }, workerUrl);
    });

    test('eligible: verified Premium or Gold, active, visible, not opted out, not restricted', async () => {
      const premium = await member('CLASSIC');
      const gold = await member('SUPER');
      const verifiedFree = await member('ACTIVE');
      const basic = await member('BASIC');
      const suspended = await member('CLASSIC', 'suspended');
      const optedOut = await member('CLASSIC');
      await db.db.execute(
        sql`UPDATE profiles SET spotlight_opt_out = true WHERE user_id = ${optedOut}::uuid`,
      );
      const hidden = await member('CLASSIC');
      await db.db.execute(sql`
      UPDATE profiles SET is_hidden = true, hidden_reason = 'member_break' WHERE user_id = ${hidden}::uuid`);
      const restricted = await member('CLASSIC');
      await db.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
      VALUES (${restricted}::uuid, 'restricted', '{discovery}', 'moderator', 'synthetic')`);
      const lifted = await member('CLASSIC');
      await db.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, lifted_at)
      VALUES (${lifted}::uuid, 'restricted', '{spotlight}', 'moderator', 'synthetic', now())`);
      const otherScope = await member('CLASSIC');
      await db.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code)
      VALUES (${otherScope}::uuid, 'restricted', '{group_posts}', 'moderator', 'synthetic')`);
      expect(await eligible(premium)).toBe(true);
      expect(await eligible(gold)).toBe(true);
      expect(await eligible(lifted)).toBe(true);
      expect(await eligible(otherScope)).toBe(true);
      for (const id of [verifiedFree, basic, suspended, optedOut, hidden, restricted]) {
        expect(await eligible(id)).toBe(false);
      }
      expect(await eligible(crypto.randomUUID())).toBe(false);
    });
  },
);
