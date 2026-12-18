import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import { withMemberTx, type Tx as MemberTx } from './transactions';
import { databaseReady } from './test-env';
import {
  recordLivenessResult,
  recordVerification,
  requestLivenessManualReview,
  VerificationWriteRefused,
  verificationWriteRefusal,
} from './verification-writes';

// Proves migration 0088_verification_writes.sql and its roles.sql grants
// (MOD-06-DB-followup-verification-writes, P-0470, TRX-263, GAP-MOD06-28) on a real database: the
// three definer write paths with every refusal, the member API's direct writes taken away, the
// review deadline computed at submit from `badge.sla_hours`, and a new face-check session tied to
// the member's own application. Fixtures are written as the worker (BYPASSRLS); every row is
// synthetic, member statements are rolled back and the members are removed again.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);

type Tx = postgres.TransactionSql;
const made: string[] = [];

class Rollback extends Error {}
/** One transaction of `sql` with the member context set; always rolled back. */
const asMember = async <T>(
  memberId: string,
  run: (tx: Tx) => Promise<T>,
  sql: postgres.Sql = api,
): Promise<T> => {
  let value: T | undefined;
  await sql
    .begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

/** 'ok', or "SQLSTATE message" of the refusal; in a savepoint, so the transaction goes on. */
const attempt = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    return code ? `${code} ${message}` : String(error);
  }
};

/** The SQLSTATE only. */
const codeOf = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> =>
  (await attempt(tx, run)).split(' ')[0]!;

const newMember = async () => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status)
    VALUES (${`p0470-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active') RETURNING id`;
  made.push(row!.id);
  return row!.id;
};

const newApplication = async (user: string) => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO badge_applications (user_id, trigger_surface) VALUES (${user}, 'banner') RETURNING id`;
  return row!.id;
};

interface Session {
  id: string;
  ref: string;
}
const newSession = async (
  user: string,
  { attempt: attemptNo = 1, status = 'pending', review = false } = {},
): Promise<Session> => {
  const ref = `p0470-${randomUUID()}`;
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status, completed_at,
                                   sent_to_manual_review)
    VALUES (${user}, 'test', ${ref}, ${attemptNo}, ${status}::verification_result_t,
            ${status === 'pending' ? null : new Date()}, ${review})
    RETURNING id`;
  return { id: row!.id, ref };
};

/** A succeeded Black Badge purchase of `user`, as the sandbox payment writes one. */
const purchase = async (user: string) => {
  const key = `p0470:${randomUUID()}`;
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                              idempotency_key, kind, status, amount_usd_cents, payment_method, environment)
    SELECT ${user}, pr.product_id, pr.id, pr.provider, ${key}, ${key}, 'purchase', 'succeeded',
           pr.amount_usd_cents, 'store', 'sandbox'
      FROM prices pr JOIN products p ON p.id = pr.product_id
     WHERE p.code = 'black_badge' AND pr.provider = 'app_store'
     ORDER BY pr.version DESC LIMIT 1
    RETURNING id`;
  return row!.id;
};

let a: string; // the acting member
let b: string; // another member
let appA: string;
let appB: string;
let member: Database;

beforeAll(async () => {
  if (!ready) return;
  a = await newMember();
  b = await newMember();
  appA = await newApplication(a);
  appB = await newApplication(b);
  member = createDatabase({ url: urls.api ?? '', surface: 'member', appEnv: 'local', max: 1 });
}, 60_000);

afterAll(async () => {
  if (ready && made.length > 0) {
    await worker`DELETE FROM transactions WHERE user_id = ANY(${made})`;
    await worker`UPDATE users SET status = 'onboarding' WHERE id = ANY(${made})`;
    for (const id of made) await worker`SELECT purge_onboarding_user(${id})`;
  }
  await Promise.all([api.end(), worker.end(), owner.end(), member?.close()]);
}, 60_000);

describe.skipIf(!ready)('0088 · the definers', () => {
  test('each is SECURITY DEFINER with a pinned search_path, runnable by app_api alone', async () => {
    const seen = await owner<
      {
        name: string;
        definer: boolean;
        path: boolean;
        api: boolean;
        worker: boolean;
        admin: boolean;
        publicRole: boolean;
      }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer,
             'search_path=public, pg_temp' = ANY(p.proconfig) AS path,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS "publicRole"
        FROM pg_proc p
       WHERE p.proname IN ('record_liveness_result', 'request_liveness_manual_review', 'record_verification')
       ORDER BY p.proname`;
    const expected = {
      definer: true,
      path: true,
      api: true,
      worker: false,
      admin: false,
      publicRole: false,
    };
    expect([...seen]).toEqual([
      { name: 'record_liveness_result', ...expected },
      { name: 'record_verification', ...expected },
      { name: 'request_liveness_manual_review', ...expected },
    ]);
  });
});

