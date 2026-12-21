import { describe, expect, test } from 'bun:test';
import { MEMBER_SAFETY_ROUTES } from '../routes/member-safety';
import { PROBLEM_CODES_EXTENSION } from '../routes/operation';
import {
  ABUSE_RULE_SURFACES,
  RULE_ACTIONS,
  RULE_KINDS,
  VelocityThresholdSchema,
} from './abuse-rules';
import {
  AbuseRulePackRuleSchema,
  AgeCheckSubmitSchema,
  BLOCK_SURFACES,
  BlockCreateSchema,
  MyReportSchema,
  REPORT_CONTEXTS,
  REPORT_SCREENSHOTS_MAX,
  REPORT_STATUSES,
  REPORT_SUBJECTS,
  ReportCreateSchema,
  ReportRefSchema,
  UNBLOCK_VIA,
} from './safety';
import { readFileSync } from 'node:fs';

// MOD-09-API-01a (P-0481): the member safety contracts. The value lists are compared with the
// baseline schema text, so a drift in either fails here.

const baseline = readFileSync(
  new URL('../../../db/migrations/0001_baseline_v3_4.sql', import.meta.url),
  'utf8',
);
/** The values of `CREATE TYPE name AS ENUM (...)` in the baseline, in order. */
const enumValues = (name: string) => {
  const line = baseline.split('\n').find((l) => l.startsWith(`CREATE TYPE ${name} `));
  return [...(line ?? '').slice((line ?? '').indexOf('(')).matchAll(/'([a-z_0-9]+)'/g)].map(
    (m) => m[1]!,
  );
};
/** The values of a `column ... CHECK (column IN (...))` line of the baseline, in order. */
const checkValues = (table: string, column: string) => {
  const body = baseline.slice(baseline.indexOf(`CREATE TABLE ${table} (`));
  const line = body.split('\n').find((l) => l.trimStart().startsWith(`${column} `)) ?? '';
  return [...line.slice(line.indexOf('IN (')).matchAll(/'([a-z_0-9]+)'/g)].map((m) => m[1]!);
};

