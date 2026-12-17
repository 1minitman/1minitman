import { createDatabase } from '@1minitman/db';
import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { postgresRulePackSource } from './index';

// MOD-09-API-02b (P-0489, TRX-281) on PostgreSQL: the pack reads the active `block_inline` text
// rules, and its version (the ETag) follows every change of them through 0098's version trigger
// with no cache to clear. Test rules use the `test.` key prefix on `group_rule` and are deleted.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(memberUrl && adminUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) throw new Error('Rule pack tests need DATABASE_URL and ADMIN_DATABASE_URL in CI');

const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const KEY = `test.pack_${run}`;
const FLAG_KEY = `test.packflag_${run}`;

describe.skipIf(!ready)('the client rule pack on PostgreSQL', () => {
  const member = ready
    ? createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 1 })
    : null;
  const admin = ready
    ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 1 })
    : null;
  const source = () => postgresRulePackSource(member!);

  afterAll(async () => {
    await admin!.db.execute(sql`DELETE FROM abuse_rules WHERE key IN (${KEY}, ${FLAG_KEY})`);
    await member!.close();
    await admin!.close();
  });

  test('the seeded block_inline rules are served; others are not', async () => {
    const pack = await source().pack();
    const keys = pack.rules.map((r) => r.key);
    expect(keys).toEqual(
      expect.arrayContaining(['contact_details', 'money.early_chat', 'reserved_names']),
    );
    expect(keys.filter((k) => k === 'money.reports')).toEqual([]);
  });

  test('a rule added, edited or made inactive changes the version; a flag rule does not enter it', async () => {
    const before = (await source().pack()).version;
    await admin!.db.execute(sql`
      INSERT INTO abuse_rules (key, kind, pattern, applies_to, action)
      VALUES (${FLAG_KEY}, 'keyword', 'flagword', '{group_rule}', 'flag')`);
    const withFlag = await source().pack();
    expect(withFlag.version).toBe(before);
    expect(withFlag.rules.map((r) => r.key)).not.toContain(FLAG_KEY);

    await admin!.db.execute(sql`
      INSERT INTO abuse_rules (key, kind, pattern, applies_to, action)
      VALUES (${KEY}, 'keyword', 'packword', '{group_rule}', 'block_inline')`);
    const added = await source().pack();
    expect(added.version).not.toBe(before);
    expect(added.rules.find((r) => r.key === KEY)).toEqual({
      key: KEY,
      kind: 'keyword',
      pattern: 'packword',
      applies_to: ['group_rule'],
      locales: [],
    });

    await admin!.db.execute(sql`UPDATE abuse_rules SET pattern = 'packword2' WHERE key = ${KEY}`);
    const edited = await source().pack();
    expect(edited.version).not.toBe(added.version);

    await admin!.db.execute(sql`UPDATE abuse_rules SET is_active = false WHERE key = ${KEY}`);
    const inactive = await source().pack();
    expect(inactive.version).not.toBe(edited.version);
    expect(inactive.rules.map((r) => r.key)).not.toContain(KEY);
  });
});
