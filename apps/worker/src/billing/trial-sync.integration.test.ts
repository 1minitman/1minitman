import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  trialIdentityKey,
  type ProviderSubscriber,
  type TrialIdentitySettings,
} from '@1minitman/billing';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { syncRevenueCatEvents } from './revenuecat-sync';
import { eventLockForTests } from './event-lock-test-support';

const eventLock = eventLockForTests();

// MOD-10-API-06 (P-0513, TRX-300; rule 4) on PostgreSQL: the web trial's grant is billing.sync's,
// through grant_entitlement, from the `trial_start:` hand-off start_trial() (0129) stores. One run
// grants it and tells the app; a repeated start adds no second grant; a cancel before the run
// keeps access to the trial's end (api-coordinator, 14 Dec 2026).

describe.skipIf(!databaseTestsReady || !migrationUrl)('billing.sync: the web trial grant', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const ids: string[] = [];
  const notified: string[] = [];
  const logger = recordingLogger();

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await eventLock.close();
    if (ids.length > 0) {
      await owner`DELETE FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ANY(${ids}::text[])`;
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                    (SELECT id FROM subscriptions WHERE user_id = ANY(${ids}::uuid[]))`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM trials WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM subscriptions WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM billing_customers WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  /** A Black Badge member with a face fingerprint of their own. */
  /** The face each member was given, so a start passes the key the API would (P-0513 keyed). */
  const faces = new Map<string, string>();
  const webKey = (who: string) =>
    trialIdentityKey(createHash('sha256').update(faces.get(who)!, 'utf8').digest(), {
      secret: 'test-trial-key-web',
      appEnv: 'local',
    });
  const member = async (seed?: string) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`trs.${crypto.randomUUID()}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    const id = row!.id;
    ids.push(id);
    faces.set(id, seed ?? id);
    await owner`UPDATE users SET is_verified = true, verified_at = now(), role = 'ACTIVE' WHERE id = ${id}`;
    await owner`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint)
      VALUES (${id}, 'test', '\\x00'::bytea, sha256(convert_to(${seed ?? id}, 'UTF8')))`;
    return id;
  };
  /** The member starts or cancels, as the member API does (their own context). */
  const asMember = async <T>(who: string, body: (tx: postgres.TransactionSql) => Promise<T>) =>
    owner.begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${who}, true)`;
      return body(tx);
    });
  const start = (who: string) =>
    asMember(
      who,
      (tx) =>
        tx<
          { id: string }[]
        >`SELECT trial_id::text AS id FROM start_trial(${who}::uuid, ${webKey(who)}::bytea)`,
    );
  const handOff = async (who: string) =>
    (
      await owner<{ id: string }[]>`
        SELECT id::text AS id FROM webhook_events
         WHERE event_id LIKE 'trial_start:%' AND payload -> 'data' ->> 'member_id' = ${who}`
    ).map((r) => r.id);
  const run = (events: string[]) =>
    syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat: { subscriber: () => Promise.resolve(null) },
        flutterwave: null,
        deployment: 'sandbox',
        logger,
        notify: (memberId) => {
          notified.push(memberId);
          return Promise.resolve();
        },
      },
      { onlyEvents: events },
    );
  const grantsOf = async (who: string) =>
    (
      await owner<{ plan: string; live: boolean; to_trial_end: boolean }[]>`
        SELECT g.plan_code::text AS plan, g.revoked_at IS NULL AND g.ends_at > now() AS live,
               g.ends_at = t.ends_at AS to_trial_end
          FROM entitlement_grants g JOIN trials t ON t.id = g.source_id
         WHERE g.user_id = ${who}::uuid AND g.source = 'trial'`
    ).map((r) => ({ ...r }));
  const roleOf = async (who: string) =>
    (await owner<{ role: string }[]>`SELECT role::text AS role FROM users WHERE id = ${who}`)[0]!
      .role;

  test('one run grants Premium to the trial end, with no Flutterwave configured, and tells the app; a repeated start adds nothing', async () => {
    const who = await member();
    const [first] = await start(who);
    const [again] = await start(who);
    const events = await handOff(who);
    expect(await run(events)).toMatchObject({ processed: 1 });
    expect(await run(events)).toMatchObject({ processed: 0 });
    expect({
      same: first!.id === again!.id,
      handOffs: events.length,
      grants: await grantsOf(who),
      role: await roleOf(who),
      notified: notified.includes(who),
    }).toEqual({
      same: true,
      handOffs: 1,
      grants: [{ plan: 'premium', live: true, to_trial_end: true }],
      role: 'CLASSIC',
      notified: true,
    });
  });

  test('a cancel before the run keeps the trial cancelled and Premium to its end', async () => {
    const who = await member();
    await start(who);
    await asMember(who, (tx) => tx`SELECT * FROM cancel_trial(${who}::uuid)`);
    expect(await run(await handOff(who))).toMatchObject({ processed: 1 });
    const [trial] = await owner<{ cancelled: boolean }[]>`
      SELECT cancelled_at IS NOT NULL AS cancelled FROM trials WHERE user_id = ${who}`;
    expect({ cancelled: trial!.cancelled, grants: await grantsOf(who) }).toEqual({
      cancelled: true,
      grants: [{ plan: 'premium', live: true, to_trial_end: true }],
    });
  });

  test('a hand-off naming an unknown trial fails for a person, granting nothing', async () => {
    const who = await member();
    // Through the worker's client, whose jsonb encoding stores the object (as billing.sync reads it).
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${`trial_start:${crypto.randomUUID()}`}, 'trial.start', true,
              ${JSON.stringify({ source: 'trial_start', data: { trial_id: crypto.randomUUID(), member_id: who } })}::jsonb)
      RETURNING id::text AS id`;
    expect(await run([row!.id])).toMatchObject({ processed: 0 });
    const [event] = await owner<
      { status: string }[]
    >`SELECT status FROM webhook_events WHERE id = ${row!.id}`;
    expect({ event: event!.status, grants: await grantsOf(who) }).toEqual({
      event: 'failed',
      grants: [],
    });
  });

  // Store trials (Q3, Q4) with the keyed identity (TRX-300 keyed, 15 Dec 2026).
  const PREMIUM = 'TBD:premium_monthly:app_store';
  const subscribers = new Map<string, ProviderSubscriber>();
  const storeTrial = async (who: string) => {
    subscribers.set(who, {
      subscriptions: {
        [PREMIUM]: {
          purchasedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
          periodType: 'trial',
          store: 'app_store',
          sandbox: true,
          unsubscribedAt: null,
          billingIssueAt: null,
          gracePeriodExpiresAt: null,
          refundedAt: null,
        },
      },
      purchases: {},
    });
    const eventId = `trs-${crypto.randomUUID()}`;
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('revenuecat', ${eventId}, 'INITIAL_PURCHASE', true,
              ${JSON.stringify({ api_version: '1.0', event: { id: eventId, type: 'INITIAL_PURCHASE', store: 'APP_STORE', app_user_id: who, product_id: PREMIUM, original_transaction_id: `otx-${who}` } })}::jsonb)
      RETURNING id::text AS id`;
    return row!.id;
  };
  const storeRun = (events: string[], trialIdentity: TrialIdentitySettings | null) =>
    syncRevenueCatEvents(
      {
        database: worker,
        eventLock,
        revenueCat: { subscriber: (id) => Promise.resolve(subscribers.get(id) ?? null) },
        logger,
        notify: () => Promise.resolve(),
        trialIdentity,
      },
      { onlyEvents: events },
    );
  const storeMember = async (seed: string) => {
    const id = await member(seed);
    await setMemberRoleForTest(id, { role: 'ACTIVE', grant: { source: 'badge' } }, migrationUrl);
    return id;
  };
  const flagOf = async (who: string) =>
    (
      await owner<{ flag: string | null }[]>`
        SELECT e.details ->> 'trial_flag' AS flag FROM subscription_events e
          JOIN subscriptions s ON s.id = e.subscription_id WHERE s.user_id = ${who}`
    ).map((r) => r.flag);

  test('a store trial is recorded under the keyed identity; the same face on another account is flagged trial_already_used, Premium kept', async () => {
    const settings = { secret: 'test-trial-key-worker', appEnv: 'production' };
    const seed = `face-${crypto.randomUUID()}`;
    const first = await storeMember(seed);
    const second = await storeMember(seed);
    expect(await storeRun([await storeTrial(first)], settings)).toMatchObject({ processed: 1 });
    expect(await storeRun([await storeTrial(second)], settings)).toMatchObject({ processed: 1 });
    const [stored] = await owner<{ key: Buffer }[]>`
      SELECT identity_key_hash AS key FROM trials WHERE user_id = ${first}`;
    const fingerprint = createHash('sha256').update(seed, 'utf8').digest();
    const [premium] = await owner<{ live: boolean }[]>`
      SELECT count(*) > 0 AS live FROM entitlement_grants
       WHERE user_id = ${second}::uuid AND plan_code = 'premium' AND revoked_at IS NULL`;
    expect({
      key: Buffer.from(stored!.key).toString('hex'),
      flags: [await flagOf(first), await flagOf(second)],
      secondTrials: (await owner`SELECT 1 FROM trials WHERE user_id = ${second}`).length,
      secondPremium: premium!.live,
    }).toEqual({
      key: trialIdentityKey(fingerprint, settings)!.toString('hex'),
      flags: [[null], ['trial_already_used']],
      secondTrials: 0,
      secondPremium: true,
    });
  });

  test('P-0511 restore: a held Premium subscription in trial is restored under the keyed identity, as its webhook records it', async () => {
    const settings = { secret: 'test-trial-key-worker', appEnv: 'production' };
    const seed = `face-${crypto.randomUUID()}`;
    const who = await storeMember(seed);
    // The trial's webhook arrived while the key was not configured: held, flagged, no trials row.
    expect(await storeRun([await storeTrial(who)], null)).toMatchObject({ processed: 1 });
    expect((await owner`SELECT 1 FROM trials WHERE user_id = ${who}`).length).toBe(0);
    // The member taps Restore once the key is set: the same writes as the webhook, keyed.
    const eventId = `restore:${who}:${Date.now()}`;
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('revenuecat', ${eventId}, 'RESTORE', true,
              ${JSON.stringify({ event: { id: eventId, type: 'RESTORE', app_user_id: who } })}::jsonb)
      RETURNING id::text AS id`;
    expect(await storeRun([row!.id], settings)).toMatchObject({ processed: 1, failed: 0 });
    const [stored] = await owner<{ key: Buffer }[]>`
      SELECT identity_key_hash AS key FROM trials WHERE user_id = ${who}`;
    const fingerprint = createHash('sha256').update(seed, 'utf8').digest();
    expect(Buffer.from(stored!.key).toString('hex')).toBe(
      trialIdentityKey(fingerprint, settings)!.toString('hex'),
    );
    expect((await flagOf(who)).at(-1)).toBeNull();
  });

  test('without the key settings (or in production without the secret) a store trial is flagged identity_unavailable, never unkeyed', async () => {
    const none = await storeMember(`face-${crypto.randomUUID()}`);
    const production = await storeMember(`face-${crypto.randomUUID()}`);
    expect(await storeRun([await storeTrial(none)], null)).toMatchObject({ processed: 1 });
    expect(
      await storeRun([await storeTrial(production)], { secret: '', appEnv: 'production' }),
    ).toMatchObject({ processed: 1 });
    expect({
      flags: [await flagOf(none), await flagOf(production)],
      trials: (await owner`SELECT 1 FROM trials WHERE user_id IN (${none}, ${production})`).length,
    }).toEqual({ flags: [['identity_unavailable'], ['identity_unavailable']], trials: 0 });
  });

  test('billing.sync reads a fingerprint only for the member on a received store event', async () => {
    const who = await storeMember(`face-${crypto.randomUUID()}`);
    const other = await storeMember(`face-${crypto.randomUUID()}`);
    const event = await storeTrial(other);
    const read = (member: string, eventId: string | null) =>
      worker.sql<{ has: boolean }[]>`
        SELECT trial_identity_fingerprint(${member}::uuid, ${eventId}::uuid) IS NOT NULL AS has`.then(
        (rows) => rows[0]!.has,
        (error: { code?: string }) => error.code,
      );
    expect({
      own: await read(other, event),
      otherEvent: await read(who, event),
      noEvent: await read(who, null),
    }).toEqual({ own: true, otherEvent: '42501', noEvent: '42501' });
    // Review: a received Flutterwave event naming the same member is not a store event.
    const eventId = `trs-fw-${crypto.randomUUID()}`;
    const [web] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('flutterwave', ${eventId}, 'charge.completed', true,
              ${JSON.stringify({ event: { app_user_id: other } })}::jsonb)
      RETURNING id::text AS id`;
    expect(await read(other, web!.id)).toBe('42501');
    await owner`DELETE FROM webhook_events WHERE id = ${web!.id}::uuid`;
    await owner`UPDATE webhook_events SET status = 'processed' WHERE id = ${event}::uuid`;
    expect(await read(other, event)).toBe('42501');
  });
});
