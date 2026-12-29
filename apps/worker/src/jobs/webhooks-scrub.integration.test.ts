import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { scrubWebhookEvents, webhooksScrub } from './webhooks-scrub';

// P-1037 (TRX-813; migration 0305): webhooks.scrub on PostgreSQL as app_worker. The rows are this
// file's own (run-unique event ids); the suites share one database, so every assertion is about
// them.

describe.skipIf(!databaseTestsReady || !migrationUrl)('webhooks.scrub', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const run = crypto.randomUUID().slice(0, 8);
  const ids: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
  });
  afterAll(async () => {
    await owner`DELETE FROM webhook_events WHERE id = ANY(${ids}::uuid[])`;
    await owner`UPDATE remote_config SET value = '180'::jsonb WHERE key = 'webhooks.retention_days'`;
    await owner.end();
    await worker.close();
  });

  const row = async (values: {
    status: string;
    daysAgo: number;
    verified?: boolean;
  }): Promise<string> => {
    const [r] = await owner<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, status,
                                  last_error, attempts, attempt_log, received_at)
      VALUES ('flutterwave', ${`p1037.${run}.${crypto.randomUUID()}`}, 'charge.completed',
              ${values.verified ?? true},
              '{"data": {"customer": {"email": "someone@example.invalid"}}}'::jsonb, ${values.status},
              'a vendor said something', 2, '[{"error": "timeout"}]'::jsonb,
              now() - make_interval(days => ${values.daysAgo}::int))
      RETURNING id::text AS id`;
    ids.push(r!.id);
    return r!.id;
  };
  const read = async (id: string) =>
    (
      await owner<
        {
          payload: unknown;
          last_error: string | null;
          scrubbed: boolean;
          status: string;
          attempts: number;
          log: unknown;
          event_type: string;
        }[]
      >`SELECT payload, last_error, scrubbed_at IS NOT NULL AS scrubbed, status, attempts,
               attempt_log AS log, event_type
          FROM webhook_events WHERE id = ${id}::uuid`
    )[0]!;

  test('past the window a done row (processed, failed, ignored) is emptied and kept; a waiting one, a recent one and the row itself stay', async () => {
    const processed = await row({ status: 'processed', daysAgo: 181 });
    const failed = await row({ status: 'failed', daysAgo: 181 });
    const ignored = await row({ status: 'ignored', daysAgo: 181 });
    const waiting = await row({ status: 'received', daysAgo: 400 });
    const recent = await row({ status: 'processed', daysAgo: 179 });
    const unverified = await row({ status: 'ignored', daysAgo: 0, verified: false });
    const outcome = await scrubWebhookEvents(worker);
    expect(outcome.days).toBe(180);
    for (const id of [processed, failed, ignored, unverified]) {
      expect(await read(id)).toMatchObject({
        payload: {},
        last_error: null,
        scrubbed: true,
        attempts: 2,
        log: [{ error: 'timeout' }],
        event_type: 'charge.completed',
      });
    }
    for (const id of [waiting, recent]) {
      expect(await read(id)).toMatchObject({
        scrubbed: false,
        last_error: 'a vendor said something',
      });
    }
    expect((await read(failed)).status).toBe('failed');
  });

  test('the window is webhooks.retention_days, read when the run starts; out of bounds reads 180', async () => {
    const forty = await row({ status: 'processed', daysAgo: 40 });
    await owner`UPDATE remote_config SET value = '30'::jsonb WHERE key = 'webhooks.retention_days'`;
    expect((await scrubWebhookEvents(worker)).days).toBe(30);
    expect((await read(forty)).scrubbed).toBe(true);
    await owner`UPDATE remote_config SET value = '5'::jsonb WHERE key = 'webhooks.retention_days'`;
    expect((await scrubWebhookEvents(worker)).days).toBe(180);
  });

  test('the job runs the pass and logs the count, never a payload', async () => {
    await row({ status: 'processed', daysAgo: 200 });
    const logger = recordingLogger();
    await webhooksScrub.handle({}, { database: worker, logger });
    const line = logger.lines.find((e) => e.message === 'webhooks.scrub finished');
    expect(line?.fields).toMatchObject({ days: 180 });
    expect(JSON.stringify(logger.lines)).not.toContain('example.invalid');
  });
});
