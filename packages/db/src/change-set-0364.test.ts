import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';
import { VENDOR_TIMEOUTS } from './vendor-timeouts';

// Proves migration 0364_liveness_face_ref.sql and its roles.sql lines (P-1362, TRX-1137) on a real
// database: the member API keeps a passed AWS face check's sealed FaceId, or stamps the failure,
// only through the two definers and only for the member's own session; neither API role can read
// the sealed column; IndexFaces' timeout key is seeded as VENDOR_TIMEOUTS has it. Fixtures are
// written as the worker; member statements are rolled back and the members removed again.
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
/** One transaction as app_api with the member context set; always rolled back. */
const asMember = async <T>(memberId: string, run: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await api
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

/** The SQLSTATE a statement fails with in a savepoint, or 'ok'. */
const codeOf = async (tx: Tx, run: (inner: Tx) => PromiseLike<unknown>): Promise<string> => {
  try {
    await tx.savepoint(async (inner) => {
      await run(inner);
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const newMember = async () => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status)
    VALUES (${`p1362-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active') RETURNING id`;
  made.push(row!.id);
  return row!.id;
};
const newSession = async (user: string, status: 'pass' | 'review' | 'pending' = 'pass') => {
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, status, completed_at)
    VALUES (${user}, 'aws_rekognition', ${`p1362-${randomUUID()}`}, 1, ${status}::verification_result_t,
            ${status === 'pending' ? null : new Date()})
    RETURNING id`;
  return row!.id;
};
const sessionRow = async (id: string) =>
  (
    await worker<{ ref: Uint8Array | null; failed: boolean }[]>`
      SELECT vendor_face_ref_enc AS ref, face_index_failed_at IS NOT NULL AS failed
        FROM liveness_sessions WHERE id = ${id}`
  )[0]!;

let a: string;
let b: string;
beforeAll(async () => {
  if (!ready) return;
  a = await newMember();
  b = await newMember();
});
afterAll(async () => {
  if (ready && made.length > 0) {
    await worker`UPDATE users SET status = 'onboarding' WHERE id = ANY(${made})`;
    for (const id of made) await worker`SELECT purge_onboarding_user(${id})`;
  }
  await Promise.all([api.end(), worker.end(), owner.end()]);
}, 60_000);

describe.skipIf(!ready)('0364 · the kept FaceId of a passed face check', () => {
  test('the two definers: pinned search_path, PUBLIC revoked, app_api their only app caller', async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT p.proname AS name, p.prosecdef AS definer,
             'search_path=public, pg_temp' = ANY(p.proconfig) AS path,
             has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
             has_function_privilege('app_admin_api', p.oid, 'EXECUTE') AS admin,
             has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS "publicRole"
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('claim_liveness_face', 'record_liveness_face',
                           'record_liveness_face_failed', 'record_liveness_face_orphan')
       ORDER BY p.proname`;
    const expected = {
      definer: true,
      path: true,
      api: true,
      admin: false,
      worker: false,
      publicRole: false,
    };
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { name: 'claim_liveness_face', ...expected },
      { name: 'record_liveness_face', ...expected },
      { name: 'record_liveness_face_failed', ...expected },
      { name: 'record_liveness_face_orphan', ...expected },
    ]);
  });

  test("the sealed FaceId is kept once, for the member's own passed session only", async () => {
    const passed = await newSession(a);
    const review = await newSession(a, 'review');
    const others = await newSession(b);
    const ref = Buffer.from('sealed-face');
    const codes = await asMember(a, async (tx) => ({
      own: await codeOf(tx, (i) => i`SELECT record_liveness_face(${a}, ${passed}, ${ref})`),
      again: await codeOf(tx, (i) => i`SELECT record_liveness_face(${a}, ${passed}, ${ref})`),
      notPass: await codeOf(tx, (i) => i`SELECT record_liveness_face(${a}, ${review}, ${ref})`),
      empty: await codeOf(
        tx,
        (i) => i`SELECT record_liveness_face(${a}, ${passed}, ${Buffer.alloc(0)})`,
      ),
      someoneElse: await codeOf(tx, (i) => i`SELECT record_liveness_face(${a}, ${others}, ${ref})`),
      asOther: await codeOf(tx, (i) => i`SELECT record_liveness_face(${b}, ${others}, ${ref})`),
      direct: await codeOf(
        tx,
        (i) => i`UPDATE liveness_sessions SET vendor_face_ref_enc = ${ref} WHERE id = ${passed}`,
      ),
      read: await codeOf(
        tx,
        (i) => i`SELECT vendor_face_ref_enc FROM liveness_sessions WHERE id = ${passed}`,
      ),
      // Every other column stays readable to the member's own rows.
      readOthers: await codeOf(
        tx,
        (i) =>
          i`SELECT id, status, face_index_failed_at FROM liveness_sessions WHERE id = ${passed}`,
      ),
    }));
    expect(codes).toEqual({
      own: 'ok',
      again: '55000',
      notPass: '55000',
      empty: '22023',
      someoneElse: 'P0002',
      asOther: '42501',
      direct: '42501',
      read: '42501',
      readOthers: 'ok',
    });
  });

  test('a failure is stamped once, and then no FaceId can be kept', async () => {
    const session = await newSession(a);
    const before = await asMember(a, async (tx) => {
      await tx`SELECT record_liveness_face_failed(${a}, ${session})`;
      const [first] = await tx<{ at: Date }[]>`
        SELECT face_index_failed_at AS at FROM liveness_sessions WHERE id = ${session}`;
      await tx`SELECT record_liveness_face_failed(${a}, ${session})`;
      const [second] = await tx<{ at: Date }[]>`
        SELECT face_index_failed_at AS at FROM liveness_sessions WHERE id = ${session}`;
      const keep = await codeOf(
        tx,
        (i) => i`SELECT record_liveness_face(${a}, ${session}, ${Buffer.from('x')})`,
      );
      return { same: first!.at.getTime() === second!.at.getTime(), keep };
    });
    expect(before).toEqual({ same: true, keep: '55000' });
    // Rolled back: nothing stayed.
    expect(await sessionRow(session)).toEqual({ ref: null, failed: false });
  });

  test('one request claims a pending session at a time; a claim lapses after two minutes', async () => {
    const pending = await newSession(a, 'pending');
    const done = await newSession(a);
    const others = await newSession(b, 'pending');
    const seen = await asMember(a, async (tx) => {
      const claim = async (session: string) =>
        (await tx<{ ok: boolean }[]>`SELECT claim_liveness_face(${a}, ${session}) AS ok`)[0]!.ok;
      const first = await claim(pending);
      const second = await claim(pending);
      return {
        first,
        second,
        completed: await claim(done),
        someoneElse: await codeOf(tx, (i) => i`SELECT claim_liveness_face(${a}, ${others})`),
      };
    });
    expect(seen).toEqual({ first: true, second: false, completed: false, someoneElse: 'P0002' });
    // The lapse, as the worker could set it: an old claim is free again.
    await worker`UPDATE liveness_sessions SET face_index_claimed_at = now() - interval '3 minutes'
                  WHERE id = ${pending}`;
    const again = await asMember(
      a,
      async (tx) =>
        (await tx<{ ok: boolean }[]>`SELECT claim_liveness_face(${a}, ${pending}) AS ok`)[0]!.ok,
    );
    expect(again).toBe(true);
  });

  test('an orphan FaceId is recorded for the worker; a second, different one is refused', async () => {
    const session = await newSession(a);
    const codes = await asMember(a, async (tx) => ({
      first: await codeOf(
        tx,
        (i) => i`SELECT record_liveness_face_orphan(${a}, ${session}, 'f-1')`,
      ),
      same: await codeOf(tx, (i) => i`SELECT record_liveness_face_orphan(${a}, ${session}, 'f-1')`),
      other: await codeOf(
        tx,
        (i) => i`SELECT record_liveness_face_orphan(${a}, ${session}, 'f-2')`,
      ),
      empty: await codeOf(tx, (i) => i`SELECT record_liveness_face_orphan(${a}, ${session}, '')`),
      read: await codeOf(
        tx,
        (i) => i`SELECT orphan_face_id FROM liveness_sessions WHERE id = ${session}`,
      ),
    }));
    expect(codes).toEqual({
      first: 'ok',
      same: 'ok',
      other: '55000',
      empty: '22023',
      read: '42501',
    });
  });

  test('neither API role may read the sealed column or an orphan FaceId; the worker may', async () => {
    const [row] = await owner<Record<string, boolean>[]>`
      SELECT has_column_privilege('app_api', 'liveness_sessions', 'vendor_face_ref_enc', 'SELECT') AS api,
             has_column_privilege('app_admin_api', 'liveness_sessions', 'vendor_face_ref_enc', 'SELECT') AS admin,
             has_column_privilege('app_worker', 'liveness_sessions', 'vendor_face_ref_enc', 'SELECT') AS worker,
             has_column_privilege('app_admin_api', 'liveness_sessions', 'face_index_failed_at', 'SELECT') AS "adminStamp",
             has_column_privilege('app_api', 'liveness_sessions', 'vendor_session_id', 'SELECT') AS "apiOther",
             has_column_privilege('app_api', 'liveness_sessions', 'orphan_face_id', 'SELECT') AS "apiOrphan",
             has_column_privilege('app_admin_api', 'liveness_sessions', 'orphan_face_id', 'SELECT') AS "adminOrphan",
             has_column_privilege('app_api', 'liveness_sessions', 'face_index_claimed_at', 'SELECT') AS "apiClaim"`;
    expect({ ...row }).toEqual({
      api: false,
      admin: false,
      worker: true,
      adminStamp: true,
      apiOther: true,
      apiOrphan: false,
      adminOrphan: false,
      apiClaim: true,
    });
  });

  test("IndexFaces' timeout key: int ms, bounded, group vendors, not public, as coded", async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key
        FROM remote_config WHERE key = 'vendors.aws.index_faces_timeout_ms'`;
    const coded = VENDOR_TIMEOUTS['vendors.aws.index_faces_timeout_ms'];
    expect({ ...row }).toEqual({
      value: coded.fallback,
      value_type: 'int',
      is_public: false,
      min: coded.min,
      max: coded.max,
      unit: 'ms',
      group_key: 'vendors',
    });
  });
});
