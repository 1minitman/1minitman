import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  ABUSE_AUTO_RESTRICT_JOB,
  abuseAutoRestrict,
  ALL_SCOPES,
  AUTO_RESTRICT_AUDIT,
  autoRestrictFromHits,
  autoRestrictNote,
  caseSlaMinutes,
  createAbuseAutoRestrict,
  DEFAULT_CASE_SLA_MINUTES,
} from './abuse-auto-restrict';

// `abuse.auto_restrict` (P-0680, TRX-460; GAP-MOD09-30). Every member, rule and hit is this run's
// own and every call names its hits (`onlyHits`), so other suites' hits are untouched.

describe('the job', () => {
  test('is abuse.auto_restrict, closes its signal, and logs the outcome', async () => {
    expect(abuseAutoRestrict.name).toBe(ABUSE_AUTO_RESTRICT_JOB);
    let closed = 0;
    const logger = recordingLogger();
    const job = createAbuseAutoRestrict({
      accountSignal: () => ({
        changed: () => Promise.resolve(),
        close: () => {
          closed += 1;
        },
      }),
    });
    const controller = new AbortController();
    controller.abort();
    await job.handle({}, { database: {} as Database, logger, signal: controller.signal } as never);
    expect(closed).toBe(1);
    expect(logger.lines.find((line) => line.message === 'abuse rule hits handled')?.fields).toEqual(
      { restricted: 0, joined: 0, skipped: 0, rounds: 0 },
    );
  });

  test('the case SLA is the stored minutes, else the 24-hour seed', () => {
    expect(caseSlaMinutes(60)).toBe(60);
    for (const bad of [null, undefined, '60', 0, -5, 1.5]) {
      expect(caseSlaMinutes(bad)).toBe(DEFAULT_CASE_SLA_MINUTES);
    }
  });

  test('the ledger note names each rule, version and surface once, never the text', () => {
    const hit = { id: '1', key: 'money.reports', version: 3, surface: 'report' };
    expect(autoRestrictNote([hit, { ...hit, id: '2' }])).toBe(
      'abuse rule money.reports v3 on report',
    );
  });
});

