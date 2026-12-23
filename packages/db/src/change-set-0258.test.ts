import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0258_billing_web_app_url.sql (P-0901, TRX-676): the billing web app's base URL,
// a public string key in the billing group, unset until the owner sets it at deploy.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0258: billing.web_app_url', () => {
  test('a public string key in the billing group, seeded null', async () => {
    const [row] = await owner<
      { unset: boolean; type: string; pub: boolean; group: string; ref: string }[]
    >`
      SELECT value = 'null'::jsonb AS unset, value_type::text AS type, is_public AS pub,
             group_key AS group, source_ref AS ref
        FROM remote_config WHERE key = 'billing.web_app_url'`;
    expect({ ...row }).toEqual({
      unset: true,
      type: 'string',
      pub: true,
      group: 'billing',
      ref: 'TRX-676',
    });
  });
});
