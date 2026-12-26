import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding } from '../platform/test-admins';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  BadgePaymentError,
  badgeRefundKey,
  placeholderBadgeRefunds,
  type BadgeRefunds,
} from '../verification/badge-payment';
import {
  BADGE_REFUND_BATCH,
  badgeRefundsFromProcess,
  createBadgeRefund,
  refundRefusedBadges,
} from './badge-refund';

// badge.refund as app_worker (MOD-06-WRK-02, P-0419; rule 15; TRX-231). Every run is limited to
// this file's own members (`onlyUsers`), as the suites share one database in CI. Their
// applications, refunds and transactions are removed after, then the members.
describe.skipIf(!databaseTestsReady)('badge.refund', () => {
  let worker: Database;
  const members: string[] = [];
  const adminId = crypto.randomUUID();

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    await worker.sql`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${adminId}, ${`brf-${adminId}@example.com`}, 'Test Admin', 'Tester', 'active',
              'not-a-real-hash')`;
  });
  afterAll(async () => {
    if (members.length > 0) {
      await worker.sql`DELETE FROM badge_applications WHERE user_id = ANY(${members}::uuid[])`;
      await worker.sql`DELETE FROM refunds WHERE transaction_id IN
                         (SELECT id FROM transactions WHERE user_id = ANY(${members}::uuid[]))`;
      await worker.sql`DELETE FROM transactions WHERE user_id = ANY(${members}::uuid[])`;
      await withSharedTablesLock(
        () => worker.sql`DELETE FROM users WHERE id = ANY(${members}::uuid[])`,
      );
    }
    await worker.sql`DELETE FROM admin_users WHERE id = ${adminId}`;
    await worker.close();
  });

  const member = async () => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${id}, ${`brf-${id}@example.invalid`}, 'Test', 'active', 10)`;
    members.push(id);
    return id;
  };
  /** A succeeded Black Badge purchase on the provider given. */
  const purchase = async (
    userId: string,
    provider: 'app_store' | 'google_play' = 'google_play',
  ) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      SELECT ${userId}, p.product_id, p.id, p.provider, ${`tx-${crypto.randomUUID()}`},
             ${`idem-${crypto.randomUUID()}`}, 'purchase', 'succeeded', p.amount_usd_cents,
             'store', 'sandbox'
        FROM prices p JOIN products pr ON pr.id = p.product_id
       WHERE pr.code = 'black_badge' AND p.provider = ${provider}
       ORDER BY p.version DESC LIMIT 1
      RETURNING id::text AS id`;
    return row!.id;
  };
  /** A decided application; `not_approved` and not fraud by default. */
  const application = async (
    userId: string,
    transactionId: string,
    { status = 'not_approved', fraud = false }: { status?: string; fraud?: boolean } = {},
  ) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO badge_applications (user_id, status, submitted_at, payment_transaction_id,
                                      decided_at, is_fraud, decision_reason_code,
                                      member_message_key)
      VALUES (${userId}, ${status}::badge_status_t, now() - interval '2 days', ${transactionId},
              now() - interval '1 day', ${fraud}, 'identity', 'badge.not_approved.identity')
      RETURNING id::text AS id`;
    return row!.id;
  };
  const refundOf = async (applicationId: string) => {
    const [row] = await worker.sql<{ refund_id: string | null }[]>`
      SELECT refund_id::text AS refund_id FROM badge_applications WHERE id = ${applicationId}`;
    return row!.refund_id;
  };
  const refundRows = async (transactionId: string) =>
    worker.sql<{ id: string; reason: string; initiated_by: string; status: string; key: string }[]>`
      SELECT id::text AS id, reason::text AS reason, initiated_by::text AS initiated_by, status,
             idempotency_key AS key
        FROM refunds WHERE transaction_id = ${transactionId}`;
  const port = () => placeholderBadgeRefunds('test', worker);

  test('a refused, not-fraud application is refunded once by the system and its refund stored', async () => {
    const user = await member();
    const tx = await purchase(user);
    const app = await application(user, tx);
    const outcome = await refundRefusedBadges(worker, port(), recordingLogger(), {
      onlyUsers: [user],
    });
    expect(outcome).toEqual({ refunded: 1, guidedApple: 0, refused: 0, failed: 0, stopped: null });
    const rows = [...(await refundRows(tx))];
    expect(rows).toEqual([
      {
        id: expect.any(String),
        reason: 'badge_not_approved',
        initiated_by: 'system',
        status: 'pending',
        key: badgeRefundKey(app),
      },
    ]);
    expect(await refundOf(app)).toBe(rows[0]!.id);
  });

  test('never twice: a second run, a second worker at once, or a retry after a lost update', async () => {
    const user = await member();
    const tx = await purchase(user);
    const app = await application(user, tx);
    // Two workers at once.
    const [a, b] = await Promise.all([
      refundRefusedBadges(worker, port(), recordingLogger(), { onlyUsers: [user] }),
      refundRefusedBadges(worker, port(), recordingLogger(), { onlyUsers: [user] }),
    ]);
    expect(a.refunded + b.refunded).toBe(1);
    expect(await refundRows(tx)).toHaveLength(1);
    // A later run finds nothing.
    expect(
      (await refundRefusedBadges(worker, port(), recordingLogger(), { onlyUsers: [user] }))
        .refunded,
    ).toBe(0);
    // The refund was made but refund_id was lost (a crash between the two): the retry gets the
    // same refund back from the port, and stores it.
    const first = await refundOf(app);
    await worker.sql`UPDATE badge_applications SET refund_id = NULL WHERE id = ${app}`;
    const retry = await refundRefusedBadges(worker, port(), recordingLogger(), {
      onlyUsers: [user],
    });
    expect(retry.refunded).toBe(1);
    expect(await refundOf(app)).toBe(first);
    expect(await refundRows(tx)).toHaveLength(1);
  });

  test('a refund another worker stored first is kept, never overwritten', async () => {
    const user = await member();
    const app = await application(user, await purchase(user));
    const other = port();
    // The other worker stores its refund while this one is still asking the port.
    let theirs = '';
    const racing: BadgeRefunds = {
      name: 'racing',
      refund: async (input) => {
        const result = await other.refund(input);
        theirs = result.refundId;
        await worker.sql`UPDATE badge_applications SET refund_id = ${theirs} WHERE id = ${app}`;
        const [mine] = await worker.sql<{ id: string }[]>`
          INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by,
                               idempotency_key)
          SELECT id, amount_usd_cents, 'badge_not_approved', 'pending', 'system', ${`race-${app}`}
            FROM transactions WHERE id = ${input.transactionId}
          RETURNING id::text AS id`;
        return { refundId: mine!.id, guidedAppleStep: false };
      },
    };
    const outcome = await refundRefusedBadges(worker, racing, recordingLogger(), {
      onlyUsers: [user],
    });
    expect(outcome.refunded).toBe(0);
    expect(await refundOf(app)).toBe(theirs);
  });

  test('never refunded: fraud, approved, a re-verification, a reused purchase, a purchase already refunded', async () => {
    const user = await member();
    const fraud = await application(user, await purchase(user), { fraud: true });
    const approvedUser = await member();
    const approved = await application(approvedUser, await purchase(approvedUser), {
      status: 'approved',
    });
    // A re-verification linked by its request.
    const linkedUser = await member();
    const linked = await application(linkedUser, await purchase(linkedUser));
    await worker.sql`
      INSERT INTO reverification_requests (user_id, requested_by, reason_code, badge_application_id)
      VALUES (${linkedUser}, ${adminId}, 'identity', ${linked})`;
    // A re-verification that reuses the member's original purchase, with no link.
    const reuseUser = await member();
    const original = await purchase(reuseUser);
    await application(reuseUser, original, { status: 'approved' });
    const reused = await application(reuseUser, original);
    // A purchase refunded already, under another key (a refund the store made).
    const refundedUser = await member();
    const paid = await purchase(refundedUser);
    await worker.sql`
      INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by,
                           idempotency_key)
      SELECT id, amount_usd_cents, 'store_refund', 'succeeded', 'system', ${`store-${paid}`}
        FROM transactions WHERE id = ${paid}`;
    const alreadyRefunded = await application(refundedUser, paid);

    const outcome = await refundRefusedBadges(worker, port(), recordingLogger(), {
      onlyUsers: [user, approvedUser, linkedUser, reuseUser, refundedUser],
    });
    expect(outcome.refunded).toBe(0);
    for (const app of [fraud, approved, linked, reused, alreadyRefunded]) {
      expect(await refundOf(app)).toBeNull();
    }
  });

  test('an App Store purchase is refunded as the guided Apple step', async () => {
    const user = await member();
    const app = await application(user, await purchase(user, 'app_store'));
    const outcome = await refundRefusedBadges(worker, port(), recordingLogger(), {
      onlyUsers: [user],
    });
    expect(outcome).toMatchObject({ refunded: 1, guidedApple: 1 });
    expect(await refundOf(app)).not.toBeNull();
  });

  test('port failures: unknown_transaction is final and logged; others retry next run', async () => {
    const user = await member();
    const app = await application(user, await purchase(user));
    const failing = (error: unknown): BadgeRefunds => ({
      name: 'failing',
      refund: () => Promise.reject(error),
    });
    const logger = recordingLogger();
    expect(
      await refundRefusedBadges(
        worker,
        failing(new BadgePaymentError('unknown_transaction')),
        logger,
        {
          onlyUsers: [user],
        },
      ),
    ).toEqual({ refunded: 0, guidedApple: 0, refused: 1, failed: 0, stopped: null });
    expect(logger.lines).toContainEqual({
      level: 'error',
      message: 'badge refund refused',
      fields: { application_id: app, code: 'unknown_transaction' },
    });
    for (const error of [new BadgePaymentError('provider_error'), new Error('socket hang up')]) {
      const outcome = await refundRefusedBadges(worker, failing(error), recordingLogger(), {
        onlyUsers: [user],
      });
      expect(outcome.failed).toBe(1);
    }
    expect(await refundOf(app)).toBeNull();
    // Next run, the port answers.
    expect(
      (await refundRefusedBadges(worker, port(), recordingLogger(), { onlyUsers: [user] }))
        .refunded,
    ).toBe(1);
  });

  // P-1086 (TRX-862; P-1082 #12): the stuck rule, with jobs.stuck_item_hours at its seeded 24.
  test('unknown_transaction alerts at once, a refund still owed 24 hours after the decision alerts then, once each; a newer failure and a refunded one never do; each is still tried', async () => {
    const watcher = await testAdminHolding(worker.sql, ['jobs.read']);
    try {
      const user = await member();
      const refused = await application(user, await purchase(user));
      const old = await application(user, await purchase(user));
      const recent = await application(user, await purchase(user));
      const paid = await application(user, await purchase(user));
      await worker.sql`UPDATE badge_applications SET decided_at = now() - interval '25 hours'
                        WHERE id = ANY(${[old, paid]}::uuid[])`;
      await worker.sql`UPDATE badge_applications SET decided_at = now() - interval '2 hours'
                        WHERE id = ANY(${[refused, recent]}::uuid[])`;
      const real = port();
      const tried: string[] = [];
      const refunds: BadgeRefunds = {
        name: 'mixed',
        refund: (input) => {
          tried.push(input.applicationId);
          if (input.applicationId === refused)
            return Promise.reject(new BadgePaymentError('unknown_transaction'));
          if (input.applicationId === paid) return real.refund(input);
          return Promise.reject(new BadgePaymentError('provider_error'));
        },
      };
      const options = { onlyUsers: [user], notifier: postgresFailureNotifier(worker) };
      expect(await refundRefusedBadges(worker, refunds, recordingLogger(), options)).toMatchObject({
        refunded: 1,
        refused: 1,
        failed: 2,
      });
      expect(await refundRefusedBadges(worker, refunds, recordingLogger(), options)).toMatchObject({
        refunded: 0,
        refused: 1,
        failed: 2,
      });
      expect(tried.filter((id) => id === old)).toHaveLength(2);
      expect(tried.filter((id) => id === refused)).toHaveLength(2);
      const ids = [refused, old, recent, paid];
      const alerts = await Promise.all(ids.map((id) => watcher.jobFailed('badge.refund', id)));
      expect(alerts).toEqual([1, 1, 0, 0]);
    } finally {
      await watcher.remove();
    }
  });

  test('the placeholder refuses a transaction that did not succeed, and pretends nowhere else', async () => {
    await expect(
      port().refund({
        applicationId: crypto.randomUUID(),
        transactionId: crypto.randomUUID(),
        reason: 'badge_not_approved',
      }),
    ).rejects.toMatchObject({ code: 'unknown_transaction' });
    for (const appEnv of ['staging', 'production']) {
      await expect(
        placeholderBadgeRefunds(appEnv, worker).refund({
          applicationId: crypto.randomUUID(),
          transactionId: crypto.randomUUID(),
          reason: 'badge_not_approved',
        }),
      ).rejects.toMatchObject({ code: 'unavailable' });
    }
  });

  test('a stopping worker ends the run; the job logs its outcome; the batch is bounded', async () => {
    const user = await member();
    await application(user, await purchase(user));
    const aborted = new AbortController();
    aborted.abort();
    expect(
      (
        await refundRefusedBadges(worker, port(), recordingLogger(), {
          signal: aborted.signal,
          onlyUsers: [user],
        })
      ).stopped,
    ).toBe('aborted');
    expect(BADGE_REFUND_BATCH).toBeGreaterThan(0);
    const logger = recordingLogger();
    // Unscoped, as in production: the port refuses everything, so it changes nothing anywhere.
    const job = createBadgeRefund({ refunds: () => refusesAll });
    expect(job.name).toBe('badge.refund');
    await job.handle({}, { database: worker, logger });
    expect(logger.lines.at(-1)?.message).toBe('badge.refund finished');
    await job.handle({}, { database: worker, logger, signal: aborted.signal });
    expect(badgeRefundsFromProcess(worker).name).toBe('billing');
  });
});

/** A port that refunds nothing, so an unscoped run in the shared database writes nothing. */
const refusesAll: BadgeRefunds = {
  name: 'none',
  refund: () => Promise.reject(new BadgePaymentError('unavailable')),
};
