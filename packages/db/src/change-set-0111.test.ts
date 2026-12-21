import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0111_evidence_upload_limits.sql (MOD-04-API-followup-evidence-upload-kind,
// P-0503, TRX-292) on a real database: the evidence limits at the owner's values (14 Dec 2026),
// the profile kinds' upload limits as they were, and the media type CHECK taking a PDF for
// evidence alone (GAP-MOD04-43).

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

/** Inserts one media_assets row of `kind` and `mime` in a rolled-back transaction: 'ok' or the code. */
const insertMedia = async (kind: string, mime: string): Promise<string> => {
  try {
    await owner.begin(async (tx) => {
      const [user] = await tx<{ id: string }[]>`
        INSERT INTO users (email, country)
        VALUES (${`mime.${crypto.randomUUID()}@example.test`}, 'NG') RETURNING id::text AS id`;
      await tx`
        INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes)
        VALUES (${user!.id}::uuid, ${kind}::media_kind_t, ${`u/${user!.id}/x`}, ${mime}, 10)`;
      throw new Rollback();
    });
    return 'error';
  } catch (error) {
    if (error instanceof Rollback) return 'ok';
    return (error as { code?: string }).code ?? 'error';
  }
};

describe.skipIf(!ready)('0111 · evidence upload limits', () => {
  test('appeals.evidence_max is 5 (owner, 14 Dec 2026), public, at least 1, in group safety', async () => {
    const [key] = await owner`
      SELECT value::text AS value, value_type, is_public, min_value, unit, group_key
        FROM remote_config WHERE key = 'appeals.evidence_max'`;
    const shape: Record<string, unknown> = { ...key, min_value: Number(key?.min_value) };
    expect(shape).toEqual({
      value: '5',
      value_type: 'int',
      is_public: true,
      min_value: 1,
      unit: 'files',
      group_key: 'safety',
    });
  });

  test("the upload keys hold the owner's evidence entry; their profile kinds are unchanged; the descriptions say so", async () => {
    const rows = await owner<
      { key: string; kinds: string[]; evidence: unknown; described: boolean }[]
    >`
      SELECT key, ARRAY(SELECT jsonb_object_keys(value) ORDER BY 1) AS kinds,
             value -> 'evidence' AS evidence,
             description LIKE '%cleared to stop evidence uploads (503)%' AS described
        FROM remote_config WHERE key IN ('media.upload.mime_types', 'media.upload.max_bytes')
       ORDER BY key`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      {
        key: 'media.upload.max_bytes',
        // 0228 (P-0803) adds the three messaging kinds (change-set-0228.test.ts).
        kinds: [
          'chat_image',
          'chat_voice',
          'clip',
          'evidence',
          'photo',
          'voice_intro',
          'voice_prompt',
        ],
        evidence: 10485760,
        described: true,
      },
      {
        key: 'media.upload.mime_types',
        // 0228 (P-0803) adds the three messaging kinds (change-set-0228.test.ts).
        kinds: [
          'chat_image',
          'chat_voice',
          'clip',
          'evidence',
          'photo',
          'voice_intro',
          'voice_prompt',
        ],
        evidence: ['image/jpeg', 'image/png', 'image/heic', 'application/pdf'],
        described: true,
      },
    ]);
  });

  test('media_assets takes a PDF for evidence alone; other kinds and non-media types are refused; one validated CHECK', async () => {
    const checks = await owner<{ name: string; validated: boolean }[]>`
      SELECT conname AS name, convalidated AS validated FROM pg_constraint
       WHERE conrelid = 'media_assets'::regclass AND contype = 'c'
         AND pg_get_constraintdef(oid) LIKE '%mime_type ~%'`;
    expect({
      checks: checks.map((row) => ({ ...row })),
      evidencePdf: await insertMedia('evidence', 'application/pdf'),
      evidenceJpeg: await insertMedia('evidence', 'image/jpeg'),
      photoPdf: await insertMedia('photo', 'application/pdf'),
      clipPdf: await insertMedia('clip', 'application/pdf'),
      evidenceText: await insertMedia('evidence', 'text/plain'),
      evidenceZip: await insertMedia('evidence', 'application/zip'),
    }).toEqual({
      checks: [{ name: 'media_assets_mime_type_evidence_check', validated: true }],
      evidencePdf: 'ok',
      evidenceJpeg: 'ok',
      photoPdf: '23514',
      clipPdf: '23514',
      evidenceText: '23514',
      evidenceZip: '23514',
    });
  });
});
