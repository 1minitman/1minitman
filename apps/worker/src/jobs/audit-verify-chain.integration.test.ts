import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { auditVerifyChain, CHAIN_BROKEN_TYPE, verifyChain } from './audit-verify-chain';

// audit.verify_chain on the local database, as app_worker (MOD-01-WRK-01, TRX-119). A clean chain
// verifies; a staged break is found at its row, opens one incident and raises chain.broken once;
// a walk stopped half-way is failed and keeps the rows it reached. The break is staged by the
// migration login with triggers off for its own session only, and undone before the next test.
// Every run, incident, notification and admin made here is removed afterwards; the audit rows
// stay (the log is append-only) and are left whole.
const ready = databaseTestsReady && Boolean(migrationUrl);
const ACTION = 'test.wrk.chain';

describe.skipIf(!ready)('audit.verify_chain', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const admin = crypto.randomUUID();
  const runs: string[] = [];
  const incidents: string[] = [];
  let staged: { chainSeq: string; reason: string; prevHash: Buffer };

  /** Rewrites the staged row with triggers off for this session only; no arguments restores it. */
  const tamper = async ({
    reason = staged.reason,
    prevHash = staged.prevHash,
  }: { reason?: string; prevHash?: Buffer } = {}) => {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE admin_audit_log SET reason = ${reason}, prev_hash = ${prevHash}
         WHERE chain_seq = ${staged.chainSeq}::bigint`;
    });
  };
  const verify = async (options: Parameters<typeof verifyChain>[1] = {}) => {
    const outcome = await verifyChain(worker, options);
    runs.push(outcome.runId);
    if (outcome.incidentId) incidents.push(outcome.incidentId);
    return outcome;
  };
  const runRow = (id: string) =>
    worker.sql<
      {
        result: string | null;
        finished_at: Date | null;
        rows_checked: string | null;
        last_chain_seq: string | null;
        first_bad_chain_seq: string | null;
        incident_id: string | null;
        run_by: string | null;
      }[]
    >`
      SELECT result, finished_at, rows_checked::text, last_chain_seq::text,
             first_bad_chain_seq::text, incident_id, run_by
        FROM admin_audit_chain_runs WHERE id = ${id}`;
  const bell = () =>
    worker.sql<{ type: string; priority: number; link: string; dedupe_key: string }[]>`
      SELECT type, priority, link, dedupe_key FROM admin_notifications
       WHERE admin_id = ${admin} AND type = ${CHAIN_BROKEN_TYPE}`;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await worker.sql`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${admin}, ${`wrk-${admin}@example.com`}, 'Test Admin', 'Tester', 'active',
              'not-a-real-hash')`;
    await worker.sql`
      INSERT INTO admin_user_roles (admin_id, role_id)
      SELECT ${admin}, id FROM admin_roles WHERE key = 'admin'`;
    for (const n of [1, 2, 3]) {
      await worker.sql`
        INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, reason)
        VALUES ('system', ${ACTION}, 'test', ${admin}, ${`row ${n}`})`;
    }
    const [middle] = await worker.sql<{ chain_seq: string; reason: string; prev_hash: Buffer }[]>`
      SELECT chain_seq::text AS chain_seq, reason, prev_hash FROM admin_audit_log
       WHERE action = ${ACTION} AND target_id = ${admin} AND reason = 'row 2'`;
    staged = { chainSeq: middle!.chain_seq, reason: middle!.reason, prevHash: middle!.prev_hash };
  });

  afterAll(async () => {
    if (staged) await tamper();
    await owner`DELETE FROM admin_audit_chain_runs WHERE id = ANY(${runs}::uuid[])`;
    await owner`DELETE FROM security_incidents WHERE id = ANY(${incidents}::uuid[])`;
    await worker.sql`DELETE FROM admin_notifications WHERE admin_id = ${admin}`;
    await worker.sql`DELETE FROM admin_user_roles WHERE admin_id = ${admin}`;
    // The admin stays referenced by nothing; the audit rows name it only as text.
    await worker.sql`DELETE FROM admin_users WHERE id = ${admin}`;
    await owner.end();
    await worker.close();
  });

  test('a clean chain verifies to its last row and records the last chain_seq', async () => {
    const outcome = await verify({ batchSize: 2 });
    expect(outcome.result).toBe('ok');
    expect(outcome.firstBad).toBeNull();
    expect(BigInt(outcome.lastChainSeq ?? '0')).toBeGreaterThanOrEqual(
      BigInt(staged.chainSeq) + 1n,
    );
    const [row] = await runRow(outcome.runId);
    expect(row).toMatchObject({
      result: 'ok',
      last_chain_seq: outcome.lastChainSeq,
      rows_checked: String(outcome.rowsChecked),
      first_bad_chain_seq: null,
      incident_id: null,
      run_by: null,
    });
    expect(row?.finished_at).not.toBeNull();
    expect(await bell()).toHaveLength(0);
  });

  test('a tampered row is found at its chain_seq, opens an incident and raises chain.broken', async () => {
    await tamper({ reason: 'rewritten after the fact' });
    const outcome = await verify();
    expect(outcome.result).toBe('broken');
    expect(outcome.firstBad?.chainSeq).toBe(staged.chainSeq);
    expect(outcome.lastChainSeq).toBe(staged.chainSeq);
    const [row] = await runRow(outcome.runId);
    expect(row).toMatchObject({ result: 'broken', first_bad_chain_seq: staged.chainSeq });
    expect(row?.incident_id).toBe(outcome.incidentId);
    const [incident] = await worker.sql<{ severity: number; category: string; status: string }[]>`
      SELECT severity, category, status FROM security_incidents WHERE id = ${outcome.incidentId}`;
    expect(incident).toEqual({ severity: 1, category: 'admin_access_abuse', status: 'open' });
    expect([...(await bell())]).toEqual([
      {
        type: CHAIN_BROKEN_TYPE,
        priority: 1,
        link: '/audit',
        dedupe_key: `${CHAIN_BROKEN_TYPE}:${staged.chainSeq}`,
      },
    ]);
  });

  test('the same break found again links the open incident and does not notify twice', async () => {
    const first = await runRow(runs.at(-1) ?? '');
    const outcome = await verify();
    expect(outcome.result).toBe('broken');
    expect(outcome.incidentId).toBe(first[0]?.incident_id ?? '');
    expect(await bell()).toHaveLength(1);
  });

  test('a row whose link to the row before was rewritten is found at that row', async () => {
    // The reason is as written, so only the link is wrong.
    await tamper({ prevHash: Buffer.alloc(32, 7) });
    const outcome = await verify();
    // The link is part of the hash too, so the row itself is the first bad one.
    expect(outcome.firstBad?.chainSeq).toBe(staged.chainSeq);
    await tamper();
    expect((await verify()).result).toBe('ok');
  });

  test('a walk stopped half-way is failed and keeps the last chain_seq it reached', async () => {
    let reads = 0;
    const signal = {
      get aborted() {
        reads += 1;
        return reads > 1;
      },
    } as AbortSignal;
    await expect(verify({ batchSize: 1, signal })).rejects.toThrow('stopped');
    const [row] = await worker.sql<{ id: string; result: string; last_chain_seq: string }[]>`
      SELECT id, result, last_chain_seq::text FROM admin_audit_chain_runs
       ORDER BY started_at DESC, id DESC LIMIT 1`;
    runs.push(row!.id);
    expect(row?.result).toBe('failed');
    expect(row?.last_chain_seq).not.toBeNull();
  });

  test('the job handler runs one verification and logs its result', async () => {
    const logger = recordingLogger();
    await auditVerifyChain.handle({}, { database: worker, logger });
    const line = logger.lines.find((entry) => entry.message === 'audit chain verified');
    expect(line?.fields?.result).toBe('ok');
    runs.push(String(line?.fields?.runId));
  });
});
