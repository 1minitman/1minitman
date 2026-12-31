import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  locking,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { queuePolicy } from '../platform/runner';
import { recordingLogger } from '../platform/test-support';
import {
  auditVerifyChain,
  CHAIN_BROKEN_TYPE,
  verifyChain,
  VerifyChainPayloadSchema,
} from './audit-verify-chain';

// audit.verify_chain as app_worker (MOD-01-WRK-01, TRX-119). Two groups:
//
// - Read-only runs (a clean walk, a walk stopped half-way, the handler) run wherever the
//   database tests run. They add audit rows (append-only, like every audited test) and remove
//   the runs they make.
// - Chain breaks rewrite audit rows, with triggers off for the migration login's own session.
//   A broken chain would break every other audit test on the same database, so they run only on
//   a throwaway database: one named `t_*`, or CI's database, which lives for one job (coordinator,
//   8 Dec 2026). Elsewhere they are skipped with a message, never passed. Each break holds the
//   shared-tables lock from the rewrite until the row is restored in `finally`, and the set-up
//   first repairs any row a killed run left broken. Every walk holds the lock too, so none sees a
//   chain broken for a moment; the lock is taken per test, never for a whole file.
const ACTION = 'test.wrk.chain';
const ready = databaseTestsReady && Boolean(migrationUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
const databaseName = (() => {
  try {
    return decodeURIComponent(new URL(migrationUrl ?? '').pathname.slice(1));
  } catch {
    return '';
  }
})();
const throwaway = ci || /^t_[a-z0-9_]+$/.test(databaseName);
// Under CI the break tests are part of the required check: a skip there would hide a lost check,
// so a missing migration login fails the file instead (as GAP-STD01-09 does for the others).
if (ci && !ready) {
  throw new Error('audit.verify_chain: the chain-break tests need DATABASE_MIGRATION_URL in CI');
}
if (ready && !throwaway) {
  console.warn(
    `audit.verify_chain: the chain-break tests are skipped on "${databaseName}". They rewrite ` +
      'audit rows and run only on a throwaway database (named t_*) or in CI.',
  );
}

interface Fixture {
  worker: Database;
  owner: postgres.Sql;
  admin: string;
  runs: string[];
  incidents: string[];
}

/** An admin who holds `audit.read` (role `admin`), and three audit rows of this file's action. */
const setUp = async (): Promise<Fixture & { rows: string[] }> => {
  const worker = createDatabase({
    url: workerUrl ?? '',
    surface: 'worker',
    appEnv: 'local',
    max: 2,
  });
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const admin = crypto.randomUUID();
  await worker.sql`
    INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
    VALUES (${admin}, ${`wrk-${admin}@example.com`}, 'Test Admin', 'Tester', 'active',
            'not-a-real-hash')`;
  await worker.sql`
    INSERT INTO admin_user_roles (admin_id, role_id)
    SELECT ${admin}, id FROM admin_roles WHERE key = 'admin'`;
  const rows: string[] = [];
  for (const n of [1, 2, 3]) {
    const [row] = await worker.sql<{ chain_seq: string }[]>`
      INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, reason)
      VALUES ('system', ${ACTION}, 'test', ${admin}, ${`row ${n}`})
      RETURNING chain_seq::text AS chain_seq`;
    rows.push(row!.chain_seq);
  }
  return { worker, owner, admin, runs: [], incidents: [], rows };
};

const tearDown = async ({ worker, owner, admin, runs, incidents }: Fixture) => {
  await owner`DELETE FROM admin_audit_chain_runs WHERE id = ANY(${runs}::uuid[])`;
  await owner`DELETE FROM security_incidents WHERE id = ANY(${incidents}::uuid[])`;
  await worker.sql`DELETE FROM admin_notifications WHERE admin_id = ${admin}`;
  await worker.sql`DELETE FROM admin_user_roles WHERE admin_id = ${admin}`;
  await worker.sql`DELETE FROM admin_users WHERE id = ${admin}`;
  await owner.end();
  await worker.close();
};

/**
 * A run killed mid-break leaves its row rewritten, or a row with no chain_seq: those rows of this
 * file's action are deleted, tampered reasons carry a prefix, and every row of this file's action is re-linked and re-hashed in chain order, which changes nothing on a
 * whole row. Throwaway databases only: nothing else ever rewrites these rows.
 */
const repairLeftovers = (owner: postgres.Sql) =>
  owner.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`DELETE FROM admin_audit_log WHERE action = ${ACTION} AND chain_seq IS NULL`;
    await tx`
      UPDATE admin_audit_log SET reason = substr(reason, length('tampered: ') + 1)
       WHERE action = ${ACTION} AND reason LIKE 'tampered: %'`;
    const rows = await tx<{ chain_seq: string }[]>`
      SELECT chain_seq::text AS chain_seq FROM admin_audit_log
       WHERE action = ${ACTION} ORDER BY chain_seq`;
    for (const { chain_seq } of rows) {
      await tx`
        UPDATE admin_audit_log a
           SET prev_hash = p.row_hash, row_hash = admin_audit_row_hash(p.row_hash, to_jsonb(a))
          FROM (SELECT (SELECT row_hash FROM admin_audit_log
                         WHERE chain_seq < ${chain_seq}::bigint
                         ORDER BY chain_seq DESC LIMIT 1) AS row_hash) p
         WHERE a.chain_seq = ${chain_seq}::bigint`;
    }
  });