describe.skipIf(!ready)('0088 · record_liveness_result()', () => {
  test('records the result of the member’s own pending session once, with its completion time', async () => {
    const open = await newSession(a);
    const seen = await asMember(a, async (tx) => {
      const first = await attempt(
        tx,
        (i) => i`SELECT record_liveness_result(${a}, ${open.id}, 'pass')`,
      );
      const [row] = await tx<{ status: string; done: boolean }[]>`
        SELECT status::text AS status, completed_at = now() AS done FROM liveness_sessions WHERE id = ${open.id}`;
      const second = await attempt(
        tx,
        (i) => i`SELECT record_liveness_result(${a}, ${open.id}, 'fail')`,
      );
      return { first, row, second };
    });
    expect(seen).toEqual({
      first: 'ok',
      row: { status: 'pass', done: true },
      second: '55000 face check result already recorded',
    });
  });

  test('another member’s session, a missing one, a non-result, a mismatched actor and no context are refused', async () => {
    const mine = await newSession(a);
    const theirs = await newSession(b);
    const seen = await asMember(a, async (tx) => ({
      other: await attempt(tx, (i) => i`SELECT record_liveness_result(${a}, ${theirs.id}, 'pass')`),
      missing: await attempt(
        tx,
        (i) => i`SELECT record_liveness_result(${a}, ${randomUUID()}, 'pass')`,
      ),
      pending: await attempt(
        tx,
        (i) => i`SELECT record_liveness_result(${a}, ${mine.id}, 'pending')`,
      ),
      expired: await attempt(
        tx,
        (i) => i`SELECT record_liveness_result(${a}, ${mine.id}, 'expired')`,
      ),
      none: await attempt(tx, (i) => i`SELECT record_liveness_result(${a}, ${mine.id}, NULL)`),
      mismatch: await attempt(
        tx,
        (i) => i`SELECT record_liveness_result(${b}, ${theirs.id}, 'pass')`,
      ),
      review: await attempt(
        tx,
        (i) => i`SELECT record_liveness_result(${a}, ${mine.id}, 'review')`,
      ),
    }));
    const noContext = await api
      .begin((tx) => attempt(tx, (i) => i`SELECT record_liveness_result(${a}, ${mine.id}, 'pass')`))
      .catch(String);
    const asWorker = await worker
      .begin((tx) => codeOf(tx, (i) => i`SELECT record_liveness_result(${a}, ${mine.id}, 'pass')`))
      .catch(String);
    const [after] = await worker<{ status: string }[]>`
      SELECT status::text AS status FROM liveness_sessions WHERE id = ${theirs.id}`;
    expect({ ...seen, noContext, asWorker, theirs: after!.status }).toEqual({
      other: 'P0002 face check session not found',
      missing: 'P0002 face check session not found',
      pending: '22023 face check result must be pass, fail or review',
      expired: '22023 face check result must be pass, fail or review',
      none: '22023 face check result must be pass, fail or review',
      mismatch: '42501 actor mismatch',
      review: 'ok',
      noContext: '42501 member context required',
      asWorker: '42501',
      theirs: 'pending',
    });
  });
});

