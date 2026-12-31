import type { ReportCreate } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../platform/errors';
import type { Logger } from '../../platform/logger';
import type { AbuseCheck } from './application/abuse-rules';
import type {
  ReportStore,
  ReportTx,
  ResolvedSubject,
  ScreenshotRow,
} from './application/report-ports';
import { createReports } from './application/reports';
import { asksForMessages, isMoneyReason, slaDueAt } from './domain/reports';

// MOD-09-API-04 (P-0486), unit level: the report flow with a fake store. MOD-09 rules 1–8 as the
// service decides them; the database side is in reports.integration.test.ts and
// packages/db change-set-0100.test.ts.

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const ME = '00000000-0000-4000-8000-000000000001';
const THEM = '00000000-0000-4000-8000-000000000002';
const NOW = new Date('2026-12-14T10:00:00.000Z');

const input = (over: Partial<ReportCreate> = {}): ReportCreate => ({
  subject_type: 'user',
  reported_user_id: THEM,
  context: 'chat_actions',
  reason_key: 'harass',
  include_messages: true,
  also_block: false,
  screenshot_media_ids: [],
  ...over,
});

const harness = (
  over: {
    subject?: ResolvedSubject | null;
    reason?: { severity: number; slaMinutes: number; isActive: boolean } | null;
    screenshots?: ScreenshotRow[];
    conversation?: boolean;
    firstMoney?: boolean;
    abuse?: (check: AbuseCheck) => Promise<{ matches: []; blocked: false }>;
    closed?: { id: string; userA: string; userB: string }[];
    announce?: (conversation: { id: string }, reason: 'blocked', actorId: string) => Promise<void>;
    logger?: Logger;
    screenshotsMax?: () => Promise<number>;
  } = {},
) => {
  const calls: string[] = [];
  const written: Record<string, unknown> = {};
  const evaluated: AbuseCheck[] = [];
  const announced: [string, string, string][] = [];
  const tx: ReportTx = {
    resolveSubject: async () => {
      calls.push('resolve');
      return over.subject === undefined ? { reportedUserId: THEM } : over.subject;
    },
    reason: async () =>
      over.reason === undefined ? { severity: 5, slaMinutes: 60, isActive: true } : over.reason,
    screenshots: async () => over.screenshots ?? [],
    hasConversationWith: async () => over.conversation ?? true,
    insertReport: async (row) => {
      calls.push('insert');
      written.report = row;
      return { id: 'report-1', publicRef: 'R-7', status: 'open' };
    },
    freezeMessages: async () => {
      calls.push('freeze');
      return 3;
    },
    freezeGroupMessages: async () => {
      calls.push('freeze-group');
      return 4;
    },
    openOrJoinGroupCase: async (row) => {
      calls.push(`group-case:${row.groupId}`);
      written.groupCase = row;
      return 'case-g';
    },
    freezeCall: async (_, callId) => void calls.push(`call:${callId}`),
    addScreenshots: async (_, ids) => void calls.push(`shots:${ids.join(',')}`),
    openOrJoinCase: async (row) => {
      calls.push('case');
      written.case = row;
      return 'case-1';
    },
    firstMoneyReportFrom: async () => over.firstMoney ?? true,
    recordMoneySignal: async (id, who) => void calls.push(`signal:${id}:${who}`),
    block: async (who, surface) => {
      calls.push(`block:${who}:${surface}`);
      return over.closed ?? [];
    },
  };
  const store: ReportStore = {
    transaction: async (memberId, run) => {
      expect(memberId).toBe(ME);
      return run(tx);
    },
    listMine: async () => ({ items: [], next_cursor: null, prev_cursor: null, has_more: false }),
  };
  const reports = createReports({
    store,
    abuse: {
      evaluate:
        over.abuse ??
        (async (check) => {
          evaluated.push(check);
          return { matches: [], blocked: false };
        }),
    },
    announce: async (conversation, reason, actorId) => {
      announced.push([conversation.id, reason, actorId]);
      await over.announce?.(conversation, reason, actorId);
    },
    logger: over.logger ?? silent,
    now: () => NOW,
    ...(over.screenshotsMax ? { screenshotsMax: over.screenshotsMax } : {}),
  });
  return { reports, calls, written, evaluated, announced };
};

const problem = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    if (error instanceof ProblemError) return { code: error.code, details: error.details };
    throw error;
  }
  return null;
};