/** When a row of the fixture was written, as ISO 8601 in milliseconds rounded down (inside). */
const writtenAt = async (fixture: Fixture, chainSeq: string) => {
  const [row] = await fixture.worker.sql<{ at: string }[]>`
    SELECT to_char(date_trunc('milliseconds', created_at) AT TIME ZONE 'UTC',
                   'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
      FROM admin_audit_log WHERE chain_seq = ${chainSeq}::bigint`;
  return row!.at;
};

/** A range from the row at `chainSeq` to now, asked for by the fixture's admin (TRX-181). */
const rangeFrom = async (fixture: Fixture, chainSeq: string) => ({
  from: await writtenAt(fixture, chainSeq),
  to: new Date(Date.now() + 1000).toISOString(),
  runBy: fixture.admin,
});

const verifyWith = async (fixture: Fixture, options: Parameters<typeof verifyChain>[1] = {}) => {
  const outcome = await verifyChain(fixture.worker, options);
  fixture.runs.push(outcome.runId);
  if (outcome.incidentId) fixture.incidents.push(outcome.incidentId);
  return outcome;
};

describe.skipIf(!ready)('audit.verify_chain: read-only runs', () => {
  let fixture: Fixture & { rows: string[] };

  // Each walk holds the lock (`locking`), which keeps it off a chain the break tests have
  // broken for a moment; the clean-up deletes an admin, so it holds the lock as well.
  beforeAll(async () => {
    fixture = await setUp();
    if (throwaway) await locked(() => repairLeftovers(fixture.owner));
  }, LOCK_WAIT_MS);
  afterAll(async () => {
    if (fixture) await locked(() => tearDown(fixture));
  }, LOCK_WAIT_MS);

  test(
    'a clean chain verifies to its last row and records the last chain_seq',
    locking(async () => {
      const outcome = await verifyWith(fixture, { batchSize: 2 });
      expect(outcome.result).toBe('ok');
      expect(outcome.firstBad).toBeNull();
      expect(BigInt(outcome.lastChainSeq ?? '0')).toBeGreaterThanOrEqual(BigInt(fixture.rows[2]!));
      const [row] = await fixture.worker.sql<Record<string, unknown>[]>`
      SELECT result, finished_at, rows_checked::text, last_chain_seq::text,
             first_bad_chain_seq::text, incident_id, run_by
        FROM admin_audit_chain_runs WHERE id = ${outcome.runId}`;
      expect(row).toMatchObject({
        result: 'ok',
        last_chain_seq: outcome.lastChainSeq,
        rows_checked: String(outcome.rowsChecked),
        first_bad_chain_seq: null,
        incident_id: null,
        run_by: null,
      });
      expect(row?.finished_at).not.toBeNull();
    }),
    LOCK_WAIT_MS,
  );

  test(
    'a walk stopped half-way is failed and keeps the last chain_seq it reached',
    locking(async () => {
      let reads = 0;
      const signal = {
        get aborted() {
          reads += 1;
          return reads > 1;
        },
      } as AbortSignal;
      await expect(verifyWith(fixture, { batchSize: 1, signal })).rejects.toThrow('stopped');
      const [row] = await fixture.worker.sql<
        { id: string; result: string; rows_checked: string; last_chain_seq: string }[]
      >`
      SELECT id, result, rows_checked::text, last_chain_seq::text FROM admin_audit_chain_runs
       WHERE result = 'failed' AND rows_checked = 1
       ORDER BY started_at DESC, id DESC LIMIT 1`;
      fixture.runs.push(row!.id);
      expect(row?.result).toBe('failed');
      expect(row?.last_chain_seq).not.toBeNull();
    }),
    LOCK_WAIT_MS,
  );

  test('an attempt may run 3 hours, past the 15-minute default', () => {
    expect(auditVerifyChain.expireInSeconds).toBe(10_800);
    expect(queuePolicy(auditVerifyChain, { retryLimit: 2, retryDelaySeconds: 1 })).toMatchObject({
      expireInSeconds: 10_800,
    });
  });

  test(
    'a range check walks the rows written in the range, linked to the row before, and is stored with run_by',
    locking(async () => {
      const range = await rangeFrom(fixture, fixture.rows[0]!);
      const outcome = await verifyWith(fixture, { range, batchSize: 2 });
      expect(outcome.result).toBe('ok');
      // Every row from the lowest chain_seq in the range to the highest, and none before it.
      const [span] = await fixture.worker.sql<{ first: string; last: string; rows: string }[]>`
      WITH b AS (SELECT min(chain_seq) AS lo, max(chain_seq) AS hi FROM admin_audit_log
                  WHERE created_at >= ${range.from}::timestamptz
                    AND created_at < ${range.to}::timestamptz)
      SELECT b.lo::text AS first, b.hi::text AS last,
             (SELECT count(*) FROM admin_audit_log a, b
               WHERE a.chain_seq BETWEEN b.lo AND b.hi)::text AS rows
        FROM b`;
      expect(BigInt(span!.first)).toBeLessThanOrEqual(BigInt(fixture.rows[0]!));
      expect(outcome.rowsChecked).toBe(Number(span!.rows));
      expect(BigInt(outcome.lastChainSeq ?? '0')).toBeGreaterThanOrEqual(BigInt(fixture.rows[2]!));
      const [row] = await fixture.worker.sql<Record<string, unknown>[]>`
      SELECT result, run_by, range_from = ${range.from}::timestamptz AS from_as_asked,
             range_to = ${range.to}::timestamptz AS to_as_asked
        FROM admin_audit_chain_runs WHERE id = ${outcome.runId}`;
      expect(row).toEqual({
        result: 'ok',
        run_by: fixture.admin,
        from_as_asked: true,
        to_as_asked: true,
      });
    }),
    LOCK_WAIT_MS,
  );

  test(
    'a range with no rows is ok with none checked',
    locking(async () => {
      const outcome = await verifyWith(fixture, {
        range: {
          from: '2000-01-01T00:00:00.000Z',
          to: '2000-01-02T00:00:00.000Z',
          runBy: fixture.admin,
        },
      });
      expect(outcome).toMatchObject({ result: 'ok', rowsChecked: 0, lastChainSeq: null });
    }),
    LOCK_WAIT_MS,
  );

  test('the payload: nothing (nightly) or a range with who asked; anything in between fails', async () => {
    const range = {
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
      requested_by: fixture.admin,
    };
    expect(VerifyChainPayloadSchema.safeParse({}).success).toBe(true);
    expect(VerifyChainPayloadSchema.safeParse(range).success).toBe(true);
    for (const bad of [
      { from: range.from, to: range.to },
      { ...range, requested_by: 'someone' },
      { ...range, extra: true },
      { requested_by: fixture.admin },
    ]) {
      expect(VerifyChainPayloadSchema.safeParse(bad).success).toBe(false);
    }
    expect(auditVerifyChain.payload).toBe(VerifyChainPayloadSchema);
  });

  test(
    'the job handler with a range checks that range, as asked',
    locking(async () => {
      const logger = recordingLogger();
      const range = await rangeFrom(fixture, fixture.rows[1]!);
      await auditVerifyChain.handle(
        { from: range.from, to: range.to, requested_by: fixture.admin },
        { database: fixture.worker, logger },
      );
      const line = logger.lines.find((entry) => entry.message === 'audit chain verified');
      expect(line?.fields).toMatchObject({ result: 'ok', range: `${range.from}/${range.to}` });
      fixture.runs.push(String(line?.fields?.runId));
      const [row] = await fixture.worker.sql<{ run_by: string }[]>`
      SELECT run_by FROM admin_audit_chain_runs WHERE id = ${String(line?.fields?.runId)}`;
      expect(row?.run_by).toBe(fixture.admin);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'the job handler runs one verification and logs its result',
    locking(async () => {
      const logger = recordingLogger();
      await auditVerifyChain.handle({}, { database: fixture.worker, logger });
      const line = logger.lines.find((entry) => entry.message === 'audit chain verified');
      expect(line?.fields?.result).toBe('ok');
      fixture.runs.push(String(line?.fields?.runId));
    }),
    LOCK_WAIT_MS,
  );
});

describe.skipIf(!ready || !throwaway)(
  'audit.verify_chain: chain breaks (throwaway database only)',
  () => {
    let fixture: Fixture & { rows: string[] };
    /** The middle row as written, to put back after each break. */
    let original: { chainSeq: string; reason: string; prevHash: Buffer; rowHash: Buffer };

    /** Runs `sql` against the audit log with triggers off for this session only. */
    const rewrite = (change: (tx: postgres.TransactionSql) => Promise<unknown>) =>
      fixture.owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await change(tx);
      });
    const restore = () =>
      rewrite(
        (tx) => tx`
        UPDATE admin_audit_log
           SET reason = ${original.reason}, prev_hash = ${original.prevHash},
               row_hash = ${original.rowHash}
         WHERE chain_seq = ${original.chainSeq}::bigint`,
      );
    /** A break inside `run`, always undone. */
    const broken = async (
      change: (tx: postgres.TransactionSql) => Promise<unknown>,
      run: () => Promise<void>,
    ) => {
      await rewrite(change);
      try {
        await run();
      } finally {
        await restore();
      }
    };
    const bell = () =>
      fixture.worker.sql<{ type: string; priority: number; link: string; dedupe_key: string }[]>`
      SELECT type, priority, link, dedupe_key FROM admin_notifications
       WHERE admin_id = ${fixture.admin} AND type = ${CHAIN_BROKEN_TYPE}`;

    beforeAll(async () => {
      fixture = await setUp();
      await locked(async () => {
        await repairLeftovers(fixture.owner);
        const [middle] = await fixture.worker.sql<
          { chain_seq: string; reason: string; prev_hash: Buffer; row_hash: Buffer }[]
        >`
      SELECT chain_seq::text AS chain_seq, reason, prev_hash, row_hash FROM admin_audit_log
       WHERE chain_seq = ${fixture.rows[1]!}::bigint`;
        original = {
          chainSeq: middle!.chain_seq,
          reason: middle!.reason,
          prevHash: middle!.prev_hash,
          rowHash: middle!.row_hash,
        };
        expect((await verifyWith(fixture)).result).toBe('ok');
      });
    }, LOCK_WAIT_MS);

    afterAll(async () => {
      if (!fixture) return;
      await locked(async () => {
        if (original) await restore();
        await tearDown(fixture);
      });
    }, LOCK_WAIT_MS);

    test(
      'an edited row is found at its chain_seq, opens an incident and raises chain.broken once',
      locking(async () => {
        await broken(
          (tx) => tx`
        UPDATE admin_audit_log SET reason = ${`tampered: ${original.reason}`}
         WHERE chain_seq = ${original.chainSeq}::bigint`,
          async () => {
            const outcome = await verifyWith(fixture);
            expect(outcome.result).toBe('broken');
            expect(outcome.firstBad?.chainSeq).toBe(original.chainSeq);
            expect(outcome.lastChainSeq).toBe(original.chainSeq);
            const [run] = await fixture.worker.sql<
              { result: string; first_bad_chain_seq: string; incident_id: string }[]
            >`
          SELECT result, first_bad_chain_seq::text, incident_id FROM admin_audit_chain_runs
           WHERE id = ${outcome.runId}`;
            expect(run).toEqual({
              result: 'broken',
              first_bad_chain_seq: original.chainSeq,
              incident_id: outcome.incidentId!,
            });
            const [incident] = await fixture.worker.sql<
              { severity: number; category: string; status: string }[]
            >`
          SELECT severity, category, status FROM security_incidents
           WHERE id = ${outcome.incidentId}`;
            expect(incident).toEqual({
              severity: 1,
              category: 'admin_access_abuse',
              status: 'open',
            });
            const bellRow = {
              type: CHAIN_BROKEN_TYPE,
              priority: 1,
              link: '/access/audit/chain',
              dedupe_key: `${CHAIN_BROKEN_TYPE}:${original.chainSeq}`,
            };
            expect([...(await bell())]).toEqual([bellRow]);

            // Found again the next night: the same incident, no second bell row.
            const again = await verifyWith(fixture);
            expect(again.result).toBe('broken');
            expect(again.incidentId).toBe(outcome.incidentId);
            expect([...(await bell())]).toEqual([bellRow]);
          },
        );
        expect((await verifyWith(fixture)).result).toBe('ok');
      }),
      LOCK_WAIT_MS,
    );

    test(
      'a range check finds an edited row inside its range; a range after it does not',
      locking(async () => {
        await broken(
          (tx) => tx`
        UPDATE admin_audit_log SET reason = ${`tampered: ${original.reason}`}
         WHERE chain_seq = ${original.chainSeq}::bigint`,
          async () => {
            const inside = await verifyWith(fixture, {
              range: await rangeFrom(fixture, fixture.rows[0]!),
            });
            expect(inside.result).toBe('broken');
            expect(inside.breakCause).toBe('chain_mismatch');
            expect(inside.firstBad?.chainSeq).toBe(original.chainSeq);
            const [run] = await fixture.worker.sql<
              { run_by: string; first_bad_chain_seq: string }[]
            >`
            SELECT run_by, first_bad_chain_seq::text FROM admin_audit_chain_runs
             WHERE id = ${inside.runId}`;
            expect(run).toEqual({ run_by: fixture.admin, first_bad_chain_seq: original.chainSeq });
            // The row after it still points at the stored hash of the edited row, so a range that
            // starts after the edit is clean: the check covers its range, nothing more.
            // From the next row's exact time (microseconds), so the edited row is not inside.
            const [next] = await fixture.worker.sql<{ at: string }[]>`
            SELECT created_at::text AS at FROM admin_audit_log
             WHERE chain_seq = ${fixture.rows[2]!}::bigint`;
            const after = await verifyWith(fixture, {
              range: { ...(await rangeFrom(fixture, fixture.rows[2]!)), from: next!.at },
            });
            expect(after.result).toBe('ok');
          },
        );
      }),
      LOCK_WAIT_MS,
    );

    test(
      'a row re-hashed over a forged link is found at that row by the link alone',
      locking(async () => {
        // The row's own hash is recomputed over the forged prev_hash, so the hash check passes and
        // only the link to the row before is wrong.
        const forged = Buffer.alloc(32, 7);
        await broken(
          (tx) => tx`
        UPDATE admin_audit_log a
           SET prev_hash = ${forged}, row_hash = admin_audit_row_hash(${forged}, to_jsonb(a))
         WHERE chain_seq = ${original.chainSeq}::bigint`,
          async () => {
            const [row] = await fixture.worker.sql<{ hash_ok: boolean }[]>`
          SELECT admin_audit_row_hash(prev_hash, to_jsonb(a)) = row_hash AS hash_ok
            FROM admin_audit_log a WHERE chain_seq = ${original.chainSeq}::bigint`;
            expect(row?.hash_ok).toBe(true);
            const outcome = await verifyWith(fixture);
            expect(outcome.result).toBe('broken');
            expect(outcome.firstBad?.chainSeq).toBe(original.chainSeq);
          },
        );
        expect((await verifyWith(fixture)).result).toBe('ok');
      }),
      LOCK_WAIT_MS,
    );

    test(
      'a row written around the chain trigger breaks the run, which still walks the chain',
      locking(async () => {
        // With triggers off the row gets no chain_seq, prev_hash or row_hash.
        await rewrite(
          (tx) => tx`
          INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, reason)
          VALUES ('system', ${ACTION}, 'test', ${fixture.admin}, 'written around the trigger')`,
        );
        try {
          const outcome = await verifyWith(fixture);
          expect(outcome).toMatchObject({
            result: 'broken',
            breakCause: 'null_chain_seq',
            nullChainSeqRows: 1,
            firstBad: null,
          });
          // The walk ran to the end all the same.
          expect(BigInt(outcome.lastChainSeq ?? '0')).toBeGreaterThanOrEqual(
            BigInt(fixture.rows[2]!),
          );
          const [run] = await fixture.worker.sql<Record<string, unknown>[]>`
          SELECT result, break_cause, null_chain_seq_rows::int AS null_chain_seq_rows,
                 first_bad_chain_seq, last_chain_seq::text, incident_id
            FROM admin_audit_chain_runs WHERE id = ${outcome.runId}`;
          expect(run).toEqual({
            result: 'broken',
            break_cause: 'null_chain_seq',
            null_chain_seq_rows: 1,
            first_bad_chain_seq: null,
            last_chain_seq: outcome.lastChainSeq,
            incident_id: outcome.incidentId,
          });
          const key = `${CHAIN_BROKEN_TYPE}:null_chain_seq:1`;
          const bellRow = {
            type: CHAIN_BROKEN_TYPE,
            priority: 1,
            link: '/access/audit/chain',
            dedupe_key: key,
          };
          expect([...(await bell())].filter((row) => row.dedupe_key === key)).toEqual([bellRow]);
          // The same count found again: the same incident, no second bell row.
          const again = await verifyWith(fixture);
          expect(again.incidentId).toBe(outcome.incidentId);
          expect([...(await bell())].filter((row) => row.dedupe_key === key)).toEqual([bellRow]);
        } finally {
          await rewrite(
            (tx) => tx`DELETE FROM admin_audit_log WHERE action = ${ACTION} AND chain_seq IS NULL`,
          );
        }
        expect((await verifyWith(fixture)).result).toBe('ok');
      }),
      LOCK_WAIT_MS,
    );
  },
);