describe.skipIf(!ready)('0088 · request_liveness_manual_review()', () => {
  test('sends the member’s own session to manual review; a repeat changes nothing; others are refused', async () => {
    const mine = await newSession(a, { status: 'fail', attempt: 3 });
    const theirs = await newSession(b);
    const seen = await asMember(a, async (tx) => {
      const first = await attempt(
        tx,
        (i) => i`SELECT request_liveness_manual_review(${a}, ${mine.id})`,
      );
      const repeat = await attempt(
        tx,
        (i) => i`SELECT request_liveness_manual_review(${a}, ${mine.id})`,
      );
      const [row] = await tx<{ review: boolean; status: string }[]>`
        SELECT sent_to_manual_review AS review, status::text AS status
          FROM liveness_sessions WHERE id = ${mine.id}`;
      return {
        first,
        repeat,
        row,
        other: await attempt(
          tx,
          (i) => i`SELECT request_liveness_manual_review(${a}, ${theirs.id})`,
        ),
        mismatch: await attempt(
          tx,
          (i) => i`SELECT request_liveness_manual_review(${b}, ${theirs.id})`,
        ),
      };
    });
    const noContext = await api
      .begin((tx) => attempt(tx, (i) => i`SELECT request_liveness_manual_review(${a}, ${mine.id})`))
      .catch(String);
    expect({ ...seen, noContext }).toEqual({
      first: 'ok',
      repeat: 'ok',
      row: { review: true, status: 'fail' },
      other: 'P0002 face check session not found',
      mismatch: '42501 actor mismatch',
      noContext: '42501 member context required',
    });
  });
});

