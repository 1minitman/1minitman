import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { startLocalS3 } from '@1minitman/storage/testing';
import postgres from 'postgres';
import type { ExportStorage } from '../exports/settings';
import { ErasureRefusedError, erasureStorage, runErasure } from '../jobs/erasure-run';
import type { MediaStorage } from '../media/settings';
import { defineJob } from '../platform/job';
import {
  databaseTestsReady,
  locked,
  LOCK_WAIT_MS,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { listErasureLog, writeErasureLogEntry, type ErasureLogStorage } from './log';
import { replayErasures, type ReplayDeps } from './replay';

// The erasure replay after a restore (P-1060, TRX-836; 1MM-DB-06 §10.2), on PostgreSQL as
// app_worker with an S3 double. The restore is simulated: the erased members' rows are put back as
// a backup taken before the erasure would hold them. Fixtures are written by the owner login.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;

describe.skipIf(!databaseTestsReady || !migrationUrl)('replayErasures', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const s3 = startLocalS3();
  const target = (bucket: string) => ({
    endpoint: s3.endpoint,
    credentials: { ...s3.credentials, region: 'auto' },
    bucket,
  });
  const media: MediaStorage = {
    ok: true,
    targets: {
      quarantine: target('media-quarantine'),
      originals: target('media-originals'),
      variants: target('media-variants'),
    },
  };
  const exportsOk: ExportStorage = { ok: true, target: target('exports') };
  const logOk: ErasureLogStorage = { ok: true, target: target('backups') };
  const run = crypto.randomUUID().slice(0, 8);
  const users: string[] = [];
  let n = 0;

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    await locked(async () => {
      if (users.length > 0) await owner`DELETE FROM users WHERE id = ANY (${lit(users)}::uuid[])`;
    });
    await owner.end();
    await worker.close();
    await s3.stop();
  }, LOCK_WAIT_MS);

  const email = () => `p1060.${run}.${(n += 1)}@example.invalid`;

  const member = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${email()}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  const dueMember = async () => {
    const userId = await member();
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO account_deletions (user_id, source, reauth_method, requested_at, scheduled_for)
      VALUES (${userId}::uuid, 'member', 'password', now() - interval '14 days 1 hour',
              now() - interval '1 hour')
      RETURNING id::text AS id`;
    await owner`UPDATE users SET status = 'deletion_pending', deletion_scheduled_for = now() - interval '1 hour'
                 WHERE id = ${userId}::uuid`;
    return { userId, deletionId: row!.id };
  };

  /** The member as a backup from before the erasure holds them: an ordinary active account. */
  const restoreUser = (userId: string) =>
    owner`UPDATE users SET status = 'active', email = ${email()}, first_name = 'Synthetic',
                           deleted_at = NULL, deletion_scheduled_for = NULL
           WHERE id = ${userId}::uuid`;

  const userOf = async (userId: string) =>
    (
      await owner<{ status: string; first_name: string }[]>`
        SELECT status::text AS status, first_name FROM users WHERE id = ${userId}::uuid`
    ).map((r) => ({ ...r }))[0];

  /** The restored dump's time: before every erasure these tests make (review of #1028). */
  const DUMP = new Date(Date.now() - 60 * 60 * 1000);
  const purged: string[] = [];
  const fakePurge = defineJob({
    name: 'test.replay.purge',
    async handle() {
      purged.push('ran');
    },
  });
  const deps = (overrides: Partial<ReplayDeps> = {}): ReplayDeps => ({
    media: () => media,
    exports: () => exportsOk,
    log: () => logOk,
    appEnv: () => 'local',
    purges: [fakePurge],
    ...overrides,
  });

  test('a restore from before two erasures: both are erased again, a bystander is left; a second run changes nothing', async () => {
    const a = await dueMember();
    const c = await dueMember();
    const b = await member();
    const storage = { media, exports: exportsOk, log: logOk };
    expect(
      (await runErasure(worker, storage, { onlyIds: [a.deletionId, c.deletionId] })).executed,
    ).toBe(2);
    expect((await listErasureLog(logOk.target)).entries).toHaveLength(2);

    // The backup predates A's erasure (its deletion row is still scheduled) and C's request (no row).
    await restoreUser(a.userId);
    await owner`UPDATE account_deletions
                   SET status = 'scheduled', executed_at = NULL, erasure_logged_at = NULL,
                       reason_note = 'My own words'
                 WHERE id = ${a.deletionId}::uuid`;
    await restoreUser(c.userId);
    await owner`DELETE FROM account_deletions WHERE id = ${c.deletionId}::uuid`;
    expect((await userOf(a.userId))!.status).toBe('active');

    const logger = recordingLogger();
    const first = await replayErasures(worker, deps(), { logger, since: DUMP });
    expect(first).toEqual({
      logged: 2,
      malformed: 0,
      replayed: 2,
      alreadyErased: 0,
      held: 0,
      failed: 0,
      purgesRun: 1,
      purgesFailed: 0,
      beforeDump: 0,
      wouldReplay: 0,
      unsigned: 0,
      badSignature: 0,
    });
    expect(purged).toHaveLength(1);
    expect(await userOf(a.userId)).toEqual({ status: 'deleted', first_name: 'Erased' });
    expect(await userOf(c.userId)).toEqual({ status: 'deleted', first_name: 'Erased' });
    expect(await userOf(b)).toEqual({ status: 'active', first_name: 'Synthetic' });
    const rows = await owner<{ id: string; status: string; source: string; reason_note: null }[]>`
      SELECT id::text AS id, status::text AS status, source, reason_note FROM account_deletions
       WHERE user_id = ANY (${lit([a.userId, c.userId])}::uuid[]) ORDER BY id`;
    expect(rows.map((r) => ({ ...r }))).toEqual(
      [
        { id: a.deletionId, status: 'executed', source: 'member', reason_note: null },
        // The lost row is written again under its logged id.
        { id: c.deletionId, status: 'executed', source: 'admin_erase', reason_note: null },
      ].sort((x, y) => (x.id < y.id ? -1 : 1)),
    );
    expect(
      await owner`SELECT 1 FROM account_deletions WHERE user_id = ${b}::uuid`.then((r) => r.length),
    ).toBe(0);

    // Idempotent: both members are tombstones now; only the purges run again.
    const second = await replayErasures(worker, deps(), { logger, since: DUMP });
    expect(second).toEqual({
      logged: 2,
      malformed: 0,
      replayed: 0,
      alreadyErased: 2,
      held: 0,
      failed: 0,
      purgesRun: 1,
      purgesFailed: 0,
      beforeDump: 0,
      wouldReplay: 0,
      unsigned: 0,
      badSignature: 0,
    });
    expect(await userOf(b)).toEqual({ status: 'active', first_name: 'Synthetic' });
  });

  test('a failing purge is counted and the others still run', async () => {
    const quiet = recordingLogger();
    const failing = defineJob({
      name: 'test.replay.failing',
      async handle() {
        throw new Error('synthetic');
      },
    });
    const before = purged.length;
    const counts = await replayErasures(worker, deps({ purges: [failing, fakePurge] }), {
      logger: quiet,
      since: DUMP,
    });
    expect(counts).toMatchObject({ purgesRun: 1, purgesFailed: 1, failed: 1 });
    expect(purged.length).toBe(before + 1);
    expect(quiet.lines.some((line) => line.message.includes('a purge failed'))).toBe(true);
  });

  test('refused in production while erasure is gated, and anywhere without the erasure log', async () => {
    const quiet = recordingLogger();
    await expect(
      replayErasures(worker, deps({ appEnv: () => 'production' }), { logger: quiet, since: DUMP }),
    ).rejects.toBeInstanceOf(ErasureRefusedError);
    await expect(
      replayErasures(
        worker,
        deps({ log: () => ({ ok: false, missing: ['R2_BACKUPS_ACCESS_KEY_ID'] }) }),
        { logger: quiet, since: DUMP },
      ),
    ).rejects.toThrow('replay needs the erasure log: set R2_BACKUPS_ACCESS_KEY_ID');
    await expect(
      replayErasures(
        worker,
        deps({
          appEnv: () => 'staging',
          log: () => ({ ok: false, missing: ['R2_BACKUPS_ACCESS_KEY_ID'] }),
        }),
        { logger: quiet, since: DUMP },
      ),
    ).rejects.toThrow('erasure.run is not configured: set R2_BACKUPS_ACCESS_KEY_ID');
  });

  test('review of #1028: a dry run counts and changes nothing; the real run then erases', async () => {
    const a = await dueMember();
    const storage = { media, exports: exportsOk, log: logOk };
    expect((await runErasure(worker, storage, { onlyIds: [a.deletionId] })).executed).toBe(1);
    await restoreUser(a.userId);
    await owner`UPDATE account_deletions
                   SET status = 'scheduled', executed_at = NULL, erasure_logged_at = NULL
                 WHERE id = ${a.deletionId}::uuid`;
    const before = purged.length;
    const dry = await replayErasures(worker, deps(), {
      logger: recordingLogger(),
      since: DUMP,
      dryRun: true,
    });
    expect(dry).toMatchObject({ wouldReplay: 1, replayed: 0, purgesRun: 0, failed: 0 });
    expect((await userOf(a.userId))!.status).toBe('active');
    expect(purged.length).toBe(before);
    const real = await replayErasures(worker, deps(), { logger: recordingLogger(), since: DUMP });
    expect(real).toMatchObject({ replayed: 1, wouldReplay: 0, failed: 0 });
    expect((await userOf(a.userId))!.status).toBe('deleted');
  });

  test('review of #1028: an entry from before the dump naming a live member is refused, never acted on', async () => {
    const live = await member();
    // As anyone holding the backups token could write: a made-up deletion, dated before the dump.
    await writeErasureLogEntry(logOk.target, {
      deletion_id: crypto.randomUUID(),
      user_id: live,
      executed_at: new Date(DUMP.getTime() - 60_000).toISOString(),
    });
    const quiet = recordingLogger();
    const counts = await replayErasures(worker, deps(), { logger: quiet, since: DUMP });
    expect(counts).toMatchObject({ beforeDump: 1, replayed: 0 });
    expect(counts.failed).toBeGreaterThanOrEqual(1);
    expect(await userOf(live)).toEqual({ status: 'active', first_name: 'Synthetic' });
    expect(
      await owner`SELECT 1 FROM account_deletions WHERE user_id = ${live}::uuid`.then(
        (r) => r.length,
      ),
    ).toBe(0);
    expect(quiet.lines.some((line) => line.message.includes('before the dump'))).toBe(true);
  });

  test('P-1064: with the key set, a signed entry replays; an unsigned or forged entry after the dump is refused', async () => {
    const KEY = 'a'.repeat(40);
    const keyed: ErasureLogStorage = logOk.ok ? { ...logOk, hmacKey: KEY } : logOk;
    const a = await dueMember();
    // erasure.run signs what it writes once the key is set.
    expect(
      (
        await runErasure(
          worker,
          { media, exports: exportsOk, log: keyed },
          { onlyIds: [a.deletionId] },
        )
      ).executed,
    ).toBe(1);
    await restoreUser(a.userId);
    await owner`UPDATE account_deletions
                   SET status = 'scheduled', executed_at = NULL, erasure_logged_at = NULL
                 WHERE id = ${a.deletionId}::uuid`;
    // Two entries dated after the dump, as anyone with the bucket token could write them: one with
    // no signature, one signed with another key.
    const unsignedVictim = await member();
    const forgedVictim = await member();
    const after = new Date(Date.now() - 1000).toISOString();
    await writeErasureLogEntry(logOk.target, {
      deletion_id: crypto.randomUUID(),
      user_id: unsignedVictim,
      executed_at: after,
    });
    await writeErasureLogEntry(
      logOk.target,
      { deletion_id: crypto.randomUUID(), user_id: forgedVictim, executed_at: after },
      undefined,
      'b'.repeat(40),
    );
    const quiet = recordingLogger();
    const counts = await replayErasures(worker, deps({ log: () => keyed }), {
      logger: quiet,
      since: DUMP,
    });
    expect(counts.unsigned).toBeGreaterThanOrEqual(1);
    expect(counts.badSignature).toBe(1);
    expect(counts.replayed).toBe(1);
    expect((await userOf(a.userId))!.status).toBe('deleted');
    expect(await userOf(unsignedVictim)).toEqual({ status: 'active', first_name: 'Synthetic' });
    expect(await userOf(forgedVictim)).toEqual({ status: 'active', first_name: 'Synthetic' });
    expect(quiet.lines.some((line) => line.message.includes('without a valid signature'))).toBe(
      true,
    );
  });

  test('review of #1030: during a rotation an entry signed with the previous key still replays', async () => {
    const OLD = 'd'.repeat(40);
    const NEW = 'e'.repeat(40);
    const oldKeyed: ErasureLogStorage = logOk.ok ? { ...logOk, hmacKey: OLD } : logOk;
    const rotating: ErasureLogStorage = logOk.ok
      ? { ...logOk, hmacKey: NEW, hmacPreviousKey: OLD }
      : logOk;
    const a = await dueMember();
    expect(
      (
        await runErasure(
          worker,
          { media, exports: exportsOk, log: oldKeyed },
          { onlyIds: [a.deletionId] },
        )
      ).executed,
    ).toBe(1);
    await restoreUser(a.userId);
    await owner`UPDATE account_deletions
                   SET status = 'scheduled', executed_at = NULL, erasure_logged_at = NULL
                 WHERE id = ${a.deletionId}::uuid`;
    const counts = await replayErasures(worker, deps({ log: () => rotating }), {
      logger: recordingLogger(),
      since: DUMP,
    });
    expect(counts.replayed).toBe(1);
    expect((await userOf(a.userId))!.status).toBe('deleted');
  });

  test('review of #1030: a hosted worker without the key warns that its entries are unsigned', () => {
    const logger = recordingLogger();
    erasureStorage(
      { media: () => media, exports: () => exportsOk, log: () => logOk },
      'staging',
      logger,
    );
    expect(logger.lines.some((line) => line.message.includes('entries are unsigned'))).toBe(true);
    const local = recordingLogger();
    erasureStorage(
      { media: () => media, exports: () => exportsOk, log: () => logOk },
      'local',
      local,
    );
    expect(local.lines.some((line) => line.message.includes('entries are unsigned'))).toBe(false);
  });

  /** A log of its own, so the counts are exactly this test's (review of #1028). */
  const ownLog = (name: string): ErasureLogStorage => ({ ok: true, target: target(name) });

  test("review of #1028: an entry pairing one member's deletion with another member is refused; nobody is erased", async () => {
    const b = await dueMember();
    const a = await member();
    const log = ownLog('backups-other-member');
    // As anyone holding the backups token could write: B's scheduled deletion, naming A.
    if (!log.ok) throw new Error('unreachable');
    await writeErasureLogEntry(log.target, {
      deletion_id: b.deletionId,
      user_id: a,
      executed_at: new Date().toISOString(),
    });
    const counts = await replayErasures(worker, deps({ log: () => log }), {
      logger: recordingLogger(),
      since: DUMP,
    });
    expect(counts).toMatchObject({ logged: 1, replayed: 0, alreadyErased: 0, held: 0, failed: 1 });
    expect(await userOf(a)).toEqual({ status: 'active', first_name: 'Synthetic' });
    expect((await userOf(b.userId))!.status).toBe('deletion_pending');
    const rows = await owner<{ user_id: string; status: string }[]>`
      SELECT user_id::text AS user_id, status::text AS status FROM account_deletions
       WHERE user_id = ANY (${lit([a, b.userId])}::uuid[])`;
    expect(rows.map((r) => ({ ...r }))).toEqual([{ user_id: b.userId, status: 'scheduled' }]);
  });

  test('review of #1028: a member under a legal hold is held, not erased, and counted as not done', async () => {
    const h = await dueMember();
    const [adminRow] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p1060.${run}.hold@example.invalid`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
    try {
      await owner`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
                  VALUES ('user', ${h.userId}::uuid, 'Synthetic hold', ${adminRow!.id}::uuid,
                          now() + interval '30 days', 'live')`;
      const log = ownLog('backups-held');
      if (!log.ok) throw new Error('unreachable');
      await writeErasureLogEntry(log.target, {
        deletion_id: h.deletionId,
        user_id: h.userId,
        executed_at: new Date().toISOString(),
      });
      const counts = await replayErasures(worker, deps({ log: () => log }), {
        logger: recordingLogger(),
        since: DUMP,
      });
      expect(counts).toMatchObject({ logged: 1, replayed: 0, held: 1, failed: 1 });
      expect((await userOf(h.userId))!.status).toBe('deletion_pending');
    } finally {
      await owner`DELETE FROM legal_holds WHERE requested_by = ${adminRow!.id}::uuid`;
      await owner`DELETE FROM admin_users WHERE id = ${adminRow!.id}::uuid`;
    }
  });
});
