import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { BETA_INVITES_EXPIRE_JOB, createBetaInvitesExpire } from './beta-invites-expire';
import {
  createWaitlistPurge,
  WAITLIST_AFTER_LAUNCH_DAYS,
  WAITLIST_PURGE_JOB,
  WAITLIST_UNCONFIRMED_DAYS,
} from './waitlist-purge';

// MOD-15-WRK-02a on PostgreSQL (P-0766; TRX-541; GAP-MOD15-16; coordinator rulings of 21 Dec
// 2026): `waitlist.purge` deletes unconfirmed entries after 7 days, notified entries without a
// marketing opt-in 30 days after the launch message, and entries already marked deleted after 7
// days, and keeps a beta invite made from a purged entry; `beta_invites.expire` marks sent invites
// past their date as expired and touches nothing else. Migration 0225 gives both a cron. Every
// row is this run's own (the jobs are scoped to it) and removed after.

const ready = databaseTestsReady && Boolean(migrationUrl);
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const hash = () => randomBytes(32);

describe.skipIf(!ready)('the waitlist jobs', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const entries: string[] = [];
  const invites: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (invites.length > 0)
      await owner`DELETE FROM beta_invites WHERE id = ANY(${invites}::uuid[])`;
    if (entries.length > 0) {
      await owner`DELETE FROM waitlist_entries WHERE id = ANY(${entries}::uuid[])`;
    }
    await Promise.all([owner.end(), worker.close()]);
  });

  /** An entry made `createdDaysAgo` days ago in `status`. */
  const entry = async (
    status: 'pending' | 'confirmed' | 'invited' | 'notified' | 'deleted',
    createdDaysAgo: number,
    over: { notifiedDaysAgo?: number; optIn?: boolean; deletedDaysAgo?: number } = {},
  ) => {
    const id = randomUUID();
    const confirmed = status === 'pending' || status === 'deleted' ? null : ago(createdDaysAgo - 1);
    await owner`
      INSERT INTO waitlist_entries (id, channel, identifier_enc, identifier_hash, city_text, country,
                                    status, consented_at, marketing_opt_in, created_at,
                                    confirmed_at, notified_at, invited_at, deleted_at)
      VALUES (${id}::uuid, 'email', ${status === 'deleted' ? null : Buffer.from('sealed')},
              ${hash()}, 'Purge Town', 'NG', ${status}, ${ago(createdDaysAgo)}::timestamptz,
              ${over.optIn ?? false}, ${ago(createdDaysAgo)}::timestamptz, ${confirmed}::timestamptz,
              ${status === 'notified' ? ago(over.notifiedDaysAgo ?? 0) : null}::timestamptz,
              ${status === 'invited' ? ago(createdDaysAgo - 2) : null}::timestamptz,
              ${status === 'deleted' ? ago(over.deletedDaysAgo ?? createdDaysAgo) : null}::timestamptz)`;
    entries.push(id);
    return id;
  };
  const invite = async (
    status: 'sent' | 'redeemed' | 'expired' | 'revoked',
    expiresInDays: number,
    entryId: string | null = null,
  ) => {
    const id = randomUUID();
    await owner`
      INSERT INTO beta_invites (id, waitlist_entry_id, identifier_hash, code_hash, status,
                                expires_at, redeemed_at, created_at)
      VALUES (${id}::uuid, ${entryId}::uuid, ${hash()}, ${hash()}, ${status},
              now() + make_interval(days => ${expiresInDays}::int),
              ${status === 'redeemed' ? new Date().toISOString() : null}::timestamptz,
              now() - interval '30 days')`;
    invites.push(id);
    return id;
  };
  const has = async (table: string, id: string) =>
    (await owner.unsafe(`SELECT 1 FROM ${table} WHERE id = $1::uuid`, [id])).length > 0;
  const statusOf = async (id: string) => {
    const [row] = await owner<{ status: string; entry: string | null }[]>`
      SELECT status, waitlist_entry_id::text AS entry FROM beta_invites WHERE id = ${id}::uuid`;
    return row!;
  };

  test('waitlist.purge: unconfirmed after 7 days, notified without opt-in 30 days after launch, marked deleted after 7 days; the rest stay', async () => {
    const due = [
      await entry('pending', WAITLIST_UNCONFIRMED_DAYS + 1),
      await entry('notified', 60, { notifiedDaysAgo: WAITLIST_AFTER_LAUNCH_DAYS + 1 }),
      await entry('deleted', 20, { deletedDaysAgo: WAITLIST_UNCONFIRMED_DAYS + 1 }),
    ];
    const kept = [
      await entry('pending', WAITLIST_UNCONFIRMED_DAYS - 1),
      await entry('notified', 60, { notifiedDaysAgo: WAITLIST_AFTER_LAUNCH_DAYS - 1 }),
      await entry('notified', 60, { notifiedDaysAgo: 200, optIn: true }),
      await entry('confirmed', 400),
      await entry('invited', 400),
      await entry('deleted', 20, { deletedDaysAgo: WAITLIST_UNCONFIRMED_DAYS - 1 }),
    ];
    const logger = recordingLogger();
    const job = createWaitlistPurge({ onlyIds: [...due, ...kept], batchSize: 2 });
    expect(job.name).toBe(WAITLIST_PURGE_JOB);
    // P-1336: the run's output counts the deleted entries under the registry rule.
    expect(await job.handle({}, { database: worker, logger } as never)).toEqual({
      rows_affected: { waitlist: 3 },
    });
    for (const id of due) expect(await has('waitlist_entries', id)).toBe(false);
    for (const id of kept) expect(await has('waitlist_entries', id)).toBe(true);
    expect(logger.lines.find((line) => line.message === 'waitlist entries purged')?.fields).toEqual(
      {
        deleted: 3,
      },
    );
    // A second run finds nothing more.
    await job.handle({}, { database: worker, logger: recordingLogger() } as never);
    for (const id of kept) expect(await has('waitlist_entries', id)).toBe(true);
  });

  test('a beta invite made from a purged entry stays, its link to the entry cleared', async () => {
    const gone = await entry('pending', WAITLIST_UNCONFIRMED_DAYS + 3);
    const made = await invite('sent', 5, gone);
    await createWaitlistPurge({ onlyIds: [gone] }).handle({}, {
      database: worker,
      logger: recordingLogger(),
    } as never);
    expect(await has('waitlist_entries', gone)).toBe(false);
    expect(await statusOf(made)).toEqual({ status: 'sent', entry: null });
  });

  test('beta_invites.expire: a sent invite past its date becomes expired; a live, redeemed or revoked one is untouched; a rerun changes nothing', async () => {
    const past = await invite('sent', -1);
    const live = await invite('sent', 3);
    const redeemed = await invite('redeemed', -1);
    const revoked = await invite('revoked', -1);
    const job = createBetaInvitesExpire({ onlyIds: [past, live, redeemed, revoked], batchSize: 1 });
    expect(job.name).toBe(BETA_INVITES_EXPIRE_JOB);
    await job.handle({}, { database: worker, logger: recordingLogger() } as never);
    expect((await statusOf(past)).status).toBe('expired');
    expect((await statusOf(live)).status).toBe('sent');
    expect((await statusOf(redeemed)).status).toBe('redeemed');
    expect((await statusOf(revoked)).status).toBe('revoked');
    await job.handle({}, { database: worker, logger: recordingLogger() } as never);
    expect((await statusOf(past)).status).toBe('expired');
  });

  test('0225: both jobs have a cron, so the worker schedules them', async () => {
    const rows = await owner<{ name: string; cron: string | null; active: boolean }[]>`
      SELECT name, cron, is_active AS active FROM worker_jobs
       WHERE name IN ('waitlist.purge', 'beta_invites.expire') ORDER BY name`;
    expect([...rows]).toEqual([
      { name: 'beta_invites.expire', cron: '7 * * * *', active: true },
      { name: 'waitlist.purge', cron: '40 3 * * *', active: true },
    ]);
  });
});