describe.skipIf(!ready)('0088 · record_verification()', () => {
  test('the phone step’s row, with or without the member’s own application', async () => {
    const seen = await asMember(a, async (tx) => {
      const [withApp] = await tx<{ id: string }[]>`
        SELECT record_verification(${a}, 'phone', 'otp', NULL, NULL, 'pass', NULL, ${appA}) AS id`;
      await tx`SELECT record_verification(${a}, 'phone', 'otp', NULL, NULL, 'pass', NULL, NULL)`;
      const rows = await tx<Record<string, unknown>[]>`
        SELECT user_id::text AS user_id, kind::text AS kind, vendor, vendor_ref, attempt_no, result::text AS result,
               score, badge_application_id::text AS application, reason_codes, expires_at
          FROM verification_records WHERE user_id = ${a} ORDER BY badge_application_id NULLS LAST`;
      return { returned: rows.length === 2 && typeof withApp!.id === 'string', rows: [...rows] };
    });
    const row = {
      user_id: a,
      kind: 'phone',
      vendor: 'otp',
      vendor_ref: null,
      attempt_no: 1,
      result: 'pass',
      score: null,
      reason_codes: [],
      expires_at: null,
    };
    expect(seen).toEqual({
      returned: true,
      rows: [
        { ...row, application: appA },
        { ...row, application: null },
      ],
    });
  });

  test('the face check’s rows match the member’s own session', async () => {
    const passed = await newSession(a, { status: 'pass', attempt: 2 });
    const open = await newSession(a, { attempt: 3 });
    const sent = await newSession(a, { status: 'fail', attempt: 3, review: true });
    const theirs = await newSession(b, { status: 'pass' });
    const seen = await asMember(a, async (tx) => ({
      liveness: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'liveness', 'test', ${passed.ref}, 2, 'pass', 0.97, ${appA})`,
      ),
      stillPending: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'liveness', 'test', ${open.ref}, 3, 'pending', NULL, ${appA})`,
      ),
      otherResult: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'liveness', 'test', ${passed.ref}, 2, 'fail', 0.1, ${appA})`,
      ),
      otherAttempt: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'liveness', 'test', ${passed.ref}, 1, 'pass', 0.97, ${appA})`,
      ),
      otherVendor: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'liveness', 'other', ${passed.ref}, 2, 'pass', 0.97, ${appA})`,
      ),
      noRef: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'liveness', 'test', NULL, 2, 'pass', 0.97, ${appA})`,
      ),
      othersSession: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'liveness', 'test', ${theirs.ref}, 1, 'pass', 0.97, NULL)`,
      ),
      review: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'manual_review', 'test', ${sent.ref}, 3, 'pending', NULL, ${appA})`,
      ),
      reviewNotSent: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'manual_review', 'test', ${open.ref}, 3, 'pending', NULL, ${appA})`,
      ),
      reviewWithResult: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'manual_review', 'test', ${sent.ref}, 3, 'pass', NULL, ${appA})`,
      ),
      stored: [
        ...(await tx<{ kind: string; score: string | null }[]>`
        SELECT kind::text AS kind, score::text AS score FROM verification_records
         WHERE user_id = ${a} AND kind <> 'phone' ORDER BY kind`),
      ],
    }));
    const mismatch = '23514 verification record does not match the face check session';
    expect(seen).toEqual({
      liveness: 'ok',
      stillPending: mismatch,
      otherResult: mismatch,
      otherAttempt: mismatch,
      otherVendor: mismatch,
      noRef: mismatch,
      othersSession: mismatch,
      review: 'ok',
      reviewNotSent: mismatch,
      reviewWithResult: mismatch,
      stored: [
        { kind: 'liveness', score: '0.9700' },
        { kind: 'manual_review', score: null },
      ],
    });
  });

  test('another member’s application, a kind the member API never records, a mismatched actor and no context are refused', async () => {
    const seen = await asMember(a, async (tx) => ({
      othersApp: await attempt(
        tx,
        (i) => i`SELECT record_verification(${a}, 'phone', 'otp', NULL, 1, 'pass', NULL, ${appB})`,
      ),
      missingApp: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'phone', 'otp', NULL, 1, 'pass', NULL, ${randomUUID()})`,
      ),
      email: await attempt(
        tx,
        (i) => i`SELECT record_verification(${a}, 'email', 'otp', NULL, 1, 'pass', NULL, NULL)`,
      ),
      faceMatch: await attempt(
        tx,
        (i) =>
          i`SELECT record_verification(${a}, 'face_match', 'test', NULL, 1, 'pass', NULL, NULL)`,
      ),
      carrier: await attempt(
        tx,
        (i) => i`SELECT record_verification(${a}, 'carrier', 'test', NULL, 1, 'pass', NULL, NULL)`,
      ),
      mismatch: await attempt(
        tx,
        (i) => i`SELECT record_verification(${b}, 'phone', 'otp', NULL, 1, 'pass', NULL, ${appB})`,
      ),
    }));
    const noContext = await api
      .begin((tx) =>
        attempt(
          tx,
          (i) => i`SELECT record_verification(${a}, 'phone', 'otp', NULL, 1, 'pass', NULL, NULL)`,
        ),
      )
      .catch(String);
    const [others] = await worker<{ n: number }[]>`
      SELECT count(*)::int AS n FROM verification_records WHERE user_id = ${b}`;
    expect({ ...seen, noContext, others: others!.n }).toEqual({
      othersApp: '23503 badge application not found',
      missingApp: '23503 badge application not found',
      email: '0A000 verification kind not recorded by the member API',
      faceMatch: '0A000 verification kind not recorded by the member API',
      carrier: '0A000 verification kind not recorded by the member API',
      mismatch: '42501 actor mismatch',
      noContext: '42501 member context required',
      others: 0,
    });
  });
});

describe.skipIf(!ready)('0088 · the member API’s direct writes', () => {
  test('results, manual review and records are no longer written directly (42501)', async () => {
    const open = await newSession(a);
    const seen = await asMember(a, async (tx) => ({
      status: await codeOf(
        tx,
        (i) =>
          i`UPDATE liveness_sessions SET status = 'pass', completed_at = now() WHERE id = ${open.id}`,
      ),
      completedAt: await codeOf(
        tx,
        (i) => i`UPDATE liveness_sessions SET completed_at = now() WHERE id = ${open.id}`,
      ),
      review: await codeOf(
        tx,
        (i) => i`UPDATE liveness_sessions SET sent_to_manual_review = true WHERE id = ${open.id}`,
      ),
      // A row lock needs UPDATE: the store serialises with an advisory lock instead.
      lock: await codeOf(
        tx,
        (i) => i`SELECT id FROM liveness_sessions WHERE id = ${open.id} FOR UPDATE`,
      ),
      read: await attempt(tx, (i) => i`SELECT id FROM liveness_sessions WHERE id = ${open.id}`),
      record: await codeOf(
        tx,
        (i) => i`
        INSERT INTO verification_records (user_id, kind, vendor, result, badge_application_id)
        VALUES (${a}, 'phone', 'otp', 'pass', ${appA})`,
      ),
      startDone: await codeOf(
        tx,
        (i) => i`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, completed_at)
        VALUES (${a}, 'test', ${`p0470-${randomUUID()}`}, 1, now())`,
      ),
      startInReview: await codeOf(
        tx,
        (i) => i`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, sent_to_manual_review)
        VALUES (${a}, 'test', ${`p0470-${randomUUID()}`}, 1, true)`,
      ),
      start: await attempt(
        tx,
        (i) => i`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, badge_application_id)
        VALUES (${a}, 'test', ${`p0470-${randomUUID()}`}, 1, ${appA})`,
      ),
    }));
    expect(seen).toEqual({
      status: '42501',
      completedAt: '42501',
      review: '42501',
      lock: '42501',
      read: 'ok',
      record: '42501',
      startDone: '42501',
      startInReview: '42501',
      start: 'ok',
    });
  });
});

describe.skipIf(!ready)('0088 · a new face-check session’s application', () => {
  test('names no application or the member’s own', async () => {
    const insert = (tx: Tx, application: string | null) =>
      attempt(
        tx,
        (i) => i`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, badge_application_id)
        VALUES (${a}, 'test', ${`p0470-${randomUUID()}`}, 1, ${application})`,
      );
    const seen = await asMember(a, async (tx) => ({
      none: await insert(tx, null),
      own: await insert(tx, appA),
      others: (await insert(tx, appB)).split(' ')[0],
    }));
    expect(seen).toEqual({ none: 'ok', own: 'ok', others: '42501' });
  });

  test('another member’s application stays refused even where the member could read it', async () => {
    // badge_applications' own read policy already hides b's application from a; a wider read
    // policy, added and rolled back in an owner transaction, shows the session policy's own check.
    let seen: { own: string; others: string } | undefined;
    await owner
      .begin(async (tx) => {
        await tx`CREATE POLICY p0470_test_read_all ON badge_applications FOR SELECT USING (true)`;
        await tx`SET LOCAL ROLE app_api`;
        await tx`SELECT set_config('app.user_id', ${a}, true)`;
        const insert = (application: string) =>
          codeOf(
            tx,
            (i) => i`
            INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, badge_application_id)
            VALUES (${a}, 'test', ${`p0470-${randomUUID()}`}, 1, ${application})`,
          );
        const visible = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM badge_applications WHERE id = ${appB}`;
        expect(visible[0]!.n).toBe(1);
        seen = { own: await insert(appA), others: await insert(appB) };
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    expect(seen).toEqual({ own: 'ok', others: '42501' });
  });
});

