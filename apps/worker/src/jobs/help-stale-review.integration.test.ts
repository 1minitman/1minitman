import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { uuidList } from '../web-uploads/storage';
import { auditMark, auditSince } from '../web-uploads/test-support';
import { countStaleArticles, HELP_STALE_ACTION, helpStaleReview } from './help-stale-review';

// help.stale_review as app_worker (MOD-14-WRK-01, P-0567; TRX-352; plan §9 "Worker": the stale job
// lists a 181-day article; the clock at the 180-day boundary). The count is scoped to this file's
// articles (`onlyIds`); the job's own run counts every published article, which is what it is for.

describe.skipIf(!databaseTestsReady)('help.stale_review', () => {
  let worker: Database;
  const made: string[] = [];

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await worker.sql`DELETE FROM help_articles WHERE id = ANY (${uuidList(made)}::uuid[])`;
    await worker.close();
  });

  const article = async (reviewedDaysAgo: number, status: 'published' | 'draft' = 'published') => {
    const ago = `${reviewedDaysAgo} days`;
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO help_articles (category_id, slug, locale, title, status, last_reviewed_at)
      VALUES ((SELECT min(id) FROM help_categories), ${`p0567-${crypto.randomUUID().slice(0, 12)}`},
              'en', 'Synthetic article', ${status}, now() - ${ago}::interval)
      RETURNING id::text AS id`;
    made.push(row!.id);
    return row!.id;
  };

  test('stale review counts a 181-day article and not a 179-day one, nor a draft, and audits the count', async () => {
    const old = await article(181);
    const recent = await article(179);
    const draft = await article(400, 'draft');
    const mark = await auditMark(worker, HELP_STALE_ACTION);
    const outcome = await countStaleArticles(worker, { onlyIds: [old, recent, draft] });
    expect(outcome).toEqual({ days: 180, fallback: false, stale: 1 });
    const audit = await auditSince(worker, HELP_STALE_ACTION, mark);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_kind: 'system', target_id: null });
    expect(audit[0]!.after).toEqual({ stale: 1, days: 180 });
  });

  test('the job logs the count and the days, nothing else', async () => {
    const logger = recordingLogger();
    await helpStaleReview.handle({}, { database: worker, logger });
    const line = logger.lines.find((l) => l.message === 'help articles due for review');
    expect(Object.keys(line?.fields ?? {}).sort()).toEqual(['days', 'stale']);
    expect(line?.fields?.days).toBe(180);
  });
});