describe('value lists match the baseline', () => {
  test('enums', () => {
    expect([...REPORT_SUBJECTS] as string[]).toEqual(enumValues('report_subject_t'));
    expect([...REPORT_CONTEXTS] as string[]).toEqual(enumValues('report_context_t'));
    expect([...REPORT_STATUSES] as string[]).toEqual(enumValues('report_status_t'));
    expect([...RULE_KINDS] as string[]).toEqual(enumValues('rule_kind_t'));
    expect([...RULE_ACTIONS] as string[]).toEqual(enumValues('rule_action_t'));
  });

  test('CHECK lists', () => {
    // The baseline's six, then `blocked_list` from migration 0218 (P-0755); the live CHECK is held
    // equal to BLOCK_SURFACES by the API's blocks integration test.
    expect([...BLOCK_SURFACES] as string[]).toEqual([
      ...checkValues('blocks', 'surface'),
      'blocked_list',
    ]);
    expect([...UNBLOCK_VIA] as string[]).toEqual(checkValues('blocks', 'unblock_via'));
    const appliesTo = baseline.match(
      /applies_to\s+text\[\] NOT NULL CHECK \(applies_to <@ ARRAY\[([^\]]+)\]/,
    );
    expect([...ABUSE_RULE_SURFACES] as string[]).toEqual(
      [...(appliesTo?.[1] ?? '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!),
    );
  });
});

describe('ReportCreateSchema (rules 1–7)', () => {
  const base = {
    subject_type: 'user',
    reported_user_id: crypto.randomUUID(),
    context: 'spec_profile',
    reason_key: 'harass',
  };

  test('a report of a person needs the person; defaults follow the columns', () => {
    const parsed = ReportCreateSchema.parse(base);
    expect(parsed).toMatchObject({
      include_messages: true,
      also_block: false,
      screenshot_media_ids: [],
    });
    const missing = ReportCreateSchema.safeParse({ ...base, reported_user_id: undefined });
    expect(missing.error?.issues.map((i) => i.path.join('.'))).toEqual(['reported_user_id']);
  });

  test('other subjects need their id', () => {
    const message = ReportCreateSchema.safeParse({ ...base, subject_type: 'message' });
    expect(message.error?.issues.map((i) => i.path.join('.'))).toEqual(['subject_id']);
    expect(
      ReportCreateSchema.safeParse({
        ...base,
        subject_type: 'message',
        subject_id: crypto.randomUUID(),
      }).success,
    ).toBe(true);
  });

  test('details at most 1,000 characters; screenshots bounded and distinct; no extra field', () => {
    expect(ReportCreateSchema.safeParse({ ...base, details: 'x'.repeat(1000) }).success).toBe(true);
    expect(ReportCreateSchema.safeParse({ ...base, details: 'x'.repeat(1001) }).success).toBe(
      false,
    );
    const ids = Array.from({ length: REPORT_SCREENSHOTS_MAX + 1 }, () => crypto.randomUUID());
    expect(ReportCreateSchema.safeParse({ ...base, screenshot_media_ids: ids }).success).toBe(
      false,
    );
    const id = crypto.randomUUID();
    const twice = ReportCreateSchema.safeParse({ ...base, screenshot_media_ids: [id, id] });
    expect(twice.error?.issues.map((i) => i.path.join('.'))).toEqual(['screenshot_media_ids']);
    expect(ReportCreateSchema.safeParse({ ...base, reporter_id: id }).success).toBe(false);
  });

  test('a reference is R-n', () => {
    expect(ReportRefSchema.safeParse('R-20418').success).toBe(true);
    expect(ReportRefSchema.safeParse('R-0').success).toBe(false);
    expect(ReportRefSchema.safeParse('A-1').success).toBe(false);
  });

  test("rule 1: one's own report names no member", () => {
    const fields = Object.keys(MyReportSchema.shape);
    expect(fields.some((f) => /user|member|reporter|reported/.test(f))).toBe(false);
  });
});

describe('blocks, age check and the client pack', () => {
  test('a block names a member and a known surface', () => {
    const blocked_user_id = crypto.randomUUID();
    expect(BlockCreateSchema.safeParse({ blocked_user_id, surface: 'chat_actions' }).success).toBe(
      true,
    );
    expect(BlockCreateSchema.safeParse({ blocked_user_id, surface: 'feed' }).success).toBe(false);
  });

  test('an age check sends one media id', () => {
    expect(AgeCheckSubmitSchema.safeParse({ media_id: crypto.randomUUID() }).success).toBe(true);
    expect(AgeCheckSubmitSchema.safeParse({}).success).toBe(false);
  });

  test('the client pack carries keyword and regex rules only (GAP-MOD09-12)', () => {
    const rule = { key: 'contact_details', pattern: 'x', applies_to: ['bio'], locales: [] };
    expect(AbuseRulePackRuleSchema.safeParse({ ...rule, kind: 'keyword' }).success).toBe(true);
    expect(AbuseRulePackRuleSchema.safeParse({ ...rule, kind: 'velocity' }).success).toBe(false);
    expect(Object.keys(AbuseRulePackRuleSchema.shape)).not.toContain('action');
  });

  test('a velocity threshold is a positive count in a positive window', () => {
    expect(VelocityThresholdSchema.safeParse({ window_seconds: 60, count: 3 }).success).toBe(true);
    expect(VelocityThresholdSchema.safeParse({ window_seconds: 0, count: 3 }).success).toBe(false);
  });
});

describe('member safety routes', () => {
  test('seven routes on /v1, in build order', () => {
    expect(MEMBER_SAFETY_ROUTES.map((r) => `${r.method.toUpperCase()} ${r.path}`)).toEqual([
      'POST /reports',
      'GET /me/reports',
      'POST /blocks',
      'DELETE /blocks/{id}',
      'GET /me/blocked',
      'GET /abuse-rules/pack',
      'POST /me/age-check',
    ]);
  });

  test('rule 12: no route can answer `blocked`', () => {
    for (const route of MEMBER_SAFETY_ROUTES) {
      for (const response of Object.values(route.responses)) {
        const codes = (response as Record<string, unknown>)[PROBLEM_CODES_EXTENSION];
        expect(Array.isArray(codes) ? codes : []).not.toContain('blocked');
      }
    }
  });
});