describe.skipIf(!ready)('0088 · the review deadline', () => {
  const submit = (tx: Tx, application: string, paid: string) =>
    tx<{ due: boolean; hours: string }[]>`
      UPDATE badge_applications SET status = 'submitted', submitted_at = now(),
             payment_transaction_id = ${paid}, current_step = 'pay', updated_at = now()
       WHERE id = ${application}
      RETURNING extract(epoch FROM sla_due_at - now()) / 3600 AS hours, true AS due`;

  test('a member’s submit gets now() + badge.sla_hours (seeded 24); the member never writes it', async () => {
    const paid = await purchase(a);
    const seen = await asMember(a, async (tx) => {
      const before = await tx<{ sla: string | null }[]>`
        SELECT sla_due_at::text AS sla FROM badge_applications WHERE id = ${appA}`;
      const direct = await codeOf(
        tx,
        (i) => i`UPDATE badge_applications SET sla_due_at = now() WHERE id = ${appA}`,
      );
      const withSubmit = await codeOf(
        tx,
        (i) => i`
        UPDATE badge_applications SET status = 'submitted', submitted_at = now(), sla_due_at = now(),
               payment_transaction_id = ${paid} WHERE id = ${appA}`,
      );
      const [row] = await submit(tx, appA, paid);
      return { before: before[0]!.sla, direct, withSubmit, hours: Number(row!.hours) };
    });
    expect(seen).toEqual({ before: null, direct: '42501', withSubmit: '42501', hours: 24 });
  });

  test('the key’s value is read at submit; a value that is not a whole number ≥ 1 counts as 24', async () => {
    const paid = await purchase(a);
    // The owner with the member context set: the trigger's member path, the key changed in the same
    // rolled-back transaction (only the owner changes config, migration 0095).
    const withKey = (value: string) =>
      asMember(
        a,
        async (tx) => {
          await tx`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = 'badge.sla_hours'`;
          const [row] = await submit(tx, appA, paid);
          return Number(row!.hours);
        },
        owner,
      );
    const seen = {
      seven: await withKey('7'),
      fraction: await withKey('1.5'),
      zero: await withKey('0'),
      text: await withKey('"12"'),
    };
    const [key] = await worker<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = 'badge.sla_hours'`;
    expect({ ...seen, key: key!.value }).toEqual({
      seven: 7,
      fraction: 24,
      zero: 24,
      text: 24,
      key: 24,
    });
  });

  test('a needs-fix resubmit gets a new deadline; a submit without a member context keeps one it sets', async () => {
    const paid = await purchase(a);
    await worker`
      UPDATE badge_applications
         SET status = 'needs_fix', submitted_at = now(), payment_transaction_id = ${paid}, fix_step = 'about',
             decision_reason_code = 'test', member_message_key = 'test', decided_at = now(),
             sla_due_at = now() - interval '3 days'
       WHERE id = ${appA}`;
    try {
      const resubmit = await asMember(a, async (tx) => {
        const [row] = await tx<{ hours: string }[]>`
          UPDATE badge_applications SET status = 'submitted', current_step = 'pay' WHERE id = ${appA}
          RETURNING extract(epoch FROM sla_due_at - now()) / 3600 AS hours`;
        return Number(row!.hours);
      });
      const trusted = await worker.begin(async (tx) => {
        const [kept] = await tx<{ hours: string }[]>`
          UPDATE badge_applications SET status = 'submitted', sla_due_at = now() + interval '2 hours'
           WHERE id = ${appA}
          RETURNING extract(epoch FROM sla_due_at - now()) / 3600 AS hours`;
        await tx`UPDATE badge_applications SET status = 'needs_fix' WHERE id = ${appA}`;
        const [computed] = await tx<{ hours: string }[]>`
          UPDATE badge_applications SET status = 'submitted' WHERE id = ${appA}
          RETURNING extract(epoch FROM sla_due_at - now()) / 3600 AS hours`;
        return { kept: Number(kept!.hours), computed: Number(computed!.hours) };
      });
      expect({ resubmit, ...trusted }).toEqual({ resubmit: 24, kept: 2, computed: 24 });
    } finally {
      await worker`
        UPDATE badge_applications
           SET status = 'draft', submitted_at = NULL, payment_transaction_id = NULL, fix_step = NULL,
               decision_reason_code = NULL, member_message_key = NULL, decided_at = NULL, sla_due_at = NULL
         WHERE id = ${appA}`;
    }
  });
});

describe.skipIf(!ready)('0088 · the typed wrappers', () => {
  test('recordLivenessResult, requestLivenessManualReview and recordVerification in a member transaction', async () => {
    const s = await newSession(a, { attempt: 2 });
    const id = await withMemberTx(member, a, async (tx) => {
      await recordLivenessResult(tx, a, s.id, 'review');
      await requestLivenessManualReview(tx, a, s.id);
      await recordVerification(tx, a, {
        kind: 'liveness',
        vendor: 'test',
        vendorRef: s.ref,
        attemptNo: 2,
        result: 'review',
        score: 0.5,
        applicationId: appA,
      });
      return recordVerification(tx, a, {
        kind: 'manual_review',
        vendor: 'test',
        vendorRef: s.ref,
        attemptNo: 2,
        result: 'pending',
        applicationId: null,
      });
    });
    const [session] = await worker<{ status: string; review: boolean }[]>`
      SELECT status::text AS status, sent_to_manual_review AS review FROM liveness_sessions WHERE id = ${s.id}`;
    const [record] = await worker<{ kind: string; attempt_no: number }[]>`
      SELECT kind::text AS kind, attempt_no FROM verification_records WHERE id = ${id}`;
    expect({ session, record }).toEqual({
      session: { status: 'review', review: true },
      record: { kind: 'manual_review', attempt_no: 2 },
    });
  });

  test('each refusal comes back typed', async () => {
    const done = await newSession(a, { status: 'pass' });
    const theirs = await newSession(b);
    const refusal = async (run: (tx: MemberTx) => Promise<unknown>) => {
      try {
        await withMemberTx(member, a, run);
        return 'ok';
      } catch (error) {
        return error instanceof VerificationWriteRefused ? error.refusal : String(error);
      }
    };
    const phone = { kind: 'phone', vendor: 'otp', vendorRef: null, result: 'pass' } as const;
    const seen = {
      again: await refusal((tx) => recordLivenessResult(tx, a, done.id, 'fail')),
      others: await refusal((tx) => requestLivenessManualReview(tx, a, theirs.id)),
      notAResult: await refusal((tx) =>
        recordLivenessResult(tx, a, done.id, 'pending' as unknown as 'pass'),
      ),
      kind: await refusal((tx) =>
        recordVerification(tx, a, { ...phone, kind: 'email' as 'phone', applicationId: null }),
      ),
      app: await refusal((tx) => recordVerification(tx, a, { ...phone, applicationId: appB })),
      session: await refusal((tx) =>
        recordVerification(tx, a, {
          kind: 'liveness',
          vendor: 'test',
          vendorRef: theirs.ref,
          result: 'pass',
          applicationId: null,
        }),
      ),
      actor: await refusal((tx) => recordVerification(tx, b, { ...phone, applicationId: null })),
    };
    let noContext = 'ok';
    try {
      await api.begin((tx) => tx`SELECT request_liveness_manual_review(${a}, ${done.id})`);
    } catch (error) {
      noContext = verificationWriteRefusal(error) ?? 'untyped';
    }
    expect({ ...seen, noContext }).toEqual({
      again: 'result_already_recorded',
      others: 'session_not_found',
      notAResult: 'invalid_result',
      kind: 'kind_not_recorded',
      app: 'application_not_found',
      session: 'session_mismatch',
      actor: 'actor_mismatch',
      noContext: 'member_context_required',
    });
  });

  test('verificationWriteRefusal() answers null for any other error', () => {
    expect([
      verificationWriteRefusal(new Error('x')),
      verificationWriteRefusal({ code: '42501', message: 'permission denied for table x' }),
      verificationWriteRefusal({ code: '40001', message: 'serialization failure' }),
      verificationWriteRefusal({ cause: { code: '55000', message: 'any' } }),
      verificationWriteRefusal(null),
    ]).toEqual([null, null, null, 'result_already_recorded', null]);
  });

  test('another error passes through unchanged', async () => {
    const error = await withMemberTx(member, a, (tx) =>
      recordLivenessResult(tx, a, 'not-a-uuid', 'pass'),
    ).catch((e: unknown) => e);
    expect(error instanceof VerificationWriteRefused).toBe(false);
    expect(verificationWriteRefusal(error)).toBeNull();
  });
});
