import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { syncRevenueCatEvents } from './revenuecat-sync';

// MOD-10-API-06 (P-0513, TRX-300; rule 4) on PostgreSQL: the web trial's grant is billing.sync's,
// through grant_entitlement, from the `trial_start:` hand-off start_trial() (0119) stores. One run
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
    if (ids.length > 0) {
      await owner`DELETE FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ANY(${ids}::text[])`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM trials WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${ids}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${ids}::uuid[])`;
    }
    await owner.end();
    await worker.close();
  });

  /** A Black Badge member with a face fingerprint of their own. */
  const member = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`trs.${crypto.randomUUID()}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    const id = row!.id;
    ids.push(id);
    await owner`UPDATE users SET is_verified = true, verified_at = now(), role = 'ACTIVE' WHERE id = ${id}`;
    await owner`
      INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint)
      VALUES (${id}, 'test', '\\x00'::bytea, sha256(convert_to(${id}, 'UTF8')))`;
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
      (tx) => tx<{ id: string }[]>`SELECT trial_id::text AS id FROM start_trial(${who}::uuid)`,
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
});
