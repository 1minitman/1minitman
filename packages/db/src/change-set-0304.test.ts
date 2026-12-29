import { afterAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0304_inbound_webhook_hardening.sql (P-1038, TRX-814): the `webhooks.inbound`
// rate-limit policy (L1), the redirect batch hashes and claim_redirect_batch() that count a signed
// edge batch once (L4), take_trusted_reply() taking only correctly signed rows (L8), and a second
// run of the file changing nothing. Every probe that writes runs in a transaction rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0304_inbound_webhook_hardening.sql'),
  'utf8',
);

/** Thrown to roll a probe back: nothing it did is kept. */
class Rollback extends Error {}
const probe = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
  let result: T | undefined;
  await owner
    .begin(async (tx) => {
      result = await fn(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
};

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest();

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0304 · inbound webhook hardening (P-1038)', () => {
  test('L1: webhooks.inbound, 600 a minute per address, no lockout, active', async () => {
    const [row] = await owner<Record<string, unknown>[]>`
      SELECT scope, max_requests, window_seconds, lockout_seconds, algorithm, applies_to, is_active
        FROM rate_limit_policies WHERE key = 'webhooks.inbound'`;
    expect({ ...row }).toEqual({
      scope: 'ip',
      max_requests: 600,
      window_seconds: 60,
      lockout_seconds: null,
      algorithm: 'sliding_window',
      applies_to: 'POST /webhooks/*',
      is_active: true,
    });
  });

  test("L4: redirect_event_batches is out of every app login's reach; the claim is the member API's only", async () => {
    const [table] = await owner<Record<string, unknown>[]>`
      SELECT bool_or(has_table_privilege(r, 'redirect_event_batches',
                                         'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')) AS any_app
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker']) AS r
       WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)`;
    expect(table!.any_app).toBe(false);
    const sig = 'claim_redirect_batch(sha256_hash)';
    const [fn] = await owner<Record<string, unknown>[]>`
      SELECT p.prosecdef AS definer, p.proconfig::text AS config,
             has_function_privilege('app_api', ${sig}, 'EXECUTE') AS api,
             has_function_privilege('app_worker', ${sig}, 'EXECUTE') AS worker,
             has_function_privilege('app_admin_api', ${sig}, 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public
        FROM pg_proc p WHERE p.oid = ${sig}::regprocedure`;
    expect({ ...fn }).toEqual({
      definer: true,
      config: '{"search_path=public, pg_temp"}',
      api: true,
      worker: false,
      admin: false,
      public: false,
    });
    const [pk] = await owner<{ cols: string }[]>`
      SELECT string_agg(a.attname, ',') AS cols
        FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
       WHERE i.indrelid = 'redirect_event_batches'::regclass AND i.indisprimary`;
    expect(pk!.cols).toBe('batch_hash');
  });

  test('L4: a batch is claimed once; a hash older than 600 s is purged and the batch is new again', async () => {
    const seen = await probe(async (tx) => {
      const a = sha(`1800000000.${randomUUID()}`);
      const b = sha(`1800000000.${randomUUID()}`);
      const c = sha(`1800000000.${randomUUID()}`);
      await tx.unsafe('SET LOCAL ROLE app_api');
      const claim = async (hash: Buffer) =>
        (await tx<{ fresh: boolean }[]>`SELECT claim_redirect_batch(${hash}) AS fresh`)[0]!.fresh;
      const first = [await claim(a), await claim(a), await claim(b), await claim(c)];
      await tx.unsafe('RESET ROLE');
      // As if `a` was claimed 601 s ago and `b` 599 s ago.
      await tx`UPDATE redirect_event_batches SET seen_at = now() - interval '601 seconds'
                WHERE batch_hash = ${a}`;
      await tx`UPDATE redirect_event_batches SET seen_at = now() - interval '599 seconds'
                WHERE batch_hash = ${b}`;
      await tx.unsafe('SET LOCAL ROLE app_api');
      const later = [await claim(b), await claim(a)];
      await tx.unsafe('RESET ROLE');
      const direct = await tx
        .savepoint(async (sp) => {
          await sp.unsafe('SET LOCAL ROLE app_api');
          await sp`SELECT count(*) FROM redirect_event_batches`;
          return 'read';
        })
        .catch((error: { code?: string }) => error.code);
      return { first, later, direct };
    });
    expect(seen).toEqual({
      first: [true, false, true, true],
      later: [false, true],
      direct: '42501',
    });
  });

  test('L8: take_trusted_reply() never takes a row whose signature was not valid', async () => {
    const taken = await probe(async (tx) => {
      // The two oldest received Twilio replies of all: the unsigned one first.
      const [unsigned] = await tx<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload,
                                    status, received_at)
        VALUES ('twilio', ${`SMu${randomUUID()}`}, 'sms.inbound', false,
                '{"from": "+2348030000991", "reply": "stop"}'::jsonb, 'received',
                '2000-01-01T00:00:00Z')
        RETURNING id::text AS id`;
      const [signed] = await tx<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload,
                                    status, received_at)
        VALUES ('twilio', ${`SMs${randomUUID()}`}, 'sms.inbound', true,
                '{"from": "+2348030000992", "reply": "other"}'::jsonb, 'received',
                '2000-01-01T00:00:01Z')
        RETURNING id::text AS id`;
      const [step] = await tx<{ step: { event: string; outcome: string } | null }[]>`
        SELECT take_trusted_reply() AS step`;
      const states = await tx<{ id: string; status: string }[]>`
        SELECT id::text AS id, status FROM webhook_events
         WHERE id IN (${unsigned!.id}::uuid, ${signed!.id}::uuid)`;
      return {
        step: step!.step,
        unsigned: unsigned!.id,
        signed: signed!.id,
        states: Object.fromEntries(states.map((s) => [s.id, s.status])),
      };
    });
    expect(taken.step).toMatchObject({ event: taken.signed });
    expect(taken.states).toEqual({ [taken.unsigned]: 'received', [taken.signed]: 'processed' });
  });

  test('L8: take_trusted_reply() stays a worker-only definer', async () => {
    const [fn] = await owner<Record<string, unknown>[]>`
      SELECT p.prosecdef AS definer,
             has_function_privilege('app_worker', 'take_trusted_reply()', 'EXECUTE') AS worker,
             has_function_privilege('app_api', 'take_trusted_reply()', 'EXECUTE') AS api,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public
        FROM pg_proc p WHERE p.oid = 'take_trusted_reply()'::regprocedure`;
    expect({ ...fn }).toEqual({ definer: true, worker: true, api: false, public: false });
  });

  test('a second run of the file changes nothing', async () => {
    const snapshot = async (tx: postgres.TransactionSql) => {
      const [state] = await tx<Record<string, unknown>[]>`
        SELECT
          (SELECT to_jsonb(p) - 'updated_at' FROM rate_limit_policies p
            WHERE key = 'webhooks.inbound') AS policy,
          (SELECT count(*)::int FROM rate_limit_policies) AS policies,
          (SELECT md5(pg_get_functiondef('take_trusted_reply()'::regprocedure))) AS take_fn,
          (SELECT p.proacl::text FROM pg_proc p
            WHERE p.oid = 'take_trusted_reply()'::regprocedure) AS take_acl,
          (SELECT md5(pg_get_functiondef('claim_redirect_batch(sha256_hash)'::regprocedure)))
            AS claim_fn,
          (SELECT p.proacl::text FROM pg_proc p
            WHERE p.oid = 'claim_redirect_batch(sha256_hash)'::regprocedure) AS claim_acl,
          (SELECT c.relacl::text FROM pg_class c
            WHERE c.oid = 'redirect_event_batches'::regclass) AS table_acl,
          (SELECT count(*)::int FROM pg_indexes
            WHERE tablename = 'redirect_event_batches') AS indexes`;
      return { ...state };
    };
    const [before, after] = await probe(async (tx) => {
      // As an admin may have left it: the policy edited, then the file runs again.
      await tx`UPDATE rate_limit_policies SET max_requests = 900 WHERE key = 'webhooks.inbound'`;
      const first = await snapshot(tx);
      await tx.unsafe(MIGRATION);
      return [first, await snapshot(tx)];
    });
    expect(before.policy).toMatchObject({ max_requests: 900 });
    expect(after).toEqual(before);
  });
});
