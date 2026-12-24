import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0277_analytics_client_settings.sql (MOD-18-DB-03, P-0978; TRX-753; GAP-MOD18-02):
// `analytics.client` is seeded as decided: public, json, the PostHog vendor, no key or host yet,
// session replay off.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

describe.skipIf(!ready)('0277 · analytics.client', () => {
  test('seeded public, as decided: posthog, no key or host, session replay off', async () => {
    const [row] = await owner<
      {
        value: unknown;
        value_type: string;
        is_public: boolean;
        source_ref: string;
        group_key: string;
      }[]
    >`
      SELECT value, value_type, is_public, source_ref, group_key
        FROM remote_config WHERE key = 'analytics.client'`;
    expect(row).toEqual({
      value: { vendor: 'posthog', project_key: null, host: null, session_replay: false },
      value_type: 'json',
      is_public: true,
      source_ref: 'GAP-MOD18-02',
      group_key: 'analytics',
    });
  });
});
