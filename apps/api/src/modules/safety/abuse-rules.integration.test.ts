import { checkRulePattern } from '@1minitman/contracts';
import { createDatabase, REMOTE_CONFIG_KEYS } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createLogger } from '../../platform/logger';
import { createRedisRateLimiter } from '../../platform/rate-limit';
import {
  MAX_CHECKED_TEXT,
  postgresAbuseRuleEvaluator,
  postgresAbuseRuleSource,
  type AbuseSurface,
} from './index';

// MOD-09-API-02 (P-0482) on PostgreSQL and Redis: the evaluator as the API wires it. MOD-09 rule 32
// (the seeded contact-detail rule on every surface it must cover), rule 31 (the rows written hold
// no text) and a velocity rule firing on the Nth plain event through the Redis counters
// (GAP-MOD09-29). Test rules use the `test.` key prefix and are deleted at the end with their
// hits and failures; the one member is deleted too.

const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Abuse-rule tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI');
}

const logger = createLogger('error');
const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 })
  : null;
const redis = ready ? new RedisClient(redisUrl!) : null;
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const memberId = crypto.randomUUID();
const VELOCITY_KEY = `test.velocity_${run}`;
const BAD_KEY = `test.complex_${run}`;

describe.skipIf(!ready)('MOD-09-API-02: the abuse-rule evaluator on PostgreSQL and Redis', () => {
  const evaluator = () =>
    postgresAbuseRuleEvaluator({
      database: database!,
      logger,
      limiter: createRedisRateLimiter(redis!),
    });

  beforeAll(async () => {
    await admin!.db.execute(sql`
      INSERT INTO users (id, email, first_name)
      VALUES (${memberId}::uuid, ${`abuse-${run}@example.invalid`}, 'Synthetic')`);
    // A velocity rule on `report` (no surface of the API checks reports yet) and a refused regex
    // on `status_note` that matches nothing, so other suites running at once are unaffected.
    await admin!.db.execute(sql`
      INSERT INTO abuse_rules (key, name, kind, pattern, applies_to, action, threshold)
      VALUES (${VELOCITY_KEY}, 'Test velocity', 'velocity', NULL, '{report}', 'flag',
              '{"window_seconds": 600, "count": 3}'),
             (${BAD_KEY}, 'Test complexity', 'regex', '(a+)+$', '{status_note}', 'flag', '{}')`);
  });

  afterAll(async () => {
    await admin!.db.execute(
      sql`DELETE FROM abuse_rules WHERE key IN (${VELOCITY_KEY}, ${BAD_KEY})`,
    );
    await withSharedTablesLock(
      () => admin!.sql`DELETE FROM users WHERE id = ${memberId}::uuid`,
      adminUrl,
    );
    redis!.close();
    await database!.close();
    await admin!.close();
  }, 120_000);

  test('rule 32: the contact-detail filter covers nicknames, names, bios, job titles, group names and DM notes', async () => {
    const surfaces: AbuseSurface[] = [
      'nickname',
      'first_name',
      'bio',
      'job_title',
      'group_name',
      'dm_note',
    ];
    for (const surface of surfaces) {
      for (const text of ['call 0803 555 0101', 'find me on wa.me/123', 'my insta @someone_x']) {
        const verdict = await evaluator().evaluate(
          { surface, text, locale: 'en' },
          { record: false },
        );
        expect({ surface, text, keys: verdict.matches.map((m) => m.key) }).toEqual({
          surface,
          text,
          keys: expect.arrayContaining(['contact_details']),
        });
        expect(verdict.blocked).toBe(true);
      }
      const clean = await evaluator().evaluate(
        { surface, text: 'Adaeze', locale: 'en' },
        { record: false },
      );
      expect(clean.matches.filter((m) => m.key === 'contact_details')).toEqual([]);
    }
  });

  test('rule 29: every seeded regex rule passes the complexity check as 0098 leaves it', async () => {
    const rows = await admin!.db.execute<{ key: string; pattern: string }>(sql`
      SELECT key, pattern FROM abuse_rules
       WHERE kind = 'regex' AND key IN ('contact_details', 'money.early_chat') ORDER BY key`);
    expect(rows.map((row) => row.key)).toEqual(['contact_details', 'money.early_chat']);
    for (const row of rows) {
      expect({ key: row.key, check: checkRulePattern(row.pattern) }).toEqual({
        key: row.key,
        check: { ok: true },
      });
    }
  });

  test('rule 29: the source reads the regex cap with the rules', async () => {
    const rules = await postgresAbuseRuleSource(database!).activeRules('bio', 'en');
    const contact = rules.find((rule) => rule.key === 'contact_details');
    expect(contact?.regexCap).toBe(5);
  });

  test('rule 31: a hit is stored with ids and enums only, never the text', async () => {
    const subjectRef = crypto.randomUUID();
    const text = 'reach me on 0803 555 0101';
    const verdict = await evaluator().evaluate({
      surface: 'bio',
      text,
      locale: 'en',
      userId: memberId,
      subjectRef,
    });
    expect(verdict.blocked).toBe(true);
    const rows = await admin!.db.execute<Record<string, unknown>>(sql`
      SELECT h.*, r.key FROM abuse_rule_hits h JOIN abuse_rules r ON r.id = h.rule_id
       WHERE h.subject_ref = ${subjectRef}::uuid`);
    expect(rows.map((r) => [r.key, r.surface, r.action_taken, r.user_id])).toEqual([
      ['contact_details', 'bio', 'block_inline', memberId],
    ]);
    expect(JSON.stringify([...rows])).not.toContain('0803');
  });

  test('rule 29 and rule 31: a refused pattern never runs and its failure row holds no text', async () => {
    const verdict = await evaluator().evaluate({
      surface: 'status_note',
      text: `${'a'.repeat(30)}!`,
      locale: 'en',
      userId: memberId,
    });
    expect(verdict.matches.filter((m) => m.key === BAD_KEY)).toEqual([]);
    const rows = await admin!.db.execute<Record<string, unknown>>(sql`
      SELECT f.rule_version, f.surface, f.reason FROM abuse_rule_failures f
        JOIN abuse_rules r ON r.id = f.rule_id WHERE r.key = ${BAD_KEY}`);
    expect([...rows]).toEqual([{ rule_version: 1, surface: 'status_note', reason: 'complexity' }]);
  });

  test('velocity: the rule fires on the 3rd plain event in its window, with no other rule matching', async () => {
    const shared = evaluator();
    const fired: boolean[] = [];
    for (let i = 0; i < 4; i += 1) {
      const verdict = await shared.evaluate({
        surface: 'report',
        text: `plain report ${i}`,
        locale: 'en',
        userId: memberId,
      });
      fired.push(verdict.matches.some((m) => m.key === VELOCITY_KEY));
    }
    expect(fired).toEqual([false, false, true, true]);
    const [count] = await admin!.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM abuse_rule_hits h JOIN abuse_rules r ON r.id = h.rule_id
       WHERE r.key = ${VELOCITY_KEY} AND h.user_id = ${memberId}::uuid`);
    expect(count!.n).toBe(2);
  });

  // Text past MAX_CHECKED_TEXT is not checked (rule 29), so the constant must cover the longest
  // member text: a chat or group message. Raising either ceiling fails here until it follows.
  test('rule 29: MAX_CHECKED_TEXT covers the message length ceilings (config and database)', async () => {
    for (const key of ['chat.message_max_chars', 'groups.message_max_chars'] as const) {
      const { max } = REMOTE_CONFIG_KEYS[key];
      expect({ key, covered: max !== null && max <= MAX_CHECKED_TEXT }).toEqual({
        key,
        covered: true,
      });
    }
    const checks = await admin!.db.execute<{ table: string; definition: string }>(sql`
      SELECT c.conrelid::regclass::text AS table, pg_get_constraintdef(c.oid) AS definition
        FROM pg_constraint c
       WHERE c.contype = 'c'
         AND c.conrelid IN ('messages'::regclass, 'group_messages'::regclass)
         AND pg_get_constraintdef(c.oid) LIKE '%char_length(body) <= %'
       ORDER BY 1`);
    expect(checks.map((check) => check.table)).toEqual(['group_messages', 'messages']);
    for (const check of checks) {
      const at = check.definition.indexOf('<= ') + 3;
      const ceiling = Number.parseInt(check.definition.slice(at), 10);
      expect({ table: check.table, covered: ceiling > 0 && ceiling <= MAX_CHECKED_TEXT }).toEqual({
        table: check.table,
        covered: true,
      });
    }
  });
});
