import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// MOD-11's API gate (P-0774): a rule the schema holds itself; rule 3's catalogue proof is
// migration 0239's (P-0831). Rule 22: a non-member's address is stored sealed (`recipient_enc`)
// with a hash for dedupe (`recipient_hash`), never in a plain column. Read-only, but for one
// refused insert, rolled back.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)("MOD-11's schema rules (P-0774)", () => {
  test('rule 22: a non-member address is held sealed with its hash, never in a plain column', async () => {
    const columns = (
      await owner<{ name: string; type: string }[]>`
        SELECT column_name AS name, data_type AS type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'notifications'`
    ).reduce<Record<string, string>>((all, c) => ({ ...all, [c.name]: c.type }), {});
    expect(columns.recipient_enc).toBe('bytea');
    expect(columns.recipient_hash).toBeDefined();
    expect(
      Object.keys(columns).filter((c) => /email|phone|address|msisdn|recipient$/.test(c)),
    ).toEqual([]);
    // A non-member row with no sealed address is refused (ck_notifications_recipient).
    let code: string | undefined;
    try {
      await owner.begin(async (tx) => {
        await tx`
          INSERT INTO notifications (template_code, channel, locale, recipient_kind)
          SELECT code, 'email', 'en', 'newsletter' FROM notification_templates LIMIT 1`;
      });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe('23514');
  });
});
