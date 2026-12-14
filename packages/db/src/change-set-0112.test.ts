import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0112_age_check_member.sql and its grants in roles/roles.sql (MOD-09-API-05,
// P-0502, TRX-291) on a real database: `submit_age_check()` as the member API calls it (app_api,
// with the member's context), its refusals, where the case goes and the bell, and the member's
// own-row read of `age_verification_requests`. Every case runs in an owner transaction that is
// rolled back, so nothing stays.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;
/** A role key: lower-case letters and underscores only (`admin_roles.key` CHECK). */
const letters = (text: string) =>
  text.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a').replace(/[^a-z_]/g, 'x');

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, country) VALUES (${`agem.${run}.${n}@example.test`}, 'NG')
    RETURNING id::text AS id`;
  return row!.id;
};

/** An admin, active or not, holding `permission` (`cases.claim` by default) through a role when `claims`. */
const admin = async (
  tx: Tx,
  options: { claims?: boolean; status?: string; permission?: string } = {},
) => {
  n += 1;
  const [user] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
    VALUES (${`agea.${run}.${n}@1minit.com`}, 'Synthetic Reviewer', ${`R${n}`},
            ${options.status ?? 'active'}, 'synthetic-not-a-real-hash', now())
    RETURNING id::text AS id`;
  if (options.claims ?? true) {
    const [role] = await tx<{ id: string }[]>`
      INSERT INTO admin_roles (key, name, description)
      VALUES (${letters(`t_agec_${run}_${n}`)}, 'Test claim', 'P-0502 test role, cases.claim')
      RETURNING id::text AS id`;
    await tx`INSERT INTO admin_role_permissions (role_id, permission_key) VALUES (${role!.id}::uuid, ${options.permission ?? 'cases.claim'})`;
    await tx`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind) VALUES (${user!.id}::uuid, ${role!.id}::uuid, 'global')`;
  }
  return user!.id;
};

