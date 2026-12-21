import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';
import {
  CLAIM_TIMEOUT_DEFAULT_MINUTES,
  claimTimeoutMinutes,
  releaseStaleClaims,
} from './review-claims';

// The shared stale-claim release (MOD-04-API-05, TRX-206; R16, R29) on PostgreSQL. The cases are
// this run's own and every call names them (`onlyIds`), so other suites' claims are untouched.

const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });

describe.skipIf(!ready)('releaseStaleClaims() on PostgreSQL', () => {
  let worker: Database;
  let adminId = '';
  let memberId = '';
  const run = crypto.randomUUID().slice(0, 8);

  beforeAll(async () => {
    worker = createDatabase({ url: url ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    const [admin] = await worker.sql<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`claims.${run}@1minit.com`}, 'Synthetic Reviewer', 'claims', 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id`;
    adminId = admin!.id;
    const [member] = await worker.sql<{ id: string }[]>`
      INSERT INTO users (email) VALUES (${`claims.${run}@example.test`}) RETURNING id`;
    memberId = member!.id;
  });

  afterAll(async () => {
    await worker.sql`DELETE FROM moderation_cases WHERE subject_user_id = ${memberId}`;
    await worker.sql`DELETE FROM users WHERE id = ${memberId}`;
    await worker.close();
  });

  const kase = async (status: 'queued' | 'claimed', minutesAgo: number | null) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, status,
                                    sla_due_at, claimed_by, claimed_at)
      VALUES ('media_review', ${memberId}, 'media_assets', gen_random_uuid(), ${status},
              now() + interval '1 day', ${status === 'claimed' ? adminId : null},
              ${minutesAgo === null ? null : worker.sql`now() - make_interval(mins => ${minutesAgo})`})
      RETURNING id`;
    return row!.id;
  };

  test('claims idle past the timeout go back to the queue; fresh claims and queued cases stay', async () => {
    const stale = await kase('claimed', 45);
    const fresh = await kase('claimed', 5);
    const queued = await kase('queued', null);
    const onlyIds = [stale, fresh, queued];
    const released = await releaseStaleClaims(worker.sql, { minutes: 30, onlyIds, batchSize: 1 });
    expect(released).toEqual([
      { id: stale, kind: 'media_review', country: null, claimedBy: adminId },
    ]);
    const rows = await worker.sql<{ id: string; status: string; claimed_by: string | null }[]>`
      SELECT id, status::text AS status, claimed_by FROM moderation_cases WHERE id = ANY(${onlyIds})`;
    const by = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(by[stale]).toMatchObject({ status: 'queued', claimed_by: null });
    expect(by[fresh]).toMatchObject({ status: 'claimed', claimed_by: adminId });
    expect(by[queued]).toMatchObject({ status: 'queued' });
    // A second run finds nothing.
    expect(await releaseStaleClaims(worker.sql, { minutes: 30, onlyIds })).toEqual([]);
  });

  test('MOD-09 rule 14: an A14 report case claimed past the timeout goes back to the queue; a fresh claim stays', async () => {
    const report = async (minutesAgo: number) => {
      const [row] = await worker.sql<{ id: string }[]>`
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, status,
                                      priority, country, sla_due_at, claimed_by, claimed_at)
        VALUES ('report', ${memberId}, 'reports', gen_random_uuid(), 'claimed', 5, 'NG',
                now() + interval '1 hour', ${adminId},
                now() - make_interval(mins => ${minutesAgo}))
        RETURNING id`;
      return row!.id;
    };
    const stale = await report(31);
    const fresh = await report(2);
    const released = await releaseStaleClaims(worker.sql, {
      minutes: 30,
      onlyIds: [stale, fresh],
    });
    expect(released).toEqual([{ id: stale, kind: 'report', country: 'NG', claimedBy: adminId }]);
    const rows = await worker.sql<{ id: string; status: string; claimed_by: string | null }[]>`
      SELECT id, status::text AS status, claimed_by FROM moderation_cases
       WHERE id = ANY(${[stale, fresh]})`;
    const by = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(by[stale]).toMatchObject({ status: 'queued', claimed_by: null });
    expect(by[fresh]).toMatchObject({ status: 'claimed', claimed_by: adminId });
  });

  test('the timeout is cases.claim_timeout_minutes, the baseline 30 when it has no value', async () => {
    const minutes = await claimTimeoutMinutes(worker.sql);
    expect(minutes).toBeGreaterThan(0);
    const fake = (value: unknown) =>
      (() => Promise.resolve([{ minutes: value }])) as unknown as Parameters<
        typeof claimTimeoutMinutes
      >[0];
    expect(await claimTimeoutMinutes(fake(null))).toBe(CLAIM_TIMEOUT_DEFAULT_MINUTES);
    expect(await claimTimeoutMinutes(fake(0))).toBe(CLAIM_TIMEOUT_DEFAULT_MINUTES);
    expect(await claimTimeoutMinutes(fake(12))).toBe(12);
  });
});
