import { SANCTION_CATEGORIES, type SanctionsLadder } from '@1minitman/contracts';
import { describe, expect, it } from 'vitest';
import {
  changedCategories,
  draftFromLadder,
  draftFromReason,
  emptyReasonDraft,
  isBundledKey,
  keyText,
  ladderBody,
  ladderDraftProblems,
  ladderEtag,
  ladderPathOf,
  reasonCreateBody,
  reasonDraftProblems,
  reasonEtag,
  reasonPatchBody,
  retiresLastInCategory,
  sanctionsSearch,
  type LadderDraft,
  type SanctionReason,
} from './sanctions';

const full = (): SanctionsLadder => ({
  version: 4,
  categories: Object.fromEntries(
    SANCTION_CATEGORIES.map((category) => [
      category,
      category === 'minor'
        ? { lookback_days: null, steps: [{ action: 'ban' }] }
        : {
            lookback_days: 365,
            steps: [
              { action: 'warn' },
              { action: 'restrict', duration_hours: 72, scope: ['direct_specs'] },
              { action: 'suspend' },
              { action: 'ban' },
            ],
          },
    ]),
  ) as SanctionsLadder['categories'],
});

const reason = (over: Partial<SanctionReason> = {}): SanctionReason => ({
  code: 'harassment',
  category: 'harass',
  label_key: 'reason.sanction.harassment',
  member_message_key: null,
  // P-1483: the read carries the warning text; A16 shows and edits it (P-1484).
  member_warning_key: null,
  is_permanent: false,
  is_active: true,
  sort: 10,
  etag: 'abc123',
  pending_approval_id: null,
  ...over,
});

describe('the sanctions page search (P-0794)', () => {
  it('keeps a known tab only', () => {
    expect(sanctionsSearch({ tab: 'reasons' })).toEqual({ tab: 'reasons' });
    expect(sanctionsSearch({ tab: 'zz9', junk: 'x' })).toEqual({});
    expect(sanctionsSearch({ tab: 'ladder' })).toEqual({});
  });
});

describe('the ladder form', () => {
  it('round-trips a stored ladder unchanged, with nothing to fix', () => {
    const ladder = full();
    const draft = draftFromLadder(ladder);
    expect(ladderDraftProblems(draft)).toEqual([]);
    expect(changedCategories(draft, ladder)).toEqual([]);
    expect(ladderBody(draft, ladder, '  tidy  ')).toEqual({ ladder, reason: 'tidy' });
    expect(ladderEtag(ladder)).toBe('"4"');
  });

  it('shows rule 27 as the API checks it: no steps, minor not one ban, a step after a ban', () => {
    const draft = draftFromLadder(full());
    draft.fake.steps = [];
    draft.minor.steps = [{ action: 'suspend', duration: '', scope: [] }];
    draft.harass.steps = [
      { action: 'ban', duration: '', scope: [] },
      { action: 'warn', duration: '', scope: [] },
    ];
    expect(ladderDraftProblems(draft)).toEqual([
      { category: 'minor', code: 'minor_not_ban' },
      { category: 'fake', code: 'no_steps' },
      { category: 'harass', step: 1, code: 'step_after_ban' },
    ]);
    expect(changedCategories(draft, full())).toEqual(['minor', 'fake', 'harass']);
  });

  it('refuses typed numbers out of range, and sends a length and a scope only where allowed', () => {
    const draft: LadderDraft = draftFromLadder(full());
    draft.photos.lookback = '0';
    draft.money.steps[1] = { action: 'restrict', duration: '87601', scope: [] };
    draft.other.steps[0] = { action: 'warn', duration: '12', scope: ['discovery'] };
    expect(ladderDraftProblems(draft)).toEqual([
      { category: 'photos', code: 'lookback_invalid' },
      { category: 'money', step: 1, code: 'duration_invalid' },
    ]);
    draft.photos.lookback = '';
    draft.money.steps[1] = { action: 'restrict', duration: '', scope: [] };
    const sent = ladderBody(draft, full(), 'reason').ladder.categories;
    expect(sent.photos.lookback_days).toBeNull();
    expect(sent.money.steps[1]).toEqual({ action: 'restrict' });
    expect(sent.other.steps[0]).toEqual({ action: 'warn' });
  });

  it('reads a refusal path as its category and step', () => {
    expect(ladderPathOf('ladder.categories.harass.steps.2')).toEqual({
      category: 'harass',
      step: 2,
    });
    expect(ladderPathOf('ladder.categories[fake].steps')).toEqual({ category: 'fake' });
    expect(ladderPathOf('ladder.categories.nope.steps')).toBeNull();
    expect(ladderPathOf('reason')).toBeNull();
  });
});

