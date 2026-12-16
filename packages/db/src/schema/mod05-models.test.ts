import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withAdminTx } from '../transactions';
import {
  accountRestrictions,
  appeals,
  moderationActions,
  moderationCases,
  CASE_QA_VERDICTS,
  RESTRICTION_SCOPES,
  RESTRICTION_SOURCES,
  REVERIFICATION_STATUSES,
  type RestrictionScope,
  reverificationRequests,
  users,
} from './index';

// MOD-05-DB-01: the member-administration models read and write their tables on PostgreSQL 16,
// and the constraints the module leans on hold in the database whatever the API does
// [1MM-STD-01 §3.3 Models]: uq_restriction_live, the suspension and ban CHECKs, ck_restr_scope,
// ck_appeal_target and ck_appeal_decision. The admin login is used with app.env = staging. Every
// row is synthetic and written in a transaction that is rolled back (moderation_actions is
// append-only, so nothing could be deleted afterwards).
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

const TABLES: PgTable[] = [
  moderationCases,
  moderationActions,
  accountRestrictions,
  appeals,
  reverificationRequests,
];

/** The checks of migration 0001 that have no name of their own, as PostgreSQL named them. */
const SUSPENSION_CHECK = '23514 account_restrictions_check';
const BAN_CHECK = '23514 account_restrictions_check1';
const ENDS_AFTER_STARTS = '23514 account_restrictions_check2';