describe.skipIf(!databaseTestsReady)('abuse.auto_restrict on PostgreSQL', () => {
  let worker: Database;
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
  const members: string[] = [];
  let velocityRule = '';
  let flagRule = '';
  let moneyRule = '';
  let n = 0;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 4 });
    const [v] = await worker.sql<{ id: string }[]>`
      INSERT INTO abuse_rules (key, kind, applies_to, action, threshold, is_active, name)
      VALUES (${`t${run}.velocity`}, 'velocity', '{message}', 'auto_restrict',
              '{"window_seconds": 60, "count": 3}', false, 'Synthetic velocity')
      RETURNING id::text AS id`;
    velocityRule = v!.id;
    const [f] = await worker.sql<{ id: string }[]>`
      INSERT INTO abuse_rules (key, kind, pattern, applies_to, action, is_active, name)
      VALUES (${`t${run}.flag`}, 'keyword', 'zzqq', '{message}', 'flag', false, 'Synthetic flag')
      RETURNING id::text AS id`;
    flagRule = f!.id;
    const [m] = await worker.sql<{ id: string }[]>`
      SELECT id::text AS id FROM abuse_rules WHERE key = 'money.reports'`;
    moneyRule = m!.id;
  });
  afterAll(async () => {
    // `moderation_actions` is append-only (its trigger refuses even ON DELETE SET NULL), so the
    // members and cases it points at stay, synthetic and unread; the rest go.
    await worker.sql`DELETE FROM abuse_rule_hits WHERE user_id = ANY(${members}::uuid[])`;
    await worker.sql`DELETE FROM abuse_rules WHERE id IN (${velocityRule}, ${flagRule})`;
    await worker.sql`DELETE FROM notifications WHERE user_id = ANY(${members}::uuid[])`;
    await worker.sql`
      DELETE FROM users u WHERE u.id = ANY(${members}::uuid[])
         AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)`;
    await worker.close();
  });

  const member = async (status = 'active') => {
    n += 1;
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO users (email, first_name, last_name, status, country)
      VALUES (${`auto.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status}, 'NG')
      RETURNING id`;
    members.push(row!.id);
    return row!.id;
  };
  const hit = async (
    userId: string,
    rule: string,
    action = 'auto_restrict',
    surface = 'message',
  ) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO abuse_rule_hits (rule_id, user_id, surface, action_taken)
      VALUES (${rule}::uuid, ${userId}::uuid, ${surface}, ${action})
      RETURNING id::text AS id`;
    return row!.id;
  };
  const sanction = async (userId: string, kind: string) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, ends_at)
      VALUES (${userId}, ${kind}, 'moderator', 'harassment', now() + interval '5 days')
      RETURNING id::text AS id`;
    return row!.id;
  };
  const restrictionsOf = (userId: string) =>
    worker.sql<
      {
        id: string;
        kind: string;
        source: string;
        reason_code: string;
        member_message_key: string | null;
        scope: string[];
        ends_at: string | null;
        action_id: string | null;
      }[]
    >`
      SELECT id::text AS id, kind::text AS kind, source, reason_code, member_message_key, scope,
             ends_at::text AS ends_at, action_id::text AS action_id
        FROM account_restrictions WHERE user_id = ${userId} AND lifted_at IS NULL
       ORDER BY created_at`;
  const hitsOf = (ids: string[]) =>
    worker.sql<{ id: string; stamped: boolean; restriction_id: string | null }[]>`
      SELECT id::text AS id, restriction_handled_at IS NOT NULL AS stamped,
             restriction_id::text AS restriction_id
        FROM abuse_rule_hits WHERE id = ANY(${`{${ids.join(',')}}`}::bigint[])
       ORDER BY abuse_rule_hits.id`;
  const statusOf = async (userId: string) => {
    const [row] = await worker.sql<{ status: string }[]>`
      SELECT status::text AS status FROM users WHERE id = ${userId}`;
    return row!.status;
  };
  const noticesOf = async (userId: string) =>
    (
      await worker.sql<{ template_code: string }[]>`
        SELECT DISTINCT template_code FROM notifications WHERE user_id = ${userId} ORDER BY template_code`
    ).map((row) => row.template_code);

  // P-1328 (TRX-1102): a failed follow-up is logged with the error's label, never its message.
  test('a failed follow-up after commit is logged by its label; the restriction stands', async () => {
    const who = await member();
    const hits = [await hit(who, velocityRule)];
    const logger = recordingLogger();
    const outcome = await autoRestrictFromHits(worker, {
      onlyHits: hits,
      logger,
      accountSignal: {
        changed: () =>
          Promise.reject(
            Object.assign(new Error('redis down canary.member@example.com +447700900123'), {
              code: 'ECONNRESET',
            }),
          ),
        close: () => {},
      },
    });
    const done = outcome.members[0]!;
    expect(done.outcome).toBe('restricted');
    expect(await statusOf(who)).toBe('restricted');
    expect(
      logger.lines.find((line) => line.message === 'automatic restriction follow-up failed'),
    ).toEqual({
      level: 'warn',
      message: 'automatic restriction follow-up failed',
      fields: { restriction_id: done.restrictionId, error: 'ECONNRESET' },
    });
    expect(JSON.stringify(logger.lines)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(logger.lines)).not.toContain('447700900123');
  });

  test('a hit restricts with no end, opens the review case, sends N21, audits, and is stamped', async () => {
    const who = await member();
    const hits = [await hit(who, velocityRule), await hit(who, velocityRule)];
    const signals: string[] = [];
    const outcome = await autoRestrictFromHits(worker, {
      onlyHits: hits,
      accountSignal: {
        changed: (id, status) => {
          signals.push(`${id}:${status}`);
          return Promise.resolve();
        },
        close: () => {},
      },
    });
    expect(outcome.members).toHaveLength(1);
    const done = outcome.members[0]!;
    expect(done).toMatchObject({
      memberId: who,
      outcome: 'restricted',
      hits: 2,
      status: 'restricted',
    });

    const [restriction, ...more] = await restrictionsOf(who);
    expect(more).toEqual([]);
    expect({ ...restriction, scope: [...restriction!.scope] }).toEqual({
      id: done.restrictionId!,
      kind: 'restricted',
      source: 'rules_engine',
      reason_code: 'abuse_rule',
      member_message_key: 'sanction.abuse_rule',
      scope: [...ALL_SCOPES],
      ends_at: null,
      action_id: expect.any(String),
    });
    expect(await statusOf(who)).toBe('restricted');

    const [ledger] = await worker.sql<
      {
        actor_kind: string;
        admin_id: string | null;
        action: string;
        reason_code: string;
        note: string;
        case_id: string;
      }[]
    >`
      SELECT actor_kind::text AS actor_kind, admin_id::text AS admin_id, action::text AS action,
             reason_code, note, case_id::text AS case_id
        FROM moderation_actions WHERE id = ${restriction!.action_id}`;
    expect({ ...ledger }).toEqual({
      actor_kind: 'system',
      admin_id: null,
      action: 'restrict',
      reason_code: 'abuse_rule',
      note: `abuse rule t${run}.velocity v1 on message`,
      case_id: done.caseId!,
    });

    // The review: on the safety desk's abuse_rule_hit queue, due in 24 hours.
    const [review] = await worker.sql<
      {
        kind: string;
        subject: string;
        source_table: string;
        source_id: string;
        status: string;
        priority: number;
        country: string;
        due_minutes: number;
      }[]
    >`
      SELECT kind::text AS kind, subject_user_id::text AS subject, source_table,
             source_id::text AS source_id, status::text AS status, priority, country::text AS country,
             round(extract(epoch FROM sla_due_at - created_at) / 60)::int AS due_minutes
        FROM moderation_cases WHERE id = ${done.caseId}`;
    expect({ ...review }).toEqual({
      kind: 'abuse_rule_hit',
      subject: who,
      source_table: 'account_restrictions',
      source_id: done.restrictionId!,
      status: 'queued',
      priority: 4,
      country: 'NG',
      due_minutes: 1440,
    });

    expect(await noticesOf(who)).toEqual(['N21']);
    const audit = await worker.sql<
      { action: string; actor_kind: string; before: unknown; after: Record<string, unknown> }[]
    >`
      SELECT action, actor_kind::text AS actor_kind, before, after FROM admin_audit_log
       WHERE target_id = ${who} ORDER BY id`;
    expect(audit.map((row) => ({ ...row }))).toEqual([
      {
        action: AUTO_RESTRICT_AUDIT,
        actor_kind: 'system',
        before: { status: 'active' },
        after: {
          status: 'restricted',
          restriction_id: done.restrictionId,
          reason_code: 'abuse_rule',
          scope: [...ALL_SCOPES],
          ends_at: null,
          source: 'rules_engine',
          case_id: done.caseId,
        },
      },
    ]);
    expect((await hitsOf(hits)).map((row) => ({ ...row }))).toEqual(
      hits.map((id) => ({ id, stamped: true, restriction_id: done.restrictionId })),
    );
    expect(signals).toEqual([`${who}:restricted`]);

    // A second run takes nothing.
    expect((await autoRestrictFromHits(worker, { onlyHits: hits })).members).toEqual([]);
  });

  test('plan rule 8: a money.reports hit is a money_reports restriction', async () => {
    const who = await member();
    const id = await hit(who, moneyRule, 'auto_restrict', 'report');
    const [done] = (await autoRestrictFromHits(worker, { onlyHits: [id] })).members;
    expect(done!.outcome).toBe('restricted');
    const [restriction] = await restrictionsOf(who);
    expect(restriction!.source).toBe('money_reports');
  });

  test('a later hit joins the live restriction: no second restriction, no second N21, the case stays one', async () => {
    const who = await member();
    const first = await hit(who, velocityRule);
    const [made] = (await autoRestrictFromHits(worker, { onlyHits: [first] })).members;
    const later = await hit(who, velocityRule);
    const [joined] = (await autoRestrictFromHits(worker, { onlyHits: [later] })).members;
    expect(joined).toMatchObject({
      outcome: 'joined',
      restrictionId: made!.restrictionId,
      caseId: made!.caseId,
    });
    expect(await restrictionsOf(who)).toHaveLength(1);
    expect(await noticesOf(who)).toEqual(['N21']);
    const [cases] = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM moderation_cases
       WHERE subject_user_id = ${who} AND kind = 'abuse_rule_hit'`;
    expect(cases!.n).toBe(1);
    expect((await hitsOf([later]))[0]!.restriction_id).toBe(made!.restrictionId);
  });

  test("a moderator's live restriction is joined, not replaced, and opens no case", async () => {
    const who = await member('restricted');
    const existing = await sanction(who, 'restricted');
    const id = await hit(who, velocityRule);
    const [done] = (await autoRestrictFromHits(worker, { onlyHits: [id] })).members;
    expect(done).toMatchObject({ outcome: 'joined', restrictionId: existing, caseId: null });
    expect((await restrictionsOf(who)).map((r) => r.id)).toEqual([existing]);
    expect(await noticesOf(who)).toEqual([]);
  });

  test('a suspended member is restricted too, and stays suspended', async () => {
    const who = await member('suspended');
    await sanction(who, 'suspended');
    const id = await hit(who, velocityRule);
    const [done] = (await autoRestrictFromHits(worker, { onlyHits: [id] })).members;
    expect(done).toMatchObject({ outcome: 'restricted', status: 'suspended' });
    expect(await statusOf(who)).toBe('suspended');
  });

  test('banned and deleted members are stamped and left; flag hits and stamped hits are never taken', async () => {
    const banned = await member('banned');
    const deleted = await member('deleted');
    const skipped = [await hit(banned, velocityRule), await hit(deleted, velocityRule)];
    const outcome = await autoRestrictFromHits(worker, { onlyHits: skipped });
    expect(outcome.members.map((m) => m.outcome).sort()).toEqual(['skipped', 'skipped']);
    expect((await hitsOf(skipped)).map((row) => ({ ...row }))).toEqual(
      skipped.map((id) => ({ id, stamped: true, restriction_id: null })),
    );
    expect(await restrictionsOf(banned)).toHaveLength(0);
    expect(await restrictionsOf(deleted)).toHaveLength(0);

    const who = await member();
    const flag = await hit(who, flagRule, 'flag');
    const old = await hit(who, velocityRule);
    // As 0214's backfill leaves a hit recorded before it.
    await worker.sql`
      UPDATE abuse_rule_hits SET restriction_handled_at = created_at WHERE id = ${old}::bigint`;
    expect((await autoRestrictFromHits(worker, { onlyHits: [flag, old] })).members).toEqual([]);
    expect(await restrictionsOf(who)).toHaveLength(0);
    expect(await statusOf(who)).toBe('active');
  });

  test('two runs at once restrict a member once', async () => {
    const who = await member();
    const ids = [await hit(who, velocityRule), await hit(who, velocityRule)];
    const [a, b] = await Promise.all([
      autoRestrictFromHits(worker, { onlyHits: ids }),
      autoRestrictFromHits(worker, { onlyHits: ids }),
    ]);
    const made = [...a.members, ...b.members].filter((m) => m.outcome === 'restricted');
    expect(made).toHaveLength(1);
    expect(await restrictionsOf(who)).toHaveLength(1);
    expect(await noticesOf(who)).toEqual(['N21']);
    expect((await hitsOf(ids)).every((row) => row.stamped)).toBe(true);
  });
});
