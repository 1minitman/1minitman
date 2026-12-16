import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withAdminTx } from '../transactions';
import {
  BADGE_TRIGGER_SURFACES,
  badgeApplications,
  carrierChecks,
  livenessSessions,
  pendingActions,
  reverificationRequests,
  verificationRecords,
} from './index';

// MOD-06-DB-01 (P-0408): each MOD-06 model writes and reads its table on PostgreSQL 16, and every
// CHECK and unique index of those tables refuses what it should [1MM-STD-01 §3.3 Models], with
// migration 0059 (TRX-102; GAP-MOD06-01, GAP-MOD06-03). Every written row is rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('MOD-06 Drizzle models and rules on PostgreSQL', () => {
  let admin: Database;
  const run = crypto.randomUUID().slice(0, 8);

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  /** Runs `fn` in an admin transaction, rolls it back and returns what `fn` returned. */
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  /** The SQLSTATE `fn` fails with inside a savepoint, or 'ok' when it succeeds. */
  const outcome = async (tx: Tx, fn: (tx: Tx) => Promise<unknown>): Promise<string> => {
    try {
      await tx.transaction(async (inner) => {
        await fn(inner);
      });
      return 'ok';
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause;
      return cause?.code ?? (error as { code?: string }).code ?? String(error);
    }
  };

  let n = 0;
  const member = async (tx: Tx) => {
    n += 1;
    const [row] = (await tx.execute(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`badge.${run}.${n}@example.test`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    return row!.id;
  };
  const adminUser = async (tx: Tx) => {
    n += 1;
    const [row] = (await tx.execute(sql`
      INSERT INTO admin_users (email, full_name, display_name)
      VALUES (${`badge-admin.${run}.${n}@example.test`}, 'Badge Reviewer', 'Reviewer')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    return row!.id;
  };
  /** A succeeded $1.00 Black Badge purchase (`payment_transaction_id` references `transactions`). */
  const paidTransaction = async (tx: Tx) => {
    n += 1;
    const user = await member(tx);
    const [row] = (await tx.execute(sql`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                environment)
      SELECT ${user}::uuid, p.id, pr.id, 'flutterwave', ${`badge-${run}-${n}`},
             ${`badge-${run}-${n}`}, 'purchase', 'succeeded', 100, 'card', 'sandbox'
        FROM products p JOIN prices pr ON pr.product_id = p.id AND pr.provider = 'flutterwave'
       WHERE p.code = 'black_badge' ORDER BY pr.version DESC LIMIT 1
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    return row!.id;
  };

  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'db-tests',
    });
  });
  afterAll(() => admin.close());

  test('every model writes its table and reads it back', async () => {
    const read = await rolledBack(async (tx) => {
      const user = await member(tx);
      const reviewer = await adminUser(tx);
      const [application] = await tx
        .insert(badgeApplications)
        .values({ userId: user, triggerSurface: 'maybe_match', stepsDone: ['phone', 'consent'] })
        .returning();
      await tx.insert(pendingActions).values({ userId: user, kind: 'like', gate: 'black_badge' });
      await tx.insert(verificationRecords).values({
        userId: user,
        kind: 'liveness',
        vendor: 'aws_rekognition',
        result: 'pass',
        score: '0.9876',
        reasonCodes: ['ok'],
        badgeApplicationId: application!.id,
      });
      await tx.insert(livenessSessions).values({
        userId: user,
        vendor: 'aws_rekognition',
        vendorSessionId: `s-${run}`,
        attemptNo: 1,
        badgeApplicationId: application!.id,
      });
      const [phone] = (await tx.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country)
        VALUES (${user}::uuid, '+2348031234567', 'NG') RETURNING id::text AS id`)) as unknown as {
        id: string;
      }[];
      await tx.insert(carrierChecks).values({
        userId: user,
        phoneNumberId: phone!.id,
        vendor: 'test',
        trigger: 'manual',
        numberType: 'mobile',
        result: 'clear',
        nextCheckDueAt: new Date(Date.now() + 90 * 86_400_000),
      });
      await tx
        .insert(reverificationRequests)
        .values({ userId: user, requestedBy: reviewer, reasonCode: 'photo_mismatch' });
      return {
        application: (
          await tx.select().from(badgeApplications).where(eq(badgeApplications.userId, user))
        )[0],
        pending: (await tx.select().from(pendingActions).where(eq(pendingActions.userId, user)))[0],
        record: (
          await tx.select().from(verificationRecords).where(eq(verificationRecords.userId, user))
        )[0],
        session: (
          await tx.select().from(livenessSessions).where(eq(livenessSessions.userId, user))
        )[0],
        carrier: (await tx.select().from(carrierChecks).where(eq(carrierChecks.userId, user)))[0],
        request: (
          await tx
            .select()
            .from(reverificationRequests)
            .where(eq(reverificationRequests.userId, user))
        )[0],
      };
    });
    expect(read.application).toMatchObject({
      status: 'draft',
      currentStep: 'phone',
      stepsDone: ['phone', 'consent'],
      triggerSurface: 'maybe_match',
      autoDecided: false,
      isFraud: false,
    });
    expect(read.pending?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(read.record).toMatchObject({
      attemptNo: 1,
      result: 'pass',
      score: '0.9876',
      reasonCodes: ['ok'],
    });
    expect(read.session).toMatchObject({ status: 'pending', sentToManualReview: false });
    expect(read.session?.badgeApplicationId).toBe(read.application!.id);
    expect(read.carrier).toMatchObject({ result: 'clear', numberType: 'mobile' });
    expect(read.request).toMatchObject({ status: 'open', reasonCode: 'photo_mismatch' });
  });

  test('0059: every trigger surface is accepted, one not on the list is refused (GAP-MOD06-01)', async () => {
    const results = await rolledBack(async (tx) => {
      const out: Record<string, string> = {};
      for (const surface of [...BADGE_TRIGGER_SURFACES, 'nowhere']) {
        const user = await member(tx);
        out[surface] = await outcome(tx, (t) =>
          t.execute(sql`INSERT INTO badge_applications (user_id, trigger_surface)
                        VALUES (${user}::uuid, ${surface})`),
        );
      }
      return out;
    });
    for (const surface of BADGE_TRIGGER_SURFACES) expect(results[surface]).toBe('ok');
    expect(results.nowhere).toBe('23514');
  });

  test('0059: a liveness session links to its application, set null when the application goes (GAP-MOD06-03)', async () => {
    const after = await rolledBack(async (tx) => {
      const user = await member(tx);
      const [application] = await tx.insert(badgeApplications).values({ userId: user }).returning();
      await tx.insert(livenessSessions).values({
        userId: user,
        vendor: 'aws_rekognition',
        vendorSessionId: `link-${run}`,
        attemptNo: 2,
        badgeApplicationId: application!.id,
      });
      const wrong = await outcome(tx, (t) =>
        t.insert(livenessSessions).values({
          userId: user,
          vendor: 'aws_rekognition',
          vendorSessionId: `bad-${run}`,
          attemptNo: 1,
          badgeApplicationId: crypto.randomUUID(),
        }),
      );
      await tx.delete(badgeApplications).where(eq(badgeApplications.id, application!.id));
      const [session] = await tx
        .select()
        .from(livenessSessions)
        .where(eq(livenessSessions.userId, user));
      const [index] = (await tx.execute(sql`
        SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_liveness_application'`)) as unknown as {
        indexdef: string;
      }[];
      return { wrong, link: session?.badgeApplicationId, index: index?.indexdef };
    });
    expect(after.wrong).toBe('23503');
    expect(after.link).toBeNull();
    expect(after.index).toContain('(badge_application_id)');
  });

  test('badge_applications: one open application per member; a decided one does not count (uq_badge_open)', async () => {
    const results = await rolledBack(async (tx) => {
      const transaction = await paidTransaction(tx);
      const user = await member(tx);
      await tx.insert(badgeApplications).values({ userId: user });
      const second = await outcome(tx, (t) => t.insert(badgeApplications).values({ userId: user }));
      await tx
        .update(badgeApplications)
        .set({
          status: 'approved',
          submittedAt: new Date(),
          paymentTransactionId: transaction,
          decidedAt: new Date(),
        })
        .where(eq(badgeApplications.userId, user));
      const afterDecision = await outcome(tx, (t) =>
        t.insert(badgeApplications).values({ userId: user }),
      );
      return { second, afterDecision };
    });
    expect(results).toEqual({ second: '23505', afterDecision: 'ok' });
  });

  test('badge_applications: submitted needs a payment and a submit time; needs_fix needs a step and a reason; a decision needs its time', async () => {
    const results = await rolledBack(async (tx) => {
      const insert = (values: Partial<typeof badgeApplications.$inferInsert>) => async (t: Tx) => {
        const user = await member(t);
        await t.insert(badgeApplications).values({ userId: user, ...values });
      };
      const transaction = await paidTransaction(tx);
      const paid = { submittedAt: new Date(), paymentTransactionId: transaction };
      return {
        submittedNoTime: await outcome(tx, insert({ status: 'submitted' })),
        submittedNoPayment: await outcome(
          tx,
          insert({ status: 'submitted', submittedAt: new Date() }),
        ),
        submitted: await outcome(tx, insert({ status: 'submitted', ...paid })),
        needsFixNoStep: await outcome(
          tx,
          insert({
            status: 'needs_fix',
            ...paid,
            decisionReasonCode: 'blurry',
            memberMessageKey: 'badge.fix.photo',
          }),
        ),
        needsFixNoReason: await outcome(
          tx,
          insert({ status: 'needs_fix', ...paid, fixStep: 'photo' }),
        ),
        needsFix: await outcome(
          tx,
          insert({
            status: 'needs_fix',
            ...paid,
            fixStep: 'photo',
            decisionReasonCode: 'blurry',
            memberMessageKey: 'badge.fix.photo',
          }),
        ),
        approvedNoTime: await outcome(tx, insert({ status: 'approved', ...paid })),
        notApprovedNoMessage: await outcome(
          tx,
          insert({
            status: 'not_approved',
            ...paid,
            decidedAt: new Date(),
            decisionReasonCode: 'fake',
          }),
        ),
        riskTooHigh: await outcome(tx, insert({ riskScore: '1.5' })),
        noteTooLong: await outcome(tx, insert({ decisionNote: 'x'.repeat(2001) })),
      };
    });
    expect(results).toEqual({
      submittedNoTime: '23514',
      submittedNoPayment: '23514',
      submitted: 'ok',
      needsFixNoStep: '23514',
      needsFixNoReason: '23514',
      needsFix: 'ok',
      approvedNoTime: '23514',
      notApprovedNoMessage: '23514',
      riskTooHigh: '23514',
      noteTooLong: '23514',
    });
  });

  test('pending_actions: one open action per gate; kinds and gates are checked', async () => {
    const results = await rolledBack(async (tx) => {
      const user = await member(tx);
      await tx.insert(pendingActions).values({ userId: user, kind: 'like', gate: 'black_badge' });
      const sameGate = await outcome(tx, (t) =>
        t.insert(pendingActions).values({ userId: user, kind: 'somewhat', gate: 'black_badge' }),
      );
      const otherGate = await outcome(tx, (t) =>
        t.insert(pendingActions).values({ userId: user, kind: 'open_chat', gate: 'premium' }),
      );
      await tx
        .update(pendingActions)
        .set({ completedAt: new Date() })
        .where(sql`${pendingActions.userId} = ${user} AND ${pendingActions.gate} = 'black_badge'`);
      const afterDone = await outcome(tx, (t) =>
        t.insert(pendingActions).values({ userId: user, kind: 'like', gate: 'black_badge' }),
      );
      const badKind = await outcome(tx, (t) =>
        t.execute(
          sql`INSERT INTO pending_actions (user_id, kind, gate) VALUES (${user}::uuid, 'wave', 'gold')`,
        ),
      );
      const badGate = await outcome(tx, (t) =>
        t.execute(
          sql`INSERT INTO pending_actions (user_id, kind, gate) VALUES (${user}::uuid, 'like', 'platinum')`,
        ),
      );
      return { sameGate, otherGate, afterDone, badKind, badGate };
    });
    expect(results).toEqual({
      sameGate: '23505',
      otherGate: 'ok',
      afterDone: 'ok',
      badKind: '23514',
      badGate: '23514',
    });
  });

  test('verification_records and liveness_sessions: attempt bounds; one row per vendor session', async () => {
    const results = await rolledBack(async (tx) => {
      const user = await member(tx);
      const record = (attemptNo: number) => (t: Tx) =>
        t
          .insert(verificationRecords)
          .values({ userId: user, kind: 'phone', vendor: 'termii', result: 'pass', attemptNo });
      const session = (attemptNo: number, id: string) => (t: Tx) =>
        t
          .insert(livenessSessions)
          .values({ userId: user, vendor: 'aws_rekognition', vendorSessionId: id, attemptNo });
      return {
        record0: await outcome(tx, record(0)),
        record10: await outcome(tx, record(10)),
        record11: await outcome(tx, record(11)),
        session3: await outcome(tx, session(3, `a-${run}`)),
        session4: await outcome(tx, session(4, `b-${run}`)),
        duplicate: await outcome(tx, session(1, `a-${run}`)),
      };
    });
    expect(results).toEqual({
      record0: '23514',
      record10: 'ok',
      record11: '23514',
      session3: 'ok',
      session4: '23514',
      duplicate: '23505',
    });
  });

  test('carrier_checks: a 72 h hold needs its end; triggers are checked', async () => {
    const results = await rolledBack(async (tx) => {
      const user = await member(tx);
      const [phone] = (await tx.execute(sql`
        INSERT INTO phone_numbers (user_id, e164, country)
        VALUES (${user}::uuid, '+2348039876543', 'NG') RETURNING id::text AS id`)) as unknown as {
        id: string;
      }[];
      const check = (values: Partial<typeof carrierChecks.$inferInsert>) => (t: Tx) =>
        t.insert(carrierChecks).values({
          userId: user,
          phoneNumberId: phone!.id,
          vendor: 'test',
          trigger: 'gold_upgrade',
          result: 'clear',
          nextCheckDueAt: new Date(),
          ...values,
        });
      return {
        holdNoEnd: await outcome(tx, check({ result: 'hold_72h' })),
        hold: await outcome(
          tx,
          check({ result: 'hold_72h', holdUntil: new Date(Date.now() + 72 * 3_600_000) }),
        ),
        badTrigger: await outcome(tx, check({ trigger: 'whenever' as never })),
      };
    });
    expect(results).toEqual({ holdNoEnd: '23514', hold: 'ok', badTrigger: '23514' });
  });

  test('reverification_requests: one open per member; completed needs its application and time; cancelled its time; reason format', async () => {
    const results = await rolledBack(async (tx) => {
      const user = await member(tx);
      const reviewer = await adminUser(tx);
      const [application] = await tx.insert(badgeApplications).values({ userId: user }).returning();
      const request = (values: Partial<typeof reverificationRequests.$inferInsert>) => (t: Tx) =>
        t
          .insert(reverificationRequests)
          .values({ userId: user, requestedBy: reviewer, reasonCode: 'photo_mismatch', ...values });
      const first = await outcome(tx, request({}));
      const secondOpen = await outcome(tx, request({}));
      const completedNoApplication = await outcome(
        tx,
        request({ status: 'completed', completedAt: new Date() }),
      );
      const completed = await outcome(
        tx,
        request({
          status: 'completed',
          completedAt: new Date(),
          badgeApplicationId: application!.id,
        }),
      );
      const cancelledNoTime = await outcome(tx, request({ status: 'cancelled' }));
      const badReason = await outcome(
        tx,
        request({ status: 'cancelled', cancelledAt: new Date(), reasonCode: 'No!' }),
      );
      return { first, secondOpen, completedNoApplication, completed, cancelledNoTime, badReason };
    });
    expect(results).toEqual({
      first: 'ok',
      secondOpen: '23505',
      completedNoApplication: '23514',
      completed: 'ok',
      cancelledNoTime: '23514',
      badReason: '23514',
    });
  });
});
