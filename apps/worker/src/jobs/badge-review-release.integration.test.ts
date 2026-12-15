import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { claimReleaseStep } from './cases-release-stale';

// MOD-06-WRK-02 (P-0419): the Black Badge queue needs no registration in the shared stale-claim job
// (`cases.release_stale`, TRX-206). Its claim step releases every claimed case of any kind idle past
// `cases.claim_timeout_minutes`, so a `badge_review` claim left by a reviewer goes back to the queue,
// and a fresh one stays with them.
describe.skipIf(!databaseTestsReady)(
  'a stale badge_review claim is released by cases.release_stale',
  () => {
    let worker: Database;
    const adminId = crypto.randomUUID();
    const userId = crypto.randomUUID();

    beforeAll(async () => {
      worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
      await worker.sql`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${adminId}, ${`brr-${adminId}@example.com`}, 'Test Admin', 'Tester', 'active',
              'not-a-real-hash')`;
      await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${userId}, ${`brr-${userId}@example.invalid`}, 'Test', 'active', 10)`;
    });
    afterAll(async () => {
      await worker.sql`DELETE FROM moderation_cases WHERE subject_user_id = ${userId}`;
      await withSharedTablesLock(() => worker.sql`DELETE FROM users WHERE id = ${userId}`);
      await worker.sql`DELETE FROM admin_users WHERE id = ${adminId}`;
      await worker.close();
    });

    const claimedCase = async (claimedHoursAgo: number) => {
      const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, status,
                                    sla_due_at, claimed_by, claimed_at)
      VALUES ('badge_review', ${userId}, 'badge_applications', ${crypto.randomUUID()}, 'claimed',
              now() + interval '1 day', ${adminId},
              now() - make_interval(hours => ${claimedHoursAgo}))
      RETURNING id::text AS id`;
      return row!.id;
    };

    test('the stale claim goes back to the queue; a fresh one stays', async () => {
      const stale = await claimedCase(24 * 7);
      const fresh = await claimedCase(0);
      await claimReleaseStep.run(worker, { logger: recordingLogger() });
      const rows = await worker.sql<{ id: string; status: string; claimed_by: string | null }[]>`
      SELECT id::text AS id, status::text AS status, claimed_by::text AS claimed_by
        FROM moderation_cases WHERE id IN (${stale}, ${fresh})`;
      const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
      expect(byId[stale]).toMatchObject({ status: 'queued', claimed_by: null });
      expect(byId[fresh]).toMatchObject({ status: 'claimed', claimed_by: adminId });
    });
  },
);