describe('MOD-09-API-04: filing a report', () => {
  test('rule 2: severity and due time come from the reason', async () => {
    const h = harness({ reason: { severity: 4, slaMinutes: 1440, isActive: true } });
    expect(await h.reports.file(ME, input())).toEqual({ public_ref: 'R-7', status: 'open' });
    expect(h.written.report).toMatchObject({
      reportedUserId: THEM,
      severity: 4,
      slaDueAt: new Date('2026-12-15T10:00:00.000Z'),
    });
    expect(slaDueAt(NOW, 60)).toEqual(new Date('2026-12-14T11:00:00.000Z'));
  });

  test('rule 2: an unknown or inactive reason is 422 not_allowed and files nothing', async () => {
    for (const reason of [null, { severity: 3, slaMinutes: 60, isActive: false }]) {
      const h = harness({ reason });
      expect(await problem(() => h.reports.file(ME, input()))).toEqual({
        code: 'validation',
        details: {
          errors: [{ path: 'reason_key', code: 'not_allowed', message: 'Choose another reason' }],
        },
      });
      expect(h.calls).not.toContain('insert');
    }
  });

  test('rule 6: nobody can report themselves (422 self), named or as a subject owner', async () => {
    const named = harness();
    expect(
      await problem(() => named.reports.file(ME, input({ reported_user_id: ME }))),
    ).toMatchObject({
      code: 'validation',
      details: { errors: [{ path: 'reported_user_id', code: 'self' }] },
    });
    expect(named.calls).toEqual([]);
    const owned = harness({ subject: { reportedUserId: ME } });
    expect(
      await problem(() =>
        owned.reports.file(
          ME,
          input({
            subject_type: 'message',
            subject_id: crypto.randomUUID(),
            reported_user_id: undefined,
          }),
        ),
      ),
    ).toMatchObject({ code: 'validation' });
    expect(owned.calls).not.toContain('insert');
  });

  test('rule 1: a subject the caller cannot see is 404 and files nothing', async () => {
    const h = harness({ subject: null });
    expect(await problem(() => h.reports.file(ME, input()))).toEqual({
      code: 'not_found',
      details: {},
    });
    expect(h.calls).toEqual(['resolve']);
  });

  test('rule 3: a chat report with include_messages freezes the messages in the same transaction', async () => {
    const h = harness();
    await h.reports.file(ME, input());
    expect(h.calls).toEqual(['resolve', 'insert', 'freeze', 'case']);
    expect(h.written.report).toMatchObject({ includeMessages: true });
  });

  test('rule 3: include_messages false, a context that is not a chat, or no conversation freeze nothing (GAP-MOD09-36)', async () => {
    for (const [over, conversation] of [
      [{ include_messages: false }, true],
      [{ context: 'spec_profile' as const }, true],
      [{}, false],
    ] as const) {
      const h = harness({ conversation });
      await h.reports.file(ME, input(over));
      expect(h.calls).not.toContain('freeze');
      expect(h.written.report).toMatchObject({ includeMessages: false });
    }
    expect(
      asksForMessages({
        include_messages: true,
        context: 'safety_centre',
        subject_type: 'message',
      }),
    ).toBe(true);
    expect(
      asksForMessages({ include_messages: true, context: 'safety_centre', subject_type: 'user' }),
    ).toBe(false);
  });

  test('rule 3: a call report freezes the call', async () => {
    const h = harness({ subject: { reportedUserId: THEM, callId: 'call-9' } });
    await h.reports.file(
      ME,
      input({ subject_type: 'call', subject_id: crypto.randomUUID(), context: 'call' }),
    );
    expect(h.calls).toContain('call:call-9');
  });

  test('screenshots: at most reports.screenshots_max, read per report; over it is 422 too_long and nothing is read (P-1008)', async () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const shots = ids.map((id) => ({ id, ownedEvidence: true, status: 'active' as const }));
    let most = 2;
    const h = harness({ screenshots: shots, screenshotsMax: () => Promise.resolve(most) });
    expect(await problem(() => h.reports.file(ME, input({ screenshot_media_ids: ids })))).toEqual({
      code: 'validation',
      details: {
        errors: [
          {
            path: 'screenshot_media_ids',
            code: 'too_long',
            message: 'Too many screenshots (at most 2)',
          },
        ],
      },
    });
    expect(h.calls).toEqual([]);
    most = 3;
    expect(await h.reports.file(ME, input({ screenshot_media_ids: ids }))).toMatchObject({
      status: 'open',
    });
  });

  test('screenshots: the caller’s own ready evidence uploads only', async () => {
    const id = crypto.randomUUID();
    const shot = (row: Partial<ScreenshotRow>) => [
      { id, ownedEvidence: true, status: 'active', ...row },
    ];
    const ok = harness({ screenshots: shot({}) });
    await ok.reports.file(ME, input({ screenshot_media_ids: [id] }));
    expect(ok.calls).toContain(`shots:${id}`);
    for (const [screenshots, code] of [
      [shot({ status: 'processing' }), 'media_not_ready'],
      [shot({ status: 'quarantine' }), 'media_not_ready'],
      [shot({ ownedEvidence: false }), 'not_found'],
      [shot({ status: 'rejected' }), 'not_found'],
      [[], 'not_found'],
    ] as const) {
      const h = harness({ screenshots: [...screenshots] });
      expect(
        (await problem(() => h.reports.file(ME, input({ screenshot_media_ids: [id] }))))?.code,
      ).toBe(code);
      expect(h.calls).not.toContain('insert');
    }
  });

  test('rule 5: every report opens or joins a case with its severity and due time', async () => {
    const h = harness({ reason: { severity: 5, slaMinutes: 60, isActive: true } });
    await h.reports.file(ME, input());
    expect(h.written.case).toEqual({
      id: 'report-1',
      reportedUserId: THEM,
      severity: 5,
      slaDueAt: new Date('2026-12-14T11:00:00.000Z'),
    });
  });

  test('rule 7: also_block blocks the reported member in the same transaction, from the report surface', async () => {
    const h = harness();
    await h.reports.file(ME, input({ also_block: true }));
    expect(h.calls.at(-1)).toBe(`block:${THEM}:report`);
  });

  test('rule 7: what the block closed is announced after the report, and a failed frame is only logged', async () => {
    const errors: unknown[] = [];
    const h = harness({
      closed: [{ id: 'conv-1', userA: ME, userB: THEM }],
      // P-1328: a canary in the message; the log line carries the error's name only.
      announce: async () =>
        Promise.reject(new TypeError('gateway down canary.member@example.com +447700900123')),
      logger: { ...silent, error: (...args) => void errors.push(args) },
    });
    expect((await h.reports.file(ME, input({ also_block: true }))).public_ref).toBe('R-7');
    expect(h.announced).toEqual([['conv-1', 'blocked', ME]]);
    expect(errors).toEqual([
      ['closed conversation not announced', { conversation: 'conv-1', error: 'TypeError' }],
    ]);
    expect(JSON.stringify(errors)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(errors)).not.toContain('447700900123');
    const none = harness();
    await none.reports.file(ME, input());
    expect(none.announced).toEqual([]);
  });

  test('rule 8: a money report writes the trust signal and counts once per reporter', async () => {
    const first = harness();
    await first.reports.file(ME, input({ reason_key: 'money' }));
    expect(first.calls).toContain(`signal:report-1:${THEM}`);
    expect(first.evaluated).toEqual([
      { surface: 'report', text: '', locale: 'en', userId: THEM, subjectRef: 'report-1' },
    ]);
    const again = harness({ firstMoney: false });
    await again.reports.file(ME, input({ reason_key: 'money' }));
    expect(again.calls).toContain(`signal:report-1:${THEM}`);
    expect(again.evaluated).toEqual([]);
    const other = harness();
    await other.reports.file(ME, input({ reason_key: 'harass' }));
    expect(other.evaluated).toEqual([]);
    expect(isMoneyReason('money')).toBe(true);
  });

  test('P-0738: a group is about no member: no messages, money signal or block; its reports join one A18 review case', async () => {
    const h = harness({ subject: { reportedUserId: null, groupId: 'group-1' } });
    await h.reports.file(
      ME,
      input({
        subject_type: 'group',
        subject_id: 'group-1',
        reported_user_id: undefined,
        context: 'group_info',
        reason_key: 'money',
        include_messages: true,
        also_block: true,
      }),
    );
    expect(h.calls).toEqual(['resolve', 'insert', 'group-case:group-1']);
    expect(h.written.report).toMatchObject({ reportedUserId: null, includeMessages: false });
    expect(h.evaluated).toEqual([]);
  });

  test('P-0738: a group message with include_messages freezes the room through 0217, not a chat', async () => {
    const h = harness({
      subject: { reportedUserId: THEM, groupMessage: true },
      conversation: false,
    });
    await h.reports.file(
      ME,
      input({
        subject_type: 'group_message',
        subject_id: 'gm-1',
        context: 'group_info',
        include_messages: true,
      }),
    );
    expect(h.calls).toContain('freeze-group');
    expect(h.calls).not.toContain('freeze');
    expect(h.written.report).toMatchObject({ reportedUserId: THEM, includeMessages: true });
  });

  test('rule 8: a failing rule check after the report never fails the report', async () => {
    const errors: unknown[] = [];
    const h = harness({
      // P-1328: a canary in the message; the log line carries the driver code only.
      abuse: async () =>
        Promise.reject(
          Object.assign(new Error('down canary.member@example.com +447700900123'), {
            code: '57014',
          }),
        ),
      logger: { ...silent, error: (...args) => void errors.push(args) },
    });
    expect(await h.reports.file(ME, input({ reason_key: 'money' }))).toEqual({
      public_ref: 'R-7',
      status: 'open',
    });
    expect(errors).toEqual([
      ['money report rule not evaluated', { report: 'report-1', error: '57014' }],
    ]);
    expect(JSON.stringify(errors)).not.toContain('canary.member@example.com');
    expect(JSON.stringify(errors)).not.toContain('447700900123');
  });

  test('the own-reports list comes from the store unchanged', async () => {
    const h = harness();
    expect(await h.reports.listMine(ME, { limit: 20 })).toEqual({
      items: [],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    });
  });
});