const evidence = async (tx: Tx, memberId: string, status = 'active', kind = 'evidence') => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                              moderation_status)
    VALUES (${memberId}::uuid, ${kind}::media_kind_t, ${`u/${memberId}/${crypto.randomUUID()}`},
            'image/jpeg', 10, ${status}::media_status_t,
            -- An active photo has passed its checks (media_assets CHECK); evidence keeps the defaults.
            ${kind === 'photo' ? 'match' : 'pending'}::face_match_t,
            ${kind === 'photo' ? 'approved' : 'pending'}::moderation_status_t)
    RETURNING id::text AS id`;
  return row!.id;
};

/** An open request about `memberId` on a report case (waiting for the member unless `caseStatus`), asked by `asker`. */
const openCheck = async (
  tx: Tx,
  memberId: string,
  asker: string | null,
  caseStatus = 'awaiting_member',
) => {
  const [kase] = await tx<{ id: string }[]>`
    INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country, status,
                                  sla_due_at)
    VALUES ('report', ${memberId}::uuid, 'reports', uuid_v7(), 'NG', ${caseStatus}::case_status_t,
            now() + interval '1 day')
    RETURNING id::text AS id`;
  const [request] = await tx<{ id: string }[]>`
    INSERT INTO age_verification_requests (user_id, case_id, status, requested_by, due_at)
    VALUES (${memberId}::uuid, ${kase!.id}::uuid, 'open', ${asker}::uuid, now() + interval '14 days')
    RETURNING id::text AS id`;
  return { caseId: kase!.id, requestId: request!.id };
};

/** `submit_age_check()` as the member API: app_api with `as` as the member; 'ok' or the code. */
const submitAs = async (tx: Tx, as: string, memberId: string, mediaId: string) => {
  await tx`SAVEPOINT s`;
  try {
    await tx`SELECT set_config('app.user_id', ${as}, true)`;
    await tx.unsafe('SET LOCAL ROLE app_api');
    await tx`SELECT * FROM submit_age_check(${memberId}::uuid, ${mediaId}::uuid, 'An ID was sent')`;
    await tx`RESET ROLE`;
    await tx`RELEASE SAVEPOINT s`;
    return 'ok';
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT s`;
    return (error as { code?: string }).code ?? 'error';
  }
};

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0112 · submit_age_check()', () => {
  test('a guarded definer with a pinned search path, callable by app_api, not by PUBLIC', async () => {
    const [fn] = await owner<Record<string, unknown>[]>`
      SELECT p.prosecdef AS definer, p.proconfig AS config,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api_execute
        FROM pg_proc p WHERE p.proname = 'submit_age_check'`;
    expect({ ...fn }).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      public_execute: false,
      api_execute: true,
    });
  });

  test('sent: the ID is recorded, the case goes back to the asker (active, cases.claim), the bell rings', async () => {
    const seen = await rolledBack(async (tx) => {
      const asker = await admin(tx);
      const subject = await member(tx);
      const media = await evidence(tx, subject);
      const { caseId, requestId } = await openCheck(tx, subject, asker);
      const outcome = await submitAs(tx, subject, subject, media);
      const [request] = await tx`
        SELECT media_id::text AS media, submitted_at IS NOT NULL AS sent
          FROM age_verification_requests WHERE id = ${requestId}::uuid`;
      const [kase] = await tx`
        SELECT status::text AS status, claimed_by::text AS claimed_by
          FROM moderation_cases WHERE id = ${caseId}::uuid`;
      const bells = await tx`
        SELECT type, title, link FROM admin_notifications WHERE admin_id = ${asker}::uuid`;
      return {
        outcome,
        request: { ...request },
        kase: { ...kase },
        bells: bells.map((row) => ({ ...row })),
        expected: { media, asker, caseId },
      };
    });
    expect(seen).toEqual({
      outcome: 'ok',
      request: { media: seen.expected.media, sent: true },
      kase: { status: 'claimed', claimed_by: seen.expected.asker },
      bells: [
        {
          type: 'case.age_check_submitted',
          title: 'An ID was sent',
          link: `/safety/cases/${seen.expected.caseId}`,
        },
      ],
      expected: seen.expected,
    });
  });

  test('an asker no longer active, or without cases.claim, gets the bell; the case goes to the queue', async () => {
    const seen = await rolledBack(async (tx) => {
      const results: unknown[] = [];
      for (const asker of [
        await admin(tx, { status: 'suspended' }),
        await admin(tx, { claims: false }),
        // A role, but another permission: holding a role is not holding cases.claim.
        await admin(tx, { permission: 'cases.read' }),
      ]) {
        const subject = await member(tx);
        const media = await evidence(tx, subject);
        const { caseId } = await openCheck(tx, subject, asker);
        await submitAs(tx, subject, subject, media);
        const [kase] = await tx`
          SELECT status::text AS status, claimed_by FROM moderation_cases WHERE id = ${caseId}::uuid`;
        const [bell] = await tx`
          SELECT count(*)::int AS n FROM admin_notifications WHERE admin_id = ${asker}::uuid`;
        results.push({ ...kase, bells: bell!.n });
      }
      return results;
    });
    expect(seen).toEqual([
      { status: 'queued', claimed_by: null, bells: 1 },
      { status: 'queued', claimed_by: null, bells: 1 },
      { status: 'queued', claimed_by: null, bells: 1 },
    ]);
  });

  test('a case no longer waiting for the member is left as it is; the ID is still recorded', async () => {
    const seen = await rolledBack(async (tx) => {
      const asker = await admin(tx);
      const subject = await member(tx);
      const media = await evidence(tx, subject);
      const { caseId, requestId } = await openCheck(tx, subject, asker, 'queued');
      const outcome = await submitAs(tx, subject, subject, media);
      const [kase] = await tx`
        SELECT status::text AS status, claimed_by FROM moderation_cases WHERE id = ${caseId}::uuid`;
      const [request] = await tx`
        SELECT submitted_at IS NOT NULL AS sent FROM age_verification_requests WHERE id = ${requestId}::uuid`;
      return { outcome, kase: { ...kase }, sent: request!.sent };
    });
    expect(seen).toEqual({
      outcome: 'ok',
      kase: { status: 'queued', claimed_by: null },
      sent: true,
    });
  });

  test('refused: deleted evidence (MP101); a newest request that is not open, also behind an older open one (MP103)', async () => {
    const seen = await rolledBack(async (tx) => {
      const asker = await admin(tx);
      const deletedOwner = await member(tx);
      const deleted = await evidence(tx, deletedOwner);
      await tx`UPDATE media_assets SET deleted_at = now() WHERE id = ${deleted}::uuid`;
      await openCheck(tx, deletedOwner, asker);
      const results = [await submitAs(tx, deletedOwner, deletedOwner, deleted)];
      for (const status of ['passed', 'failed', 'expired']) {
        const subject = await member(tx);
        const media = await evidence(tx, subject);
        const { requestId } = await openCheck(tx, subject, asker);
        await tx`UPDATE age_verification_requests SET created_at = now() - interval '2 days'
                  WHERE id = ${requestId}::uuid`;
        await tx`
          INSERT INTO age_verification_requests (user_id, status, decided_at, due_at)
          VALUES (${subject}::uuid, ${status}, now(), now() + interval '14 days')`;
        results.push(await submitAs(tx, subject, subject, media));
      }
      return results;
    });
    expect(seen).toEqual(['MP101', 'MP103', 'MP103', 'MP103']);
  });

  test('refusals: another member acting (42501), not their evidence (MP101), not processed (MP102), no open check (MP103), sent already (MP104)', async () => {
    const seen = await rolledBack(async (tx) => {
      const asker = await admin(tx);
      const subject = await member(tx);
      const other = await member(tx);
      const mine = await evidence(tx, subject);
      const theirs = await evidence(tx, other);
      const photo = await evidence(tx, subject, 'active', 'photo');
      const processing = await evidence(tx, subject, 'processing');
      const noRequest = await member(tx);
      const noRequestMedia = await evidence(tx, noRequest);
      await openCheck(tx, subject, asker);
      return [
        await submitAs(tx, other, subject, mine),
        await submitAs(tx, subject, subject, theirs),
        await submitAs(tx, subject, subject, photo),
        await submitAs(tx, subject, subject, processing),
        await submitAs(tx, noRequest, noRequest, noRequestMedia),
        await submitAs(tx, subject, subject, mine),
        await submitAs(tx, subject, subject, mine),
      ];
    });
    expect(seen).toEqual(['42501', 'MP101', 'MP101', 'MP102', 'MP103', 'ok', 'MP104']);
  });
});

