import { CASE_DECISIONS } from '@1minitman/contracts';
import { describe, expect, it } from 'vitest';
import {
  adminReasonOk,
  canDecide,
  decideBody,
  draftProblems,
  emptyDraft,
  offeredDecisions,
  reasonsFor,
  type AdminCaseDetail,
  type CaseReason,
} from './case-decide';

const reason = (over: Partial<CaseReason> & Pick<CaseReason, 'code'>): CaseReason => ({
  category: 'harass',
  label_key: `reasons.${over.code}`,
  member_message_key: 'sanction.message.harassment',
  is_permanent: false,
  allowed_actions: ['dismiss', 'warn', 'restrict', 'suspend', 'ban', 'escalate'],
  ...over,
});
const REASONS: CaseReason[] = [
  reason({ code: 'harassment' }),
  reason({
    code: 'minor',
    category: 'minor',
    member_message_key: 'sanction.message.minor',
    allowed_actions: ['dismiss', 'ban', 'escalate'],
  }),
  reason({
    code: 'spam_quiet',
    category: 'other',
    member_message_key: null,
    allowed_actions: ['dismiss', 'warn', 'ban', 'escalate'],
  }),
];

describe('A14 decide panel (P-0789)', () => {
  it('offers a decision only when a reason allows it, and the reasons that allow it', () => {
    expect(offeredDecisions(REASONS, CASE_DECISIONS)).toEqual([
      'dismiss',
      'warn',
      'restrict',
      'suspend',
      'ban',
      'escalate',
    ]);
    expect(reasonsFor(REASONS, 'restrict').map((r) => r.code)).toEqual(['harassment']);
    expect(reasonsFor(REASONS, 'ban').map((r) => r.code)).toEqual([
      'harassment',
      'minor',
      'spam_quiet',
    ]);
    expect(reasonsFor(REASONS, '')).toEqual([]);
  });

  it('a draft needs a decision, a reason that allows it, and a member message when it acts on the member', () => {
    expect(draftProblems(emptyDraft(), REASONS)).toEqual(['decision']);
    const draft = { ...emptyDraft(), decision: 'warn' as const };
    expect(draftProblems(draft, REASONS)).toEqual(['reason_code']);
    // A reason that does not allow the decision is no reason for it.
    expect(draftProblems({ ...draft, reasonCode: 'minor' }, REASONS)).toEqual(['reason_code']);
    expect(draftProblems({ ...draft, reasonCode: 'spam_quiet' }, REASONS)).toEqual([
      'no_member_message',
    ]);
    expect(draftProblems({ ...draft, reasonCode: 'harassment' }, REASONS)).toEqual([]);
    // Dismiss does not act on the member: no message needed.
    expect(
      draftProblems({ ...draft, decision: 'dismiss', reasonCode: 'spam_quiet' }, REASONS),
    ).toEqual([]);
  });

  it('a length is whole hours from 1 to 87,600, or empty for open-ended', () => {
    const draft = { ...emptyDraft(), decision: 'suspend' as const, reasonCode: 'harassment' };
    for (const ok of ['', '1', '72', '87600']) {
      expect(draftProblems({ ...draft, durationHours: ok }, REASONS)).toEqual([]);
    }
    for (const bad of ['0', '87601', '1.5', '-3', 'abc', '999999']) {
      expect(draftProblems({ ...draft, durationHours: bad }, REASONS)).toEqual(['duration']);
    }
  });

  it('off the ladder, a reason is needed before sending again', () => {
    const draft = {
      ...emptyDraft(),
      decision: 'ban' as const,
      reasonCode: 'harassment',
      needsOffLadder: true,
    };
    expect(draftProblems(draft, REASONS)).toEqual(['off_ladder']);
    expect(draftProblems({ ...draft, offLadderReason: '   ' }, REASONS)).toEqual(['off_ladder']);
    expect(draftProblems({ ...draft, offLadderReason: 'Repeat threats' }, REASONS)).toEqual([]);
  });

  it('the reviewer’s reason is their own: 5 to 2000 characters, nothing filled in', () => {
    expect(adminReasonOk('')).toBe(false);
    expect(adminReasonOk('    ok  ')).toBe(false);
    expect(adminReasonOk('Clear threats in chat')).toBe(true);
    expect(adminReasonOk('x'.repeat(2001))).toBe(false);
  });

  it('the body carries the reason’s message, the length and scope where they apply, and the ladder', () => {
    const restrict = decideBody(
      {
        ...emptyDraft(),
        decision: 'restrict',
        reasonCode: 'harassment',
        durationHours: ' 72 ',
        scope: ['group_posts', 'new_conversations'],
        note: '  Repeated  ',
      },
      REASONS,
      '  Clear threats in chat ',
      4,
    );
    expect(restrict).toEqual({
      decision: 'restrict',
      reason_code: 'harassment',
      member_message_key: 'sanction.message.harassment',
      note: 'Repeated',
      duration_hours: 72,
      scope: ['new_conversations', 'group_posts'],
      ladder_version: 4,
      reason: 'Clear threats in chat',
    });
    const dismiss = decideBody(
      { ...emptyDraft(), decision: 'dismiss', reasonCode: 'harassment', durationHours: '5' },
      REASONS,
      'Nothing against the rules',
    );
    expect(dismiss).toEqual({
      decision: 'dismiss',
      reason_code: 'harassment',
      reason: 'Nothing against the rules',
    });
    const offLadder = decideBody(
      {
        ...emptyDraft(),
        decision: 'ban',
        reasonCode: 'minor',
        needsOffLadder: true,
        offLadderReason: ' Confirmed under 18 ',
      },
      REASONS,
      'Under-18 finding confirmed',
    );
    expect(offLadder).toMatchObject({
      decision: 'ban',
      member_message_key: 'sanction.message.minor',
      off_ladder_reason: 'Confirmed under 18',
    });
    expect(offLadder).not.toHaveProperty('duration_hours');
  });

  it('only the claimer decides, and only a claimed case not waiting for approval', () => {
    const me = '00000000-0000-4000-8000-000000000001';
    const item = {
      status: 'claimed',
      claimed_by: { admin_id: me, display_name: 'Me' },
      pending_approval_id: null,
    } as unknown as AdminCaseDetail;
    expect(canDecide(item, me)).toBe(true);
    expect(canDecide(item, undefined)).toBe(false);
    expect(canDecide(item, '00000000-0000-4000-8000-000000000002')).toBe(false);
    expect(canDecide({ ...item, status: 'decided' }, me)).toBe(false);
    expect(canDecide({ ...item, pending_approval_id: 'x' } as never, me)).toBe(false);
  });
});
