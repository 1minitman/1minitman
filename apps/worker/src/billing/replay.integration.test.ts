import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { setMemberRoleForTest } from '@1minitman/db/test-support';
import type { ProviderSubscriber, RevenueCatClient } from '@1minitman/billing';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { syncRevenueCatEvents } from './revenuecat-sync';
import { eventLockForTests } from './event-lock-test-support';

const eventLock = eventLockForTests();

// MOD-10-API-10b (P-0524; TRX-311): the A19 replay hands a failed event back to `billing.sync`.
// `billing.sync` applies each event in one transaction, so an event that failed partway left no
// timeline row, money row or grant behind; its replay applies it exactly once (coordinator, 14 Dec
// 2026). The failure is made with a trigger on `entitlement_grants` that refuses this test's member
// only, and is removed before the replay.

const PREMIUM = 'TBD:premium_monthly:app_store';

describe.skipIf(!databaseTestsReady || !migrationUrl)(
  'a replayed billing event applies once',
  () => {
    let worker: Database;
    let owner: postgres.Sql;
    const user = crypto.randomUUID();
    let eventId = '';
    const provider = new Map<string, ProviderSubscriber>();
    const revenueCat: RevenueCatClient = {
      subscriber: (id) => Promise.resolve(provider.get(id) ?? null),
    };
    const notified: string[] = [];
    const run = () =>
      syncRevenueCatEvents(
        {
          database: worker,
          eventLock,
          revenueCat,
          logger: recordingLogger(),
          notify: (m) => (notified.push(m), Promise.resolve()),
        },
        { onlyEvents: [eventId] },
      );
    const counts = async () => {
      const [row] = await owner<{ events: number; money: number; grants: number }[]>`
      SELECT (SELECT count(*)::int FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id
               WHERE s.user_id = ${user}::uuid) AS events,
             (SELECT count(*)::int FROM transactions WHERE user_id = ${user}::uuid) AS money,
             (SELECT count(*)::int FROM entitlement_grants
               WHERE user_id = ${user}::uuid AND source = 'subscription' AND revoked_at IS NULL) AS grants`;
      return { ...row! };
    };

    beforeAll(async () => {
      worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
      owner = postgres(migrationUrl!, { max: 1, onnotice: () => {} });
      await owner`CREATE TABLE IF NOT EXISTS t_replay_refused (user_id uuid PRIMARY KEY)`;
      await owner`
      CREATE OR REPLACE FUNCTION t_replay_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM t_replay_refused WHERE user_id = NEW.user_id) THEN
          RAISE EXCEPTION 'refused for the replay test';
        END IF;
        RETURN NEW;
      END $$`;
      await owner`DROP TRIGGER IF EXISTS t_replay_refuse ON entitlement_grants`;
      await owner`CREATE TRIGGER t_replay_refuse BEFORE INSERT ON entitlement_grants
                FOR EACH ROW EXECUTE FUNCTION t_replay_refuse()`;
      await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${user}, ${`replay-${user}@example.invalid`}, 'Test', 'active', 10)`;
      await setMemberRoleForTest(
        user,
        { role: 'ACTIVE', grant: { source: 'badge' } },
        migrationUrl,
      );
    });
    afterAll(async () => {
      await eventLock.close();
      await owner`DROP TRIGGER IF EXISTS t_replay_refuse ON entitlement_grants`;
      await owner`DROP FUNCTION IF EXISTS t_replay_refuse()`;
      await owner`DROP TABLE IF EXISTS t_replay_refused`;
      await owner`DELETE FROM transactions WHERE user_id = ${user}::uuid`;
      await owner`DELETE FROM subscription_events WHERE subscription_id IN
                  (SELECT id FROM subscriptions WHERE user_id = ${user}::uuid)`;
      await owner`DELETE FROM entitlement_grants WHERE user_id = ${user}::uuid`;
      await owner`DELETE FROM subscriptions WHERE user_id = ${user}::uuid`;
      await owner`DELETE FROM billing_customers WHERE user_id = ${user}::uuid`;
      await owner`DELETE FROM role_history WHERE user_id = ${user}::uuid`;
      await owner`DELETE FROM users WHERE id = ${user}::uuid`;
      if (eventId) await owner`DELETE FROM webhook_events WHERE id = ${eventId}::uuid`;
      await owner.end();
      await worker.close();
    });

    test('a failed event left nothing behind; replayed, it applies exactly once', async () => {
      provider.set(user, {
        subscriptions: {
          [PREMIUM]: {
            purchasedAt: '2026-12-01T00:00:00Z',
            expiresAt: '2099-01-01T00:00:00Z',
            periodType: 'normal',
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
      const id = `replay-${user}`;
      const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('revenuecat', ${id}, 'INITIAL_PURCHASE', true,
              ${JSON.stringify({ event: { id, type: 'INITIAL_PURCHASE', store: 'APP_STORE', app_user_id: user, product_id: PREMIUM, transaction_id: `t-${user}`, original_transaction_id: `o-${user}` } })}::text::jsonb)
      RETURNING id::text AS id`;
      eventId = row!.id;

      // The grant is refused after the subscription, its event and the money row were written.
      await owner`INSERT INTO t_replay_refused (user_id) VALUES (${user}::uuid)`;
      expect(await run()).toEqual({ processed: 0, failed: 1, waiting: false });
      expect(await counts()).toEqual({ events: 0, money: 0, grants: 0 });
      const [failed] = await owner<{ status: string }[]>`
      SELECT status FROM webhook_events WHERE id = ${eventId}::uuid`;
      expect(failed!.status).toBe('failed');

      // The cause is fixed; the admin replays it (P-0524's route sets it back to `received`).
      await owner`DELETE FROM t_replay_refused WHERE user_id = ${user}::uuid`;
      await owner`UPDATE webhook_events SET status = 'received' WHERE id = ${eventId}::uuid`;
      notified.length = 0;
      expect(await run()).toEqual({ processed: 1, failed: 0, waiting: false });
      expect(await counts()).toEqual({ events: 1, money: 1, grants: 1 });
      expect(notified).toEqual([user]);
    });
  },
);
