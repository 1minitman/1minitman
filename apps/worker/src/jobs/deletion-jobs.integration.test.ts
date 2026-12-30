import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import {
  databaseTestsReady,
  locked,
  LOCK_WAIT_MS,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { deletionRemind, runDeletionRemind } from './deletion-remind';
import { runSensitiveErase, sensitiveErase } from './sensitive-erase';

// deletion.remind and sensitive.erase on PostgreSQL, as app_worker (MOD-16-WRK-02, P-0692;
// TRX-469; MOD-16 rules 10 and 19; GAP-MOD16-28). Fixtures are written by the owner login; every
// run is limited to this file's own rows; members are removed under the shared lock (consent rows
// are append-only, so they go in replica mode).

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;

describe.skipIf(!databaseTestsReady || !migrationUrl)(
  'deletion reminder and sensitive erasure',
  () => {
    let worker: Database;
    const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const run = crypto.randomUUID().slice(0, 8);
    const users: string[] = [];
    const orphans: string[] = [];
    let admin = '';
    let n = 0;

    beforeAll(async () => {
      worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
      const [a] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`p0692.${run}@example.com`}, 'Test Admin', 'hold', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`;
      admin = a!.id;
    });

    afterAll(async () => {
      await locked(async () => {
        await owner.begin(async (tx) => {
          await tx`SET LOCAL session_replication_role = replica`;
          if (users.length > 0) {
            await tx`DELETE FROM consent_records WHERE user_id = ANY (${lit(users)}::uuid[])`;
            await tx`DELETE FROM privacy_requests WHERE user_id = ANY (${lit(users)}::uuid[])`;
          }
          if (orphans.length > 0) {
            await tx`DELETE FROM privacy_requests WHERE id = ANY (${lit(orphans)}::uuid[])`;
          }
        });
        await owner.begin(async (tx) => {
          await tx`DELETE FROM legal_holds WHERE requested_by = ${admin}::uuid`;
          if (users.length > 0) {
            await tx`DELETE FROM notifications WHERE user_id = ANY (${lit(users)}::uuid[])`;
            await tx`DELETE FROM users WHERE id = ANY (${lit(users)}::uuid[])`;
          }
        });
      });
      if (admin) await owner`DELETE FROM admin_users WHERE id = ${admin}::uuid`;
      await owner.end();
      await worker.close();
    }, LOCK_WAIT_MS);

    const member = async () => {
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p0692.${run}.${(n += 1)}@example.invalid`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
      users.push(row!.id);
      return row!.id;
    };

    // ---- deletion.remind ------------------------------------------------------------------------

    /** A scheduled deletion due in `inDays` (requested 14 days before, as the schedule CHECK wants). */
    const deletion = async (source: 'member' | 'admin_erase', inDays: number) => {
      const userId = await member();
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO account_deletions (user_id, source, reauth_method, requested_at, scheduled_for)
      VALUES (${userId}::uuid, ${source}, ${source === 'member' ? 'password' : null},
              now() + make_interval(days => ${inDays - 14}::int),
              now() + make_interval(days => ${inDays}::int))
      RETURNING id::text AS id`;
      return { id: row!.id, userId };
    };
    const reminders = async (userId: string) =>
      (
        await owner<{ key: string }[]>`
        SELECT dedupe_key AS key FROM notifications
         WHERE user_id = ${userId}::uuid AND template_code = 'N20' ORDER BY dedupe_key`
      ).map((r) => r.key);
    const sentAt = async (id: string) =>
      (
        await owner<{ sent: boolean }[]>`
      SELECT reminder_sent_at IS NOT NULL AS sent FROM account_deletions WHERE id = ${id}::uuid`
      )[0]?.sent;

    test("deletion.remind: a member's deletion within 7 days gets N20 once; later, console and cancelled ones get none", async () => {
      const soon = await deletion('member', 6);
      const later = await deletion('member', 10);
      const console = await deletion('admin_erase', 1);
      const cancelled = await deletion('member', 5);
      // Already due: erasure.run's, not a reminder's (review of #673).
      const pastDue = await deletion('member', -1);
      await owner`UPDATE account_deletions SET status = 'cancelled', cancelled_at = now()
                WHERE id = ${cancelled.id}::uuid`;
      const scope = [soon.id, later.id, console.id, cancelled.id, pastDue.id];

      expect(await runDeletionRemind(worker, { onlyIds: scope })).toBe(1);
      expect(await reminders(soon.userId)).toEqual([expect.stringMatching(/^n20:.+:day7:email$/)]);
      expect(await sentAt(soon.id)).toBe(true);
      for (const other of [later, console, cancelled, pastDue]) {
        expect(await reminders(other.userId)).toEqual([]);
        expect(await sentAt(other.id)).toBe(false);
      }
      // A second run sends nothing more.
      expect(await runDeletionRemind(worker, { onlyIds: scope })).toBe(0);
      expect(await reminders(soon.userId)).toHaveLength(1);
    });

    test("deletion.remind (P-1083): N20's date is a medium date in the member's locale and time zone", async () => {
      // 23:30 UTC five days from now: still that day in London, already the next day in Lagos.
      const at = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + 5 * 86_400_000);
      at.setUTCHours(23, 30, 0, 0);
      const scheduled = async (locale: string, timeZone?: string) => {
        const userId = await member();
        await owner`UPDATE users SET locale = ${locale} WHERE id = ${userId}::uuid`;
        if (timeZone) {
          await owner`
            INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, timezone)
            VALUES (${userId}::uuid, 'Remind', DATE '1995-01-01', 'woman', 'men', 'long_term', ${timeZone})`;
        }
        const [row] = await owner<{ id: string }[]>`
          INSERT INTO account_deletions (user_id, source, reauth_method, requested_at, scheduled_for)
          VALUES (${userId}::uuid, 'member', 'password', ${new Date(at.getTime() - 14 * 86_400_000)},
                  ${at})
          RETURNING id::text AS id`;
        return { id: row!.id, userId };
      };
      const fr = await scheduled('fr', 'Europe/London');
      const en = await scheduled('en');
      expect(await runDeletionRemind(worker, { onlyIds: [fr.id, en.id] })).toBe(2);
      const dates = async (userId: string) =>
        (
          await owner<{ date: string }[]>`
          SELECT DISTINCT params->>'date' AS date FROM notifications
           WHERE user_id = ${userId}::uuid AND template_code = 'N20'`
        ).map((r) => r.date);
      const medium = (locale: string, timeZone: string) =>
        new Intl.DateTimeFormat(locale, {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          timeZone,
        }).format(at);
      // e.g. "10 janv. 2027" in London for fr; "11 Jan 2027" in Lagos (no profile) for en.
      expect(await dates(fr.userId)).toEqual([medium('fr', 'Europe/London')]);
      expect(await dates(en.userId)).toEqual([medium('en-NG', 'Africa/Lagos')]);
      expect(medium('fr', 'Europe/London')).not.toBe(medium('fr', 'Africa/Lagos'));
    });

    // ---- sensitive.erase ------------------------------------------------------------------------

    const optionOf = async (setKey: string, key: string) =>
      (
        await owner<
          { id: number }[]
        >`SELECT id FROM options WHERE set_key = ${setKey} AND key = ${key}`
      )[0]!.id;
    const answer = (userId: string, setKey: string, optionId: number, at: string) =>
      owner`INSERT INTO profile_answers (user_id, option_id, set_key, created_at)
          VALUES (${userId}::uuid, ${optionId}, ${setKey}, ${at}::timestamptz)`;
    const consent = (userId: string, kind: string, action: string, at: string) =>
      owner`INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
          VALUES (${userId}::uuid, ${kind}::consent_kind_t, ${action}::consent_action_t, 'v1', 'PS',
                  ${at}::timestamptz)`;
    const eraseRequest = async (userId: string, kind: string, at: string) => {
      const [row] = await owner<{ id: string }[]>`
      INSERT INTO privacy_requests (user_id, kind, field, due_at, source, created_at)
      VALUES (${userId}::uuid, 'erase_sensitive', ${kind}, ${at}::timestamptz + interval '30 days',
              'app', ${at}::timestamptz)
      RETURNING id::text AS id`;
      return row!.id;
    };
    const left = async (userId: string) => ({
      answers: (
        await owner<{ set_key: string }[]>`
        SELECT set_key FROM profile_answers WHERE user_id = ${userId}::uuid ORDER BY set_key`
      ).map((r) => r.set_key),
      options: (
        await owner<{ set_key: string }[]>`
        SELECT set_key FROM partner_preference_options WHERE user_id = ${userId}::uuid`
      ).map((r) => r.set_key),
      sections: (
        await owner<{ set_key: string }[]>`
        SELECT set_key FROM partner_preference_sections WHERE user_id = ${userId}::uuid`
      ).map((r) => r.set_key),
    });
    const status = async (id: string) =>
      (
        await owner<{ status: string; done: boolean }[]>`
      SELECT status, completed_at IS NOT NULL AS done FROM privacy_requests WHERE id = ${id}::uuid`
      )[0];

    test("sensitive.erase: the withdrawn kind's answers go, other kinds stay, and the request completes", async () => {
      const userId = await member();
      await answer(userId, 'genotype', await optionOf('genotype', 'as'), '2026-12-01T10:00:00Z');
      await answer(userId, 'faith', await optionOf('faith', 'christian'), '2026-12-01T10:00:00Z');
      await owner`INSERT INTO partner_preference_options (user_id, option_id, set_key)
                VALUES (${userId}::uuid, ${await optionOf('genotype', 'aa')}, 'genotype')`;
      await owner`INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker, updated_at)
                VALUES (${userId}::uuid, 'genotype', true, '2026-12-01T10:00:00Z')`;
      await consent(userId, 'genotype', 'withdrawn', '2026-12-10T10:00:00Z');
      const request = await eraseRequest(userId, 'genotype', '2026-12-10T10:00:00Z');

      const counts = await runSensitiveErase(worker, { onlyRequestIds: [request] });
      expect(counts).toEqual({ completed: 1, erased: 3, held: 0 });
      expect(await left(userId)).toEqual({ answers: ['faith'], options: [], sections: [] });
      expect(await status(request)).toEqual({ status: 'completed', done: true });
      expect(await runSensitiveErase(worker, { onlyRequestIds: [request] })).toEqual({
        completed: 0,
        erased: 0,
        held: 0,
      });
    });

    test('sensitive.erase: an answer and a deal-breaker given after a new grant stay; the timeless options go (GAP-MOD16-28)', async () => {
      const userId = await member();
      await answer(userId, 'genotype', await optionOf('genotype', 'ss'), '2026-12-01T10:00:00Z');
      await consent(userId, 'genotype', 'withdrawn', '2026-12-10T10:00:00Z');
      const request = await eraseRequest(userId, 'genotype', '2026-12-10T10:00:00Z');
      // A new grant, then a new answer and a new deal-breaker, before the job runs.
      await consent(userId, 'genotype', 'granted', '2026-12-11T10:00:00Z');
      await owner`DELETE FROM profile_answers WHERE user_id = ${userId}::uuid`;
      await answer(userId, 'genotype', await optionOf('genotype', 'aa'), '2026-12-11T11:00:00Z');
      await owner`INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker, updated_at)
                VALUES (${userId}::uuid, 'genotype', true, '2026-12-11T11:00:00Z')`;
      await owner`INSERT INTO partner_preference_options (user_id, option_id, set_key)
                VALUES (${userId}::uuid, ${await optionOf('genotype', 'as')}, 'genotype')`;

      expect(await runSensitiveErase(worker, { onlyRequestIds: [request] })).toEqual({
        completed: 1,
        erased: 1,
        held: 0,
      });
      expect(await left(userId)).toEqual({
        answers: ['genotype'],
        options: [],
        sections: ['genotype'],
      });
    });

    test('sensitive.erase: a member under a legal hold keeps everything and the request stays open (rule 19)', async () => {
      const userId = await member();
      await answer(userId, 'faith', await optionOf('faith', 'muslim'), '2026-12-01T10:00:00Z');
      await consent(userId, 'faith', 'withdrawn', '2026-12-10T10:00:00Z');
      const request = await eraseRequest(userId, 'faith', '2026-12-10T10:00:00Z');
      await owner`INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
                VALUES ('user', ${userId}::uuid, 'Synthetic hold', ${admin}::uuid,
                        now() + interval '30 days', 'pending_approval')`;

      expect(await runSensitiveErase(worker, { onlyRequestIds: [request] })).toEqual({
        completed: 0,
        erased: 0,
        held: 1,
      });
      expect(await left(userId)).toEqual({ answers: ['faith'], options: [], sections: [] });
      expect(await status(request)).toEqual({ status: 'open', done: false });
    });

    test('sensitive.erase: a request whose member is gone (user_id nulled) completes with nothing to erase', async () => {
      const userId = await member();
      const request = await eraseRequest(userId, 'faith', '2026-12-10T10:00:00Z');
      await owner`UPDATE privacy_requests SET user_id = NULL WHERE id = ${request}::uuid`;
      orphans.push(request);

      expect(await runSensitiveErase(worker, { onlyRequestIds: [request] })).toEqual({
        completed: 1,
        erased: 0,
        held: 0,
      });
      expect(await status(request)).toEqual({ status: 'completed', done: true });
    });

    test('both jobs stop at once when the run is cancelled, and log nothing', async () => {
      const aborted = AbortSignal.abort();
      for (const job of [deletionRemind, sensitiveErase]) {
        const logger = recordingLogger();
        await job.handle({}, { database: worker, logger, signal: aborted });
        expect(logger.lines).toEqual([]);
      }
    });

    test('sensitive.erase: a lost lock stops the run before the next request, which stays open (P-1300)', async () => {
      const userId = await member();
      await answer(userId, 'genotype', await optionOf('genotype', 'as'), '2026-12-01T10:00:00Z');
      await consent(userId, 'genotype', 'withdrawn', '2026-12-10T10:00:00Z');
      const request = await eraseRequest(userId, 'genotype', '2026-12-10T10:00:00Z');
      await expect(
        runSensitiveErase(worker, {
          onlyRequestIds: [request],
          lockAlive: () => Promise.reject(new Error('lock lost')),
        }),
      ).rejects.toThrow('lock lost');
      expect(await left(userId)).toEqual({ answers: ['genotype'], options: [], sections: [] });
      expect((await status(request))?.done).toBe(false);
      // With the lock held, the retry erases it.
      expect(
        await runSensitiveErase(worker, {
          onlyRequestIds: [request],
          lockAlive: () => Promise.resolve(),
        }),
      ).toMatchObject({ completed: 1 });
    });
  },
);