describe('the reason code form', () => {
  it('checks a new code: its shape, a permanent prefix, the keys and the order', () => {
    const draft = { ...emptyReasonDraft(), code: 'Bad', label_key: 'x', sort: '-1' };
    expect(reasonDraftProblems(draft).map((problem) => problem.code)).toEqual([
      'code_invalid',
      'key_invalid',
      'sort_invalid',
    ]);
    const permanent = {
      ...emptyReasonDraft(),
      code: 'fraud_ring',
      is_permanent: true,
      label_key: 'reason.sanction.harassment',
    };
    expect(reasonDraftProblems(permanent)).toEqual([{ field: 'code', code: 'not_permanent_code' }]);
    expect(reasonDraftProblems({ ...permanent, code: 'permanent_fraud_ring' })).toEqual([]);
  });

  it('a new code leaves out an empty member message; a change sends only what changed', () => {
    expect(
      reasonCreateBody(
        { ...emptyReasonDraft(), code: 'spam_links', label_key: ' reason.sanction.other ' },
        ' why ',
      ),
    ).toEqual({
      code: 'spam_links',
      category: 'other',
      label_key: 'reason.sanction.other',
      is_permanent: false,
      sort: 0,
      reason: 'why',
    });
    const stored = reason({ member_message_key: 'sanction.harassment' });
    const draft = { ...draftFromReason(stored), member_message_key: '', sort: '20' };
    expect(reasonPatchBody(draft, stored, 'why')).toEqual({
      member_message_key: null,
      sort: 20,
      reason: 'why',
    });
    expect(reasonDraftProblems(draftFromReason(stored), stored)).toEqual([
      { field: 'form', code: 'no_change' },
    ]);
    expect(reasonEtag(stored)).toBe('"abc123"');
  });

  it('P-1484: the warning key is checked, sent when set, and cleared as null', () => {
    const draft = {
      ...emptyReasonDraft(),
      code: 'spam_links',
      label_key: 'reason.sanction.other',
      member_warning_key: 'Bad Key',
    };
    expect(reasonDraftProblems(draft)).toEqual([
      { field: 'member_warning_key', code: 'key_invalid' },
    ]);
    expect(
      reasonCreateBody({ ...draft, member_warning_key: ' sanction.warning.harassment ' }, 'why'),
    ).toEqual({
      code: 'spam_links',
      category: 'other',
      label_key: 'reason.sanction.other',
      member_warning_key: 'sanction.warning.harassment',
      is_permanent: false,
      sort: 0,
      reason: 'why',
    });
    const stored = reason({ member_warning_key: 'sanction.warning.harassment' });
    expect(draftFromReason(stored).member_warning_key).toBe('sanction.warning.harassment');
    expect(
      reasonPatchBody({ ...draftFromReason(stored), member_warning_key: '' }, stored, 'why'),
    ).toEqual({ member_warning_key: null, reason: 'why' });
    const none = reason();
    expect(
      reasonPatchBody(
        { ...draftFromReason(none), member_warning_key: 'sanction.warning.abuse_rule' },
        none,
        'why',
      ),
    ).toEqual({ member_warning_key: 'sanction.warning.abuse_rule', reason: 'why' });
  });

  it('Q3: retiring the last active reason of its category, and only that, asks first', () => {
    const stored = reason();
    const retire = { ...draftFromReason(stored), is_active: false };
    expect(retiresLastInCategory(retire, stored, [stored])).toBe(true);
    expect(
      retiresLastInCategory(retire, stored, [stored, reason({ code: 'harassment_repeat' })]),
    ).toBe(false);
    expect(
      retiresLastInCategory(retire, stored, [
        stored,
        reason({ code: 'harassment_old', is_active: false }),
        reason({ code: 'fake_identity', category: 'fake' }),
      ]),
    ).toBe(true);
    expect(retiresLastInCategory(draftFromReason(stored), stored, [stored])).toBe(false);
  });

  it('Q2: a key the bundled catalogue lacks is found as such, never thrown on', () => {
    expect(isBundledKey('reason.sanction.harassment')).toBe(true);
    expect(keyText('reason.sanction.harassment')).toBe('Harassment');
    expect(isBundledKey('reason.sanction.nowhere_at_all')).toBe(false);
    expect(keyText('reason.sanction.nowhere_at_all')).toBeNull();
  });
});
