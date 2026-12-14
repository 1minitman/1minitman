import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0111_evidence_upload_limits.sql (MOD-04-API-followup-evidence-upload-kind,
// P-0503, TRX-292) on a real database: the evidence limits are not set anywhere (owner items),
// and the profile kinds' upload limits are as they were.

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

describe.skipIf(!ready)('0111 · evidence upload limits', () => {
  test('appeals.evidence_max is not set (JSON null), public, at least 1, in group safety', async () => {
    const [key] = await owner`
      SELECT jsonb_typeof(value) AS type, value_type, is_public, min_value, unit, group_key
        FROM remote_config WHERE key = 'appeals.evidence_max'`;
    const shape: Record<string, unknown> = { ...key, min_value: Number(key?.min_value) };
    expect(shape).toEqual({
      type: 'null',
      value_type: 'int',
      is_public: true,
      min_value: 1,
      unit: 'files',
      group_key: 'safety',
    });
  });

  test('the upload keys hold no evidence entry yet; their profile kinds are unchanged; the descriptions say so', async () => {
    const rows = await owner<
      { key: string; kinds: string[]; evidence: boolean; described: boolean }[]
    >`
      SELECT key, ARRAY(SELECT jsonb_object_keys(value) ORDER BY 1) AS kinds,
             value ? 'evidence' AS evidence, description LIKE '%evidence uploads answer 503%' AS described
        FROM remote_config WHERE key IN ('media.upload.mime_types', 'media.upload.max_bytes')
       ORDER BY key`;
    expect(rows.map((row) => ({ ...row }))).toEqual(
      ['media.upload.max_bytes', 'media.upload.mime_types'].map((key) => ({
        key,
        kinds: ['clip', 'photo', 'voice_prompt'],
        evidence: false,
        described: true,
      })),
    );
  });
});
