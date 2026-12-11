import { afterAll, describe, expect, test } from 'bun:test';
import { ARGUMENT_COPY, translate, type MessageKey } from '@1minitman/i18n';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0038_invite_inviter_team_copy.sql (MOD-01-API-followup-invite-copy-args,
// P-0307) on a real database: every argument copy of `@1minitman/i18n` (`ARGUMENT_COPY`) has a
// published en row, plain text, equal to the bundle and marked provisional for the owner's copy
// review (GAP-MOD11-05). The bootstrap reads `n37.inviter.team` as N37's `name`. Read only.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0038: the inviter copy of N37', () => {
  test('each argument copy is published in en, plain text, as in the bundle', async () => {
    const keys = Object.keys(ARGUMENT_COPY);
    const rows = await owner<
      { key: string; value: string; is_icu: boolean; description: string }[]
    >`
      SELECT key, value, is_icu, description FROM i18n_strings
       WHERE locale = 'en' AND status = 'published' AND key IN ${owner(keys)}
       ORDER BY key`;
    expect(rows.map((row) => row.key)).toEqual([...keys].sort());
    for (const row of rows) {
      expect({ key: row.key, value: row.value }).toEqual({
        key: row.key,
        value: translate('en', row.key as MessageKey),
      });
      expect(row.is_icu).toBe(false);
      expect(row.description).toContain('GAP-MOD11-05');
    }
  });
});
