import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  NEWSLETTER_PURGE_ACTION,
  newsletterPurge,
  parseDays,
  purgeNewsletter,
  UNCONFIRMED_DAYS_KEY,
  UNSUBSCRIBED_DAYS_KEY,
} from './newsletter-purge';

describe('parseDays', () => {
  test('whole days within the key bounds are taken; anything else stops the run', () => {
    expect(parseDays(UNCONFIRMED_DAYS_KEY, 7)).toBe(7);
    expect(parseDays(UNSUBSCRIBED_DAYS_KEY, 90)).toBe(90);
    for (const value of [0, 31, 7.5, '7', null]) {
      expect(() => parseDays(UNCONFIRMED_DAYS_KEY, value)).toThrow(UNCONFIRMED_DAYS_KEY);
    }
    expect(() => parseDays(UNSUBSCRIBED_DAYS_KEY, 91)).toThrow(UNSUBSCRIBED_DAYS_KEY);
  });
});

// newsletter.purge as app_worker (MOD-11-API-07, P-0559; TRX-344): unconfirmed after 7 days from
// the last confirmation e-mail, unsubscribed after 30 days; bounced and complained stay
// (GAP-MOD11-79). Each run is limited to this file's own rows (`onlyIds`).
describe.skipIf(!databaseTestsReady || !migrationUrl)('newsletter.purge', () => {
  let worker: Database;
  let owner: Database;
  const made: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 1 });
    owner = createDatabase({ url: migrationUrl!, surface: 'worker', appEnv: 'local', max: 1 });
  });

  afterAll(async () => {
    await owner.sql`DELETE FROM newsletter_subscribers WHERE id = ANY(${made}::uuid[])`;
    // The audit log is append-only: the run's audit row stays.
    await Promise.all([worker.close(), owner.close()]);
  });

  /** A subscriber in `status`, its last e-mail or unsubscribe `days` ago. */
  const subscriber = async (status: string, days: number) => {
    const id = crypto.randomUUID();
    const hash = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
    await owner.sql`
      INSERT INTO newsletter_subscribers
        (id, email_hash, status, consent_text_hash, created_at, last_confirm_sent_at,
         unsubscribed_at)
      VALUES (${id}, ${hash}, ${status}::subscriber_status_t, ${hash},
              now() - make_interval(days => ${days + 1}),
              now() - make_interval(days => ${days}),
              ${status === 'pending' || status === 'confirmed' ? null : owner.sql`now() - make_interval(days => ${days})`})`;
    made.push(id);
    return id;
  };

  const exists = async (id: string) =>
    (await owner.sql`SELECT 1 FROM newsletter_subscribers WHERE id = ${id}`).length === 1;

  test('deletes the due rows only, counts them, audits once, and a second run finds nothing', async () => {
    const ids = {
      oldPending: await subscriber('pending', 8),
      freshPending: await subscriber('pending', 6),
      oldLeft: await subscriber('unsubscribed', 31),
      freshLeft: await subscriber('unsubscribed', 29),
      confirmed: await subscriber('confirmed', 400),
      bounced: await subscriber('bounced', 400),
      complained: await subscriber('complained', 400),
    };
    // Bounced and complained rows carry an old e-mail and an old leave date too: only their
    // status keeps them.
    const audits = async () =>
      Number(
        (
          await owner.sql<{ n: string }[]>`
            SELECT count(*)::text AS n FROM admin_audit_log WHERE action = ${NEWSLETTER_PURGE_ACTION}`
        )[0]!.n,
      );
    const outcome = await purgeNewsletter(worker, { onlyIds: made, batchSize: 1 });
    expect(outcome).toEqual({ unconfirmed: 1, unsubscribed: 1 });
    expect({
      oldPending: await exists(ids.oldPending),
      freshPending: await exists(ids.freshPending),
      oldLeft: await exists(ids.oldLeft),
      freshLeft: await exists(ids.freshLeft),
      confirmed: await exists(ids.confirmed),
      bounced: await exists(ids.bounced),
      complained: await exists(ids.complained),
    }).toEqual({
      oldPending: false,
      freshPending: true,
      oldLeft: false,
      freshLeft: true,
      confirmed: true,
      bounced: true,
      complained: true,
    });
    const [audit] = await owner.sql<{ after: unknown; actor: string; target: string | null }[]>`
      SELECT after, actor_kind::text AS actor, target_id AS target FROM admin_audit_log
       WHERE action = ${NEWSLETTER_PURGE_ACTION} ORDER BY created_at DESC LIMIT 1`;
    expect(audit).toEqual({
      after: { unconfirmed: 1, unsubscribed: 1 },
      actor: 'system',
      target: null,
    });
    const before = await audits();
    expect(await purgeNewsletter(worker, { onlyIds: made })).toEqual({
      unconfirmed: 0,
      unsubscribed: 0,
    });
    // Nothing deleted: no audit row.
    expect(await audits()).toBe(before);
  });

  test('the job reads both ages and logs only counts (stopped at once, so it deletes nothing)', async () => {
    const controller = new AbortController();
    controller.abort();
    const logger = recordingLogger();
    // P-1336: nothing deleted, under the registry rule.
    expect(
      await newsletterPurge.handle({}, { database: worker, logger, signal: controller.signal }),
    ).toEqual({ rows_affected: { newsletter: 0 } });
    expect(
      logger.lines.find((line) => line.message === 'newsletter subscribers purged')?.fields,
    ).toEqual({
      unconfirmed: 0,
      unsubscribed: 0,
    });
  });
});