describe.skipIf(!ready)('MOD-05 member-administration models on PostgreSQL', () => {
  let admin: Database;
  const suffix = crypto.randomUUID().slice(0, 8);

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  /**
   * Runs `query` under a savepoint of `tx`: 'ok' (its rows stay in `tx`), or the error's SQLSTATE
   * and constraint name (its rows are undone, and `tx` goes on).
   */
  const attempt = async (tx: Tx, query: (sp: Tx) => Promise<unknown>): Promise<string> => {
    try {
      await tx.transaction(async (sp) => {
        await query(sp);
      });
      return 'ok';
    } catch (error) {
      for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
        const { code, constraint_name: constraint } = e as {
          code?: string;
          constraint_name?: string;
        };
        if (code) return constraint ? `${code} ${constraint}` : code;
      }
      throw error;
    }
  };

  let members = 0;
  /** A synthetic member, inside `tx`. */
  const member = async (tx: Tx): Promise<string> => {
    members += 1;
    const [row] = await tx
      .insert(users)
      .values({ email: `db-test-mod05-${suffix}-${members}@example.com` })
      .returning({ id: users.id });
    return row?.id ?? '';
  };

  /** A system warning on `userId`, inside `tx`. */
  const warning = async (tx: Tx, userId: string): Promise<string> => {
    const [row] = await tx
      .insert(moderationActions)
      .values({
        actorKind: 'system',
        targetUserId: userId,
        targetType: 'user',
        targetId: userId,
        action: 'warn',
        reasonCode: 'harass',
      })
      .returning({ id: moderationActions.id });
    return row?.id ?? '';
  };

  const restrict = (
    userId: string,
    values: Partial<typeof accountRestrictions.$inferInsert> = {},
  ): typeof accountRestrictions.$inferInsert => ({
    userId,
    kind: 'restricted',
    source: 'moderator',
    reasonCode: 'harass',
    ...values,
  });

  const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'db-tests',
    });
  });
  afterAll(() => admin.close());

  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: every model column can be selected',
    async (_name, table) => {
      expect(await admin.db.select().from(table).limit(0)).toBeInstanceOf(Array);
    },
  );

  test('every table: insert through the model, read back with the defaults', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const [kase] = await tx
        .insert(moderationCases)
        .values({
          kind: 'appeal',
          subjectUserId: userId,
          sourceTable: 'appeals',
          sourceId: crypto.randomUUID(),
          slaDueAt: hours(48),
        })
        .returning();
      const actionId = await warning(tx, userId);
      const [action] = await tx
        .select()
        .from(moderationActions)
        .where(eq(moderationActions.id, actionId));
      const [restriction] = await tx.insert(accountRestrictions).values(restrict(userId)).returning();
      const [appeal] = await tx
        .insert(appeals)
        .values({ userId, restrictionId: restriction?.id, text: 'My side', caseId: kase?.id })
        .returning();
      return { kase, action, restriction, appeal };
    });

    expect(seen.kase).toMatchObject({
      kind: 'appeal',
      priority: 3,
      status: 'queued',
      decision: null,
      autoDecided: false,
      sampledForQa: false,
      qaVerdict: null,
    });
    expect(seen.kase?.createdAt).toBeInstanceOf(Date);
    expect(seen.action).toMatchObject({
      actorKind: 'system',
      action: 'warn',
      adminId: null,
      ladderSuggestion: null,
    });
    expect(seen.restriction).toMatchObject({
      kind: 'restricted',
      scope: [...RESTRICTION_SCOPES],
      endsAt: null,
      liftedAt: null,
      paidDaysCredited: 0,
    });
    expect(seen.restriction?.startsAt).toBeInstanceOf(Date);
    expect(seen.appeal).toMatchObject({ status: 'submitted', moderationActionId: null });
    expect(seen.appeal?.publicRef).toMatch(/^A-\d+$/);
  });

  test('reverification_requests: insert, read back with defaults; one open request per member', async () => {
    const seen = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const [staff] = (await tx.execute(
        sql`INSERT INTO admin_users (email, full_name, display_name)
            VALUES (${`mod05.${suffix}@1minit.com`}, 'Synthetic Admin', 'synthetic')
            RETURNING id`,
      )) as unknown as { id: string }[];
      const request = { userId, requestedBy: staff?.id ?? '', reasonCode: 'face_mismatch' };
      const [first] = await tx.insert(reverificationRequests).values(request).returning();
      const second = await attempt(tx, (sp) => sp.insert(reverificationRequests).values(request));
      return { first, second };
    });
    expect(seen.first).toMatchObject({ status: 'open', note: null, completedAt: null });
    expect(seen.second).toBe('23505 uq_reverify_open');
  });

  test('uq_restriction_live: one live row per member and kind; lifting frees the kind', async () => {
    const results = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const first = await attempt(tx, (sp) => sp.insert(accountRestrictions).values(restrict(userId)));
      const sameKind = await attempt(tx, (sp) =>
        sp.insert(accountRestrictions).values(restrict(userId)),
      );
      const otherKind = await attempt(tx, (sp) =>
        sp
          .insert(accountRestrictions)
          .values(restrict(userId, { kind: 'suspended', endsAt: hours(24 * 7) })),
      );
      await tx
        .update(accountRestrictions)
        .set({ liftedAt: new Date() })
        .where(eq(accountRestrictions.userId, userId));
      const afterLift = await attempt(tx, (sp) =>
        sp.insert(accountRestrictions).values(restrict(userId)),
      );
      return { first, sameKind, otherKind, afterLift };
    });
    expect(results).toEqual({
      first: 'ok',
      sameKind: '23505 uq_restriction_live',
      otherKind: 'ok',
      afterLift: 'ok',
    });
  });

  test('a suspension needs ends_at or a permanent reason; a ban has no ends_at; ends_at is after starts_at', async () => {
    const results = await rolledBack(async (tx) => {
      // A member of its own for each row, so no accepted row meets uq_restriction_live.
      const insert = async (values: Partial<typeof accountRestrictions.$inferInsert>) => {
        const userId = await member(tx);
        return attempt(tx, (sp) => sp.insert(accountRestrictions).values(restrict(userId, values)));
      };
      // One instant for both ends: two hours(1) calls read the clock twice and can differ by a
      // millisecond, so the row would pass the ends_at > starts_at CHECK (P-0590).
      const sameInstant = hours(1);
      return [
        await insert({ kind: 'suspended' }),
        await insert({ kind: 'suspended', reasonCode: 'minor_permanent' }),
        await insert({ kind: 'suspended', reasonCode: 'permanent_minor' }),
        await insert({ kind: 'suspended', endsAt: hours(24 * 30) }),
        await insert({ kind: 'banned', endsAt: hours(24) }),
        await insert({ kind: 'banned' }),
        await insert({ startsAt: hours(2), endsAt: hours(1) }),
        await insert({ startsAt: sameInstant, endsAt: sameInstant }),
        await insert({ startsAt: hours(1), endsAt: hours(2) }),
      ];
    });
    expect(results).toEqual([
      SUSPENSION_CHECK,
      SUSPENSION_CHECK,
      'ok',
      'ok',
      BAN_CHECK,
      'ok',
      ENDS_AFTER_STARTS,
      ENDS_AFTER_STARTS,
      'ok',
    ]);
  });

  test('ck_restr_scope: only the five scopes, at least one; the default is all five', async () => {
    const results = await rolledBack(async (tx) => {
      const insert = async (scope?: string[]) => {
        const userId = await member(tx);
        return attempt(tx, (sp) =>
          sp
            .insert(accountRestrictions)
            .values(restrict(userId, scope ? { scope: scope as RestrictionScope[] } : {})),
        );
      };
      return [
        await insert(),
        await insert([...RESTRICTION_SCOPES]),
        await insert(['discovery']),
        await insert(['spotlight', 'group_posts']),
        await insert(['discovery', 'payments']),
        await insert(['unknown']),
        await insert([]),
      ];
    });
    const refused = '23514 ck_restr_scope';
    expect(results).toEqual(['ok', 'ok', 'ok', 'ok', refused, refused, refused]);
  });

  /**
   * The values a CHECK of 0001 allows for one text column (`col = ANY (ARRAY[...])` or
   * `col <@ ARRAY[...]`), read back from the database, so the model's value lists cannot drift
   * from the SQL (review of #387).
   */
  const checkValues = (table: string, column: string): Promise<string[]> =>
    rolledBack(async (tx) => {
      const rows = await tx.execute<{ def: string }>(sql`
        SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid = ${table}::regclass AND contype = 'c'`);
      const pattern = new RegExp(`\\(?${column}\\)? (?:= ANY \\(|<@ )ARRAY\\[([^\\]]*)\\]`);
      const lists = rows.flatMap(({ def }) => {
        const match = pattern.exec(def);
        return match?.[1] ? [match[1]] : [];
      });
      expect(lists).toHaveLength(1);
      return [...lists[0]!.matchAll(/'([^']*)'/g)].map((m) => m[1]!).sort();
    });

  test.each([
    ['account_restrictions', 'scope', RESTRICTION_SCOPES],
    ['account_restrictions', 'source', RESTRICTION_SOURCES],
    ['moderation_cases', 'qa_verdict', CASE_QA_VERDICTS],
    ['reverification_requests', 'status', REVERIFICATION_STATUSES],
  ] as const)('the %s.%s value list is exactly what its CHECK allows', async (table, column, values) => {
    expect(await checkValues(table, column)).toEqual([...values].sort());
  });

  test('ck_appeal_target: exactly one of restriction and action, each appealed once', async () => {
    const results = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const [restriction] = await tx
        .insert(accountRestrictions)
        .values(restrict(userId))
        .returning({ id: accountRestrictions.id });
      const restrictionId = restriction?.id ?? '';
      const actionId = await warning(tx, userId);
      const otherActionId = await warning(tx, userId);
      const appeal = (target: { restrictionId?: string; moderationActionId?: string }) =>
        attempt(tx, (sp) => sp.insert(appeals).values({ userId, text: 'My side', ...target }));
      return {
        neither: await appeal({}),
        both: await appeal({ restrictionId, moderationActionId: otherActionId }),
        restriction: await appeal({ restrictionId }),
        restrictionAgain: await appeal({ restrictionId }),
        action: await appeal({ moderationActionId: actionId }),
        actionAgain: await appeal({ moderationActionId: actionId }),
      };
    });
    expect(results).toEqual({
      neither: '23514 ck_appeal_target',
      both: '23514 ck_appeal_target',
      restriction: 'ok',
      restrictionAgain: '23505 appeals_restriction_id_key',
      action: 'ok',
      actionAgain: '23505 appeals_moderation_action_id_key',
    });
  });

  test('ck_appeal_decision: upheld and overturned need the member message and the note', async () => {
    const results = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const appeal = async (values: Partial<typeof appeals.$inferInsert>) => {
        const moderationActionId = await warning(tx, userId);
        return attempt(tx, (sp) =>
          sp.insert(appeals).values({ userId, moderationActionId, text: 'My side', ...values }),
        );
      };
      const decision = { memberMessageKey: 'appeal.decided.upheld', decisionNote: 'Checked' };
      return [
        await appeal({ status: 'upheld' }),
        await appeal({ status: 'upheld', memberMessageKey: decision.memberMessageKey }),
        await appeal({ status: 'overturned', decisionNote: decision.decisionNote }),
        await appeal({ status: 'upheld', ...decision }),
        await appeal({ status: 'overturned', ...decision }),
        await appeal({ status: 'in_review' }),
        await appeal({ status: 'withdrawn' }),
      ];
    });
    const refused = '23514 ck_appeal_decision';
    expect(results).toEqual([refused, refused, refused, 'ok', 'ok', 'ok', 'ok']);
  });

  test('public_ref is A-n from appeal_ref_seq, one number per appeal', async () => {
    const refs = await rolledBack(async (tx) => {
      const userId = await member(tx);
      const rows = [];
      for (let i = 0; i < 2; i += 1) {
        const moderationActionId = await warning(tx, userId);
        const [row] = await tx
          .insert(appeals)
          .values({ userId, moderationActionId, text: 'My side' })
          .returning({ publicRef: appeals.publicRef });
        rows.push(row?.publicRef ?? '');
      }
      return rows;
    });
    for (const ref of refs) expect(ref).toMatch(/^A-\d+$/);
    const [first, second] = refs.map((ref) => Number(ref.slice(2)));
    expect(first).toBeGreaterThanOrEqual(200);
    expect(second).toBeGreaterThan(first ?? 0);
  });
});
