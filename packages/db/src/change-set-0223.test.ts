import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0223_privacy_request_submission_unique.sql (P-0764, TRX-539, GAP-MOD14-34): one
// privacy request per contact submission; rows without a submission are not covered; the file
// runs a second time. Every case runs as the owner in a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0223_privacy_request_submission_unique.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

describe.skipIf(!ready)('migration 0223: one privacy request per contact submission', () => {
  test('a second request for a submission is refused (23505); requests without one are not; the file runs twice', async () => {
    let states: string[] = [];
    try {
      await owner.begin(async (tx) => {
        await tx.unsafe(MIGRATION);
        const [submission] = await tx<{ id: string }[]>`
          INSERT INTO contact_submissions (kind, name, email, message, retention_until)
          VALUES ('data_request', 'Synthetic', 'c0223@example.invalid', 'Synthetic',
                  now() + interval '30 days')
          RETURNING id::text AS id`;
        const insert = (submissionId: string | null) =>
          tx.savepoint(
            (sp) => sp`
              INSERT INTO privacy_requests (kind, source, contact_email, contact_submission_id, due_at)
              VALUES ('access', 'web_form', 'c0223@example.invalid', ${submissionId}::uuid,
                      now() + interval '30 days')`,
          );
        const state = (run: () => Promise<unknown>) =>
          run().then(
            () => 'ok',
            (error: { code?: string }) => error.code ?? 'error',
          );
        states = [
          await state(() => insert(submission!.id)),
          await state(() => insert(submission!.id)),
          await state(() => insert(null)),
          await state(() => insert(null)),
        ];
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(states).toEqual(['ok', '23505', 'ok', 'ok']);
  });
});