describe.skipIf(!ready)('0112 · the member reads only their own age checks', () => {
  test('row-level security on; app_api reads its own rows, the member columns only, and writes none', async () => {
    const seen = await rolledBack(async (tx) => {
      const subject = await member(tx);
      const other = await member(tx);
      await openCheck(tx, subject, null);
      await openCheck(tx, other, null);
      await tx`SELECT set_config('app.user_id', ${subject}, true)`;
      await tx.unsafe('SET LOCAL ROLE app_api');
      const rows = await tx<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM age_verification_requests`;
      await tx`RESET ROLE`;
      const [rls] = await tx`
        SELECT relrowsecurity AS on FROM pg_class WHERE relname = 'age_verification_requests'`;
      const privileges = await tx<{ column: string; read: boolean }[]>`
        SELECT column_name AS column,
               has_column_privilege('app_api', 'age_verification_requests', column_name, 'SELECT') AS read
          FROM information_schema.columns
         WHERE table_name = 'age_verification_requests' ORDER BY column_name`;
      const [writes] = await tx`
        SELECT has_table_privilege('app_api', 'age_verification_requests', 'INSERT') AS ins,
               has_table_privilege('app_api', 'age_verification_requests', 'UPDATE') AS upd,
               has_table_privilege('app_api', 'age_verification_requests', 'DELETE') AS del`;
      return {
        own: rows.map((row) => row.user_id === subject),
        rls: rls!.on,
        readable: privileges.filter((row) => row.read).map((row) => row.column),
        writes: { ...writes },
      };
    });
    expect(seen).toEqual({
      own: [true],
      rls: true,
      readable: [
        'created_at',
        'due_at',
        'id',
        'member_message_key',
        'status',
        'submitted_at',
        'user_id',
      ],
      writes: { ins: false, upd: false, del: false },
    });
  });
});
