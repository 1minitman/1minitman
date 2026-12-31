import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createShareLinksExpire, SHARE_LINKS_EXPIRE_JOB } from './share-links-expire';

// MOD-13-WRK-04b on PostgreSQL (P-0770; TRX-545; coordinator rulings of 22 Dec 2026):
// `share_links.expire` revokes a live share past its `expires_at` and a live share of a cancelled
// meet-up; a share still in its window of a meet-up that stands, and a share already revoked
// (its first `revoked_at` kept), are untouched; a rerun changes nothing. That an expired link
// answers 404 at read time is `meetup_share_view()`'s (0142) and the share page's own tests
// (P-0577). Fixtures are written by the owner with foreign-key triggers off (replica mode, as
// retention's tests do) and removed after.

const ready = databaseTestsReady && Boolean(migrationUrl);
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

describe.skipIf(!ready)('share_links.expire', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const meetups: string[] = [];
  const shares: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (shares.length > 0) await owner`DELETE FROM meetup_shares WHERE id = ANY(${shares}::uuid[])`;
    if (meetups.length > 0) await owner`DELETE FROM meetups WHERE id = ANY(${meetups}::uuid[])`;
    await Promise.all([owner.end(), worker.close()]);
  });

  /** A date meet-up in `status`, and one share of it expiring `expiresInHours` from now. */
  const share = async (
    status: 'accepted' | 'cancelled',
    expiresInHours: number,
    revokedHoursAgo?: number,
  ) =>
    owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      const meetup = randomUUID();
      await tx`
        INSERT INTO meetups (id, kind, title, created_by, conversation_id, venue_id, starts_at,
                             ends_at, status, cancelled_at)
        VALUES (${meetup}::uuid, 'date', 'Coffee', ${randomUUID()}::uuid, ${randomUUID()}::uuid,
                ${randomUUID()}::uuid, ${at(expiresInHours - 26)}::timestamptz,
                ${at(expiresInHours - 24)}::timestamptz, ${status}::meetup_status_t,
                ${status === 'cancelled' ? at(-1) : null}::timestamptz)`;
      meetups.push(meetup);
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at,
                                   revoked_at)
        VALUES (${meetup}::uuid, ${randomUUID()}::uuid, ${randomUUID()}::uuid, ${randomBytes(32)},
                ${at(expiresInHours)}::timestamptz,
                ${revokedHoursAgo === undefined ? null : at(-revokedHoursAgo)}::timestamptz)
        RETURNING id::text AS id`;
      shares.push(row!.id);
      return row!.id;
    });

  const revokedAt = async (id: string) => {
    const [row] = await owner<{ revoked_at: Date | null }[]>`
      SELECT revoked_at FROM meetup_shares WHERE id = ${id}::uuid`;
    return row!.revoked_at;
  };

  test('rule 17: revokes a live share past its expiry and a live share of a cancelled meet-up; a share in its window and one already revoked are untouched; a rerun changes nothing', async () => {
    const expired = await share('accepted', -1);
    const live = await share('accepted', 5);
    const cancelled = await share('cancelled', 30);
    const already = await share('accepted', -5, 3);
    const before = await revokedAt(already);
    const job = createShareLinksExpire({
      onlyIds: [expired, live, cancelled, already],
      batchSize: 1,
    });
    expect(job.name).toBe(SHARE_LINKS_EXPIRE_JOB);
    const logger = recordingLogger();
    // P-1336: the run's output counts the two links it expired under the registry rule.
    expect(await job.handle({}, { database: worker, logger } as never)).toEqual({
      rows_affected: { meetup_shares: 2 },
    });
    expect(await revokedAt(expired)).not.toBeNull();
    expect(await revokedAt(cancelled)).not.toBeNull();
    expect(await revokedAt(live)).toBeNull();
    expect((await revokedAt(already))!.getTime()).toBe(before!.getTime());
    const first = [await revokedAt(expired), await revokedAt(cancelled)];
    expect(await job.handle({}, { database: worker, logger } as never)).toEqual({
      rows_affected: { meetup_shares: 0 },
    });
    expect([await revokedAt(expired), await revokedAt(cancelled)]).toEqual(first);
    expect(await revokedAt(live)).toBeNull();
  });

  test('0141 gives the job its hourly cron, so the worker schedules it', async () => {
    const [row] = await owner<{ cron: string | null; active: boolean }[]>`
      SELECT cron, is_active AS active FROM worker_jobs WHERE name = ${SHARE_LINKS_EXPIRE_JOB}`;
    expect({ ...row }).toEqual({ cron: '35 * * * *', active: true });
  });
});
