import { describe, expect, test } from 'vitest';
import {
  caseQuery,
  caseSearch,
  claimReasonOk,
  claimState,
  isCaseFiltered,
  subjectOf,
  type AdminCase,
} from './case-queue';

const ME = '0193f1a2-0000-7000-8000-0000000000a1';
const OTHER = '0193f1a2-0000-7000-8000-0000000000a2';

const CASE: AdminCase = {
  id: '0193f1a2-0000-7000-8000-0000000000c1',
  kind: 'report',
  status: 'queued',
  priority: 4,
  country: 'NG',
  sla_due_at: '2026-12-21T12:00:00.000Z',
  overdue: false,
  subject: {
    user_id: '0193f1a2-0000-7000-8000-00000000abcd',
    nickname: 'Ada',
    country: 'NG',
    erased: false,
  },
  source_table: 'reports',
  source_id: '0193f1a2-0000-7000-8000-0000000000d1',
  report: { public_ref: 'R-1042', reason_key: 'harassment', severity: 4 },
  dispute: null,
  suggestion: null,
  claimed_by: null,
  claimed_at: null,
  decision: null,
  decided_at: null,
  escalated_at: null,
  pending_approval_id: null,
  created_at: '2026-12-21T09:00:00.000Z',
};

describe('the URL (P-0788)', () => {
  test('keeps valid filters; drops the rest; "anyone" and the default sort are implied', () => {
    expect(
      caseSearch({
        kind: 'badge_review',
        status: 'claimed',
        priority: '5',
        country: 'GH',
        claimed_by: 'me',
        overdue: 'true',
        sort: 'sla_due_at:asc',
      }),
    ).toEqual({
      kind: 'badge_review',
      status: 'claimed',
      priority: 5,
      country: 'GH',
      claimed_by: 'me',
      overdue: true,
      sort: 'sla_due_at:asc',
    });
    expect(
      caseSearch({
        kind: 'nope',
        priority: 9,
        country: 'gh',
        claimed_by: 'anyone',
        sort: 'priority:desc',
        overdue: 'maybe',
      }),
    ).toEqual({});
  });

  test('the report-only filters only on the Report tab', () => {
    const raw = { reason_key: 'harassment', context: 'chat_actions', human_within_1h: true };
    expect(caseSearch({ kind: 'report', ...raw })).toEqual({ kind: 'report', ...raw });
    expect(caseSearch({ kind: 'appeal', ...raw })).toEqual({ kind: 'appeal' });
    expect(caseSearch(raw)).toEqual({});
  });

  test('the API query: booleans as text, the cursor when paging', () => {
    expect(caseQuery({ kind: 'report', overdue: false, priority: 3 }, 'c2')).toEqual({
      kind: 'report',
      overdue: 'false',
      priority: 3,
      cursor: 'c2',
    });
    expect(isCaseFiltered({ kind: 'report' })).toBe(false);
    expect(isCaseFiltered({ kind: 'report', overdue: true })).toBe(true);
  });
});

describe('claims and subjects', () => {
  test('mine, unclaimed, someone else’s, or past deciding', () => {
    const by = (id: string) => ({ admin_id: id, display_name: 'Tobi' });
    expect(claimState(CASE, ME)).toBe('unclaimed');
    expect(claimState({ ...CASE, status: 'claimed', claimed_by: by(ME) }, ME)).toBe('mine');
    expect(claimState({ ...CASE, status: 'claimed', claimed_by: by(OTHER) }, ME)).toBe('others');
    expect(claimState({ ...CASE, status: 'decided' }, ME)).toBe('done');
    expect(claimState({ ...CASE, status: 'closed' }, ME)).toBe('done');
  });

  test('the subject: the nickname and the id’s end; an erased member has no name', () => {
    expect(subjectOf(CASE)).toEqual({ label: 'Ada', erased: false, idLast8: '0000abcd' });
    expect(
      subjectOf({
        ...CASE,
        subject: { user_id: null, nickname: 'Old', country: null, erased: true },
      }),
    ).toEqual({ label: null, erased: true, idLast8: null });
  });

  test('a claim reason is 5 to 2000 characters after trimming', () => {
    expect(claimReasonOk('  ok  ')).toBe(false);
    expect(claimReasonOk('Taking the next case')).toBe(true);
    expect(claimReasonOk('x'.repeat(2001))).toBe(false);
  });
});
