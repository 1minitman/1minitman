import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { trialIdentityKey } from '@1minitman/billing';
import { createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { insertFaceTemplateFixture } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { createTrials, type Trials } from './index';

// MOD-10-API-06 (P-0513, TRX-300; rule 12) on PostgreSQL through the member login: eligibility,
// the web trial, the duplicate refusal and its `trial.refused_duplicate` event (with consent only),
// and cancel. Fixtures and clean-up go through the owner; every row is this run's.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const settings = { secret: 'test-trial-key-api', appEnv: 'local' };
const fingerprintOf = (face: number) => {
  const fingerprint = new Uint8Array(32);
  new DataView(fingerprint.buffer).setUint32(28, face);
  return fingerprint;
};

describe.skipIf(!memberUrl || !ownerUrl)('the Premium trial on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  let ownerDb: Database;
  let trials: Trials;
  let n = 0;
  const ids: string[] = [];

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    ownerDb = createDatabase({ url: ownerUrl!, surface: 'worker', appEnv: 'local' });
    trials = createTrials(database, settings);
  });
  afterAll(async () => {
    if (ids.length > 0) {
      await owner`DELETE FROM analytics_events WHERE user_id = ANY(${ids}::uuid[])`;
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${ids}::uuid[])`;
      });
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM trials WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    await owner.end();
    await ownerDb.close();
    await database.close();
  });

  const member = async (face: number, consent = false) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`trl.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    const id = row!.id;
    ids.push(id);
    await owner`UPDATE users SET is_verified = true, verified_at = now(), role = 'ACTIVE' WHERE id = ${id}`;
    // The fingerprint through the fixture: API code never names the template columns (TRX-199).
    await insertFaceTemplateFixture(ownerDb.db, {
      userId: id,
      vendor: 'test',
      sealedRef: new Uint8Array([0]),
      fingerprint: fingerprintOf(face),
    });
    if (consent) {
      await owner`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${id}, 'analytics', 'granted', 'v1', 'S0')`;
    }
    return id;
  };
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      return error.code;
    }
  };
  const refusedEvents = async (who: string) => {
    const [row] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM analytics_events
       WHERE user_id = ${who} AND event_name = 'trial.refused_duplicate'`;
    return row!.n;
  };

  test('rule 12: eligible, started (3 days, Premium), asked again the same; the same face elsewhere is refused and the refusal recorded with consent', async () => {
    const face = 4_000 + Math.floor(Math.random() * 1_000_000);
    const first = await member(face);
    const second = await member(face, true);
    const third = await member(face);
    const before = await trials.eligibility(first);
    const started = await trials.start(first);
    const again = await trials.start(first);
    const after = await trials.eligibility(first);
    const days = (Date.parse(started.ends_at) - Date.parse(started.started_at)) / 86_400_000;
    expect({
      before: { ...before, trial: before.trial },
      days: Math.round(days),
      same: again.started_at === started.started_at,
      after: { eligible: after.eligible, reason: after.reason, live: after.trial !== null },
      second: await refusal(trials.start(second)),
      third: await refusal(trials.start(third)),
      events: [await refusedEvents(second), await refusedEvents(third)],
    }).toEqual({
      before: { eligible: true, trial_days: 3, reason: null, trial: null },
      days: 3,
      same: true,
      // The web trial is no subscription: the identity is used, and the live trial shows.
      after: { eligible: false, reason: 'trial_already_used', live: true },
      second: 'trial_already_used',
      third: 'trial_already_used',
      // Rule 1: only the member who consented to analytics gets the event.
      events: [1, 0],
    });
  });

  test('cancel keeps the trial to its end; without one it is not_found', async () => {
    const who = await member(9_000_000 + Math.floor(Math.random() * 1_000_000));
    await trials.start(who);
    const cancelled = await trials.cancel(who);
    const other = await member(19_000_000 + Math.floor(Math.random() * 1_000_000));
    expect({
      cancelled: cancelled.cancelled_at !== null,
      converted: cancelled.converted_at,
      ends: Date.parse(cancelled.ends_at) > Date.now(),
      none: await refusal(trials.cancel(other)),
    }).toEqual({ cancelled: true, converted: null, ends: true, none: 'not_found' });
  });

  test('keyed: the stored identity is HMAC-SHA256 under TRIAL_IDENTITY_KEY; production without the key answers 503', async () => {
    const face = 30_000_000 + Math.floor(Math.random() * 1_000_000);
    const keyed = await member(face);
    await trials.start(keyed);
    const [stored] = await owner<{ key: Buffer }[]>`
      SELECT identity_key_hash AS key FROM trials WHERE user_id = ${keyed}`;
    const production = createTrials(database, { secret: '', appEnv: 'production' });
    const unkeyed = await member(face + 1);
    expect({
      stored: Buffer.from(stored!.key).toString('hex'),
      eligibility: (await production.eligibility(unkeyed)).reason,
      start: await refusal(production.start(unkeyed)),
    }).toEqual({
      stored: trialIdentityKey(fingerprintOf(face), settings)!.toString('hex'),
      eligibility: 'identity_unavailable',
      start: 'dependency_unavailable',
    });
  });

  test("a member reads only their own fingerprint: another member's is refused", async () => {
    const a = await member(40_000_000 + Math.floor(Math.random() * 1_000_000));
    const b = await member(50_000_000 + Math.floor(Math.random() * 1_000_000));
    const read = (as: string, of: string) =>
      withMemberTx(database, as, (tx) =>
        tx.execute(sql`SELECT trial_identity_fingerprint(${of}::uuid) IS NOT NULL AS has`),
      ).then(
        (rows) => (rows as unknown as { has: boolean }[])[0]!.has,
        (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code,
      );
    expect({ own: await read(a, a), other: await read(a, b) }).toEqual({
      own: true,
      other: '42501',
    });
  });
});
