import { CASE_DECISIONS } from '@1minitman/contracts';
import { describe, expect, it } from 'vitest';
import {
  adminReasonOk,
  canDecide,
  decideBody,
  draftFromMacro,
  draftProblems,
  emptyDraft,
  fillNote,
  isOpenEnded,
  ladderSuggestion,
  leavesLadder,
  macroUsable,
  offeredDecisions,
  reasonsFor,
  suggestionApplies,
  suggestionDraft,
  usdFromCents,
  type AdminCaseDetail,
  type CaseLadder,
  type CaseReason,
  type SafetyMacro,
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

const macro = (over: Partial<SafetyMacro>): SafetyMacro => ({
  id: '0191a2b3-c4d5-7e6f-8a9b-9b0000000001',
  domain: 'safety',
  name: 'Harassment, first',
  case_kinds: ['report'],
  decision: 'suspend',
  reason_code: 'harassment',
  member_message_key: null,
  duration_hours: 72,
  restriction_scope: null,
  note_template: 'Reported as {public_ref} about {nickname}',
  is_active: true,
  updated_at: '2026-12-20T10:00:00.000000Z',
  ...over,
});

describe('safety macros in the decide panel (P-0790)', () => {
  it('a macro is usable only when its reason still allows its decision, and a case can give it', () => {
    expect(macroUsable(macro({}), REASONS)).toBe(true);
    expect(macroUsable(macro({ decision: 'restrict', reason_code: 'minor' }), REASONS)).toBe(false);
    expect(macroUsable(macro({ reason_code: 'gone' }), REASONS)).toBe(false);
    expect(macroUsable(macro({ decision: 'approve_media' }), REASONS)).toBe(false);
    expect(macroUsable(macro({ decision: null }), REASONS)).toBe(false);
  });

  it('the note fills {nickname} and {public_ref}: "Erased member" for an erased subject, empty off a report', () => {
    const template = 'Reported as {public_ref} about {nickname}; {nickname} again';
    expect(
      fillNote(template, { nickname: 'Ada', erased: false, publicRef: 'R-1045' }, 'Erased member'),
    ).toBe('Reported as R-1045 about Ada; Ada again');
    expect(
      fillNote(template, { nickname: 'Ada', erased: true, publicRef: null }, 'Erased member'),
    ).toBe('Reported as  about Erased member; Erased member again');
  });

  it('a macro makes the draft, and the body names it; its own message wins over the reason’s', () => {
    const draft = draftFromMacro(
      macro({ member_message_key: 'sanction.message.custom' }),
      'Reported as R-1045 about Ada',
    );
    expect(draft).toMatchObject({
      decision: 'suspend',
      reasonCode: 'harassment',
      durationHours: '72',
      scope: [],
      macroId: '0191a2b3-c4d5-7e6f-8a9b-9b0000000001',
    });
    expect(draftProblems(draft, REASONS)).toEqual([]);
    expect(decideBody(draft, REASONS, 'Checked the transcript')).toEqual({
      decision: 'suspend',
      reason_code: 'harassment',
      member_message_key: 'sanction.message.custom',
      note: 'Reported as R-1045 about Ada',
      macro_id: '0191a2b3-c4d5-7e6f-8a9b-9b0000000001',
      duration_hours: 72,
      reason: 'Checked the transcript',
    });
  });

  it('a macro’s message lets a reason without one act on the member; a restrict macro keeps its scope', () => {
    const quiet = draftFromMacro(
      macro({ decision: 'warn', reason_code: 'spam_quiet', member_message_key: 'm.k' }),
      '',
    );
    expect(draftProblems(quiet, REASONS)).toEqual([]);
    expect(quiet.durationHours).toBe('');
    const restrict = draftFromMacro(
      macro({ decision: 'restrict', restriction_scope: ['spotlight', 'discovery'] }),
      '',
    );
    expect(decideBody(restrict, REASONS, 'Checked')).toMatchObject({
      scope: ['discovery', 'spotlight'],
      duration_hours: 72,
    });
  });
});

// P-0872 (coordinator rulings of 23 Dec 2026): a chargeback review case's suggestion, and the
// plain "No end date" before an open-ended restriction or suspension.
describe('A14 chargeback suggestion (P-0872)', () => {
  const lost = {
    dispute: {
      dispute_id: '0191a2b3-c4d5-7e6f-8a9b-7a0000000001',
      provider_dispute_id: 'FLW-CB-1',
      transaction_id: '0191a2b3-c4d5-7e6f-8a9b-7a0000000002',
      amount_usd_cents: 975,
      status: 'lost' as const,
      closed_at: '2026-12-22T10:00:00.000Z',
    },
    suggestion: {
      action: 'restrict' as const,
      source: 'chargeback' as const,
      reason_code: 'chargeback' as const,
    },
  };
  const CHARGEBACK = reason({
    code: 'chargeback',
    allowed_actions: ['dismiss', 'restrict', 'suspend'],
  });

  it('applies while the dispute is lost; a won or closed one, or no suggestion, does not', () => {
    expect(suggestionApplies(lost)).toBe(true);
    expect(suggestionApplies({ ...lost, dispute: { ...lost.dispute, status: 'won' } })).toBe(false);
    expect(suggestionApplies({ ...lost, dispute: { ...lost.dispute, status: 'closed' } })).toBe(
      false,
    );
    expect(suggestionApplies({ dispute: null, suggestion: null })).toBe(false);
  });

  it('fills the decision and the reason code only, when the reasons offer chargeback for restrict', () => {
    expect(suggestionDraft(lost, [...REASONS, CHARGEBACK])).toEqual({
      ...emptyDraft(),
      decision: 'restrict',
      reasonCode: 'chargeback',
    });
    // Not offered to this reviewer, or not for a restriction: no button.
    expect(suggestionDraft(lost, REASONS)).toBeNull();
    expect(
      suggestionDraft(lost, [
        ...REASONS,
        reason({ code: 'chargeback', allowed_actions: ['dismiss'] }),
      ]),
    ).toBeNull();
    // A dispute no longer lost: no button.
    expect(
      suggestionDraft({ ...lost, dispute: { ...lost.dispute, status: 'won' } }, [
        ...REASONS,
        CHARGEBACK,
      ]),
    ).toBeNull();
  });

  it('an empty length on a restriction or suspension has no end date; other decisions have none to set', () => {
    expect(isOpenEnded({ decision: 'restrict', durationHours: '' })).toBe(true);
    expect(isOpenEnded({ decision: 'suspend', durationHours: '  ' })).toBe(true);
    expect(isOpenEnded({ decision: 'restrict', durationHours: '72' })).toBe(false);
    expect(isOpenEnded({ decision: 'warn', durationHours: '' })).toBe(false);
    expect(isOpenEnded({ decision: '', durationHours: '' })).toBe(false);
  });

  it('dollars from cents, two decimals', () => {
    expect([975, 0, 123456].map(usdFromCents)).toEqual(['$9.75', '$0.00', '$1,234.56']);
  });
});

describe('A14 ladder suggestion (P-1200, GAP-MOD09-89)', () => {
  const ladder: CaseLadder = {
    ladder_version: 4,
    items: [
      {
        reason_code: 'harassment',
        category: 'harass',
        suggestion: { step: { action: 'restrict', duration_hours: 24 }, prior: 1 },
      },
      {
        reason_code: 'minor',
        category: 'minor',
        suggestion: { step: { action: 'ban' }, prior: 0 },
      },
      { reason_code: 'spam_quiet', category: 'other', suggestion: null },
    ],
  };
  const draft = (decision: string, reasonCode: string, durationHours = '') => ({
    ...emptyDraft(),
    decision: decision as never,
    reasonCode,
    durationHours,
  });

  it('is the read’s suggestion for the reason, for a decision that acts on the member only', () => {
    expect(ladderSuggestion(ladder, draft('restrict', 'harassment'))).toEqual({
      step: { action: 'restrict', duration_hours: 24 },
      prior: 1,
    });
    expect(ladderSuggestion(ladder, draft('dismiss', 'harassment'))).toBeNull();
    expect(ladderSuggestion(ladder, draft('escalate', 'minor'))).toBeNull();
    expect(ladderSuggestion(ladder, draft('warn', 'spam_quiet'))).toBeNull();
    expect(ladderSuggestion(ladder, draft('warn', 'unknown'))).toBeNull();
    expect(ladderSuggestion(undefined, draft('restrict', 'harassment'))).toBeNull();
  });

  it('leaves the ladder on another action or length, as decide judges it; not on its own step', () => {
    const step = ladderSuggestion(ladder, draft('restrict', 'harassment'));
    expect(leavesLadder(draft('restrict', 'harassment', '24'), step)).toBe(false);
    expect(leavesLadder(draft('restrict', 'harassment', ' 24 '), step)).toBe(false);
    expect(leavesLadder(draft('restrict', 'harassment', '48'), step)).toBe(true);
    // No length is open-ended, another length than 24 h.
    expect(leavesLadder(draft('restrict', 'harassment'), step)).toBe(true);
    expect(leavesLadder(draft('warn', 'harassment'), step)).toBe(true);
    expect(leavesLadder(draft('suspend', 'harassment', '24'), step)).toBe(true);
    const ban = ladderSuggestion(ladder, draft('ban', 'minor'));
    expect(leavesLadder(draft('ban', 'minor'), ban)).toBe(false);
    // Nothing to leave: no suggestion, or no decision.
    expect(leavesLadder(draft('warn', 'spam_quiet'), null)).toBe(false);
    expect(leavesLadder(draft('', 'harassment'), step)).toBe(false);
  });

  it('the body sends the ladder version read, and the reason once asked', () => {
    const asked = {
      ...draft('restrict', 'harassment', '48'),
      needsOffLadder: true,
      offLadderReason: ' repeated ',
    };
    expect(decideBody(asked, REASONS, 'Checked the chats', ladder.ladder_version)).toMatchObject({
      decision: 'restrict',
      duration_hours: 48,
      off_ladder_reason: 'repeated',
      ladder_version: 4,
    });
    expect(draftProblems({ ...asked, offLadderReason: '' }, REASONS)).toContain('off_ladder');
  });
});
