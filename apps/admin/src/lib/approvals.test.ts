import { describe, expect, it } from 'vitest';
import {
  APPROVAL_STATUSES,
  APPROVAL_TARGET_TYPES,
  approvalsSearch,
  isFiltered,
  sortCaption,
  sortColumn,
  sortFrom,
  type ApprovalDetail,
  actionLabel,
  agoText,
  approvalChanges,
  approvalEvent,
  approvalTabs,
  approveBody,
  decisionView,
  noteError,
  changedSince,
  emptyText,
  fieldLabel,
  reasonPreview,
  stateNote,
  statusBadge,
  targetLabel,
  targetLink,
  valueText,
} from './approvals';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const ME = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

describe('approvalTabs', () => {
  it('offers "All" only with approvals.read', () => {
    expect(approvalTabs(false)).toEqual(['waiting', 'mine']);
    expect(approvalTabs(true)).toEqual(['waiting', 'mine', 'all']);
  });
});

describe('labels', () => {
  it('names a known action, and shows an unknown one as it is', () => {
    expect(actionLabel('role.create')).toBe('Create a role');
    expect(actionLabel('admin.suspend')).toBe('Suspend an admin');
    expect(actionLabel('report_reason.update')).toBe('report_reason.update');
  });

  it('names a known field and target, and shows unknown ones as they are', () => {
    expect(fieldLabel('max_holders')).toBe('Most holders');
    expect(fieldLabel('colour')).toBe('colour');
    expect(targetLabel('admin_role')).toBe('Role');
    expect(targetLabel('feature_flags')).toBe('feature_flags');
  });
});

describe('statusBadge', () => {
  it('gives every status words, and a signal colour only to done and failed', () => {
    expect(statusBadge('executed')).toEqual({ label: 'Approved and done', tone: 'success' });
    expect(statusBadge('failed')).toEqual({ label: 'Approved · not finished', tone: 'error' });
    expect(statusBadge('pending')).toEqual({ label: 'Waiting for a decision', form: 'dashed' });
    expect(statusBadge('approved')).toEqual({ label: 'Approved', form: 'outline' });
    for (const status of ['rejected', 'expired', 'cancelled'] as const) {
      expect(statusBadge(status).form).toBe('soft');
    }
    for (const status of APPROVAL_STATUSES) expect(statusBadge(status).label).not.toBe('');
  });
});

describe('valueText', () => {
  it('shows text as it is, a list of text joined, and anything else as JSON', () => {
    expect(valueText('Lagos')).toBe('Lagos');
    expect(valueText(['a', 'b'])).toBe('a, b');
    expect(valueText([])).toBe('');
    expect(valueText(5)).toBe('5');
    expect(valueText(false)).toBe('false');
    expect(valueText([1, 2])).toBe('[1,2]');
    expect(valueText({ a: 1 })).toBe('{"a":1}');
  });

  it('has no value for null or a missing field', () => {
    expect(valueText(null)).toBeUndefined();
    expect(valueText(undefined)).toBeUndefined();
  });
});

describe('approvalChanges', () => {
  it('lists every field of after, then any only before has, with labels', () => {
    expect(
      approvalChanges({
        before: { name: 'Old', archived_at: '2026-12-01' },
        after: { name: 'New', max_holders: 3 },
      }),
    ).toEqual([
      { path: 'name', field: 'Name', before: 'Old', after: 'New' },
      { path: 'max_holders', field: 'Most holders', after: '3' },
      { path: 'archived_at', field: 'Retired', before: '2026-12-01' },
    ]);
  });

  it('treats a missing before as a new thing', () => {
    expect(approvalChanges({ before: null, after: { key: 'night' } })).toEqual([
      { path: 'key', field: 'Key', after: 'night' },
    ]);
  });
});

describe('changedSince', () => {
  it('names the fields that are no longer as the request saw them', () => {
    expect(
      changedSince(
        { name: 'A', permissions: ['x', 'y'], max_holders: null },
        { name: 'B', permissions: ['x', 'y'] },
      ),
    ).toEqual(['name']);
  });

  it('names none when either side is unknown', () => {
    expect(changedSince(null, { name: 'B' })).toEqual([]);
    expect(changedSince({ name: 'A' }, null)).toEqual([]);
  });
});

describe('reasonPreview', () => {
  it('keeps a short reason and cuts a long one to the limit with an ellipsis', () => {
    expect(reasonPreview('short')).toBe('short');
    const long = 'x'.repeat(100);
    expect(reasonPreview(long)).toBe(`${'x'.repeat(79)}…`);
    expect([...reasonPreview(long)].length).toBe(80);
    expect(reasonPreview('abcdef', 4)).toBe('abc…');
  });

  it('counts characters, not code units', () => {
    expect(reasonPreview('😀😀😀', 3)).toBe('😀😀😀');
  });
});

describe('agoText', () => {
  it('says how long ago in the largest whole unit', () => {
    expect(agoText('2026-12-08T11:00:00.000Z', NOW)).toBe('2 days ago');
    expect(agoText('2026-12-09T11:00:00.000Z', NOW)).toBe('yesterday');
    expect(agoText('2026-12-10T08:30:00.000Z', NOW)).toBe('3 hours ago');
    expect(agoText('2026-12-10T11:20:00.000Z', NOW)).toBe('40 minutes ago');
    expect(agoText('2026-12-10T11:59:30.000Z', NOW)).toBe('now');
  });

  it('says "now" for a time just ahead of this clock', () => {
    expect(agoText('2026-12-10T12:00:05.000Z', NOW)).toBe('now');
  });
});

describe('targetLink', () => {
  it('links a role to its page and a grant to the grants page', () => {
    expect(targetLink({ target_type: 'admin_role', target_id: 'r1' })).toEqual({
      to: '/access/roles/$roleId',
      params: { roleId: 'r1' },
    });
    expect(targetLink({ target_type: 'admin_user_role', target_id: 'g1' })).toEqual({
      to: '/access/grants',
    });
  });

  it('links nothing else, nor a role with no id yet', () => {
    expect(targetLink({ target_type: 'admin_role', target_id: null })).toBeNull();
    expect(targetLink({ target_type: 'feature_flags', target_id: 'f1' })).toBeNull();
  });
});

describe('emptyText', () => {
  it('says what each empty tab means, or that the filters match nothing', () => {
    expect(emptyText('waiting', false)).toBe('No approvals are waiting for you.');
    expect(emptyText('mine', false)).toBe("You haven't sent any requests.");
    expect(emptyText('all', false)).toBe('No requests yet.');
    expect(emptyText('waiting', true)).toBe('No requests match these filters.');
  });
});

describe('stateNote', () => {
  const base = {
    requested_by: OTHER,
    approver_id: null,
    decision_note: null,
    execution_error: null,
  };

  it('tells the requester a pending request waits for someone else', () => {
    expect(stateNote({ ...base, status: 'pending', requested_by: ME }, ME)).toEqual({
      tone: 'info',
      title: 'admin.approvals.note_own',
    });
    expect(stateNote({ ...base, status: 'pending' }, ME)).toBeNull();
  });

  it('carries the error of a failed request and the note of a rejected one', () => {
    expect(stateNote({ ...base, status: 'failed', execution_error: 'provider down' }, ME)).toEqual({
      tone: 'error',
      title: 'admin.approvals.note_failed',
      body: 'provider down',
    });
    expect(stateNote({ ...base, status: 'failed' }, ME)).toEqual({
      tone: 'error',
      title: 'admin.approvals.note_failed',
    });
    expect(stateNote({ ...base, status: 'rejected', decision_note: 'Not now' }, ME)).toEqual({
      tone: 'warning',
      title: 'admin.approvals.note_rejected',
      body: 'Not now',
    });
    expect(stateNote({ ...base, status: 'rejected' }, ME)).toEqual({
      tone: 'warning',
      title: 'admin.approvals.note_rejected',
    });
  });

  it('says what happened to a closed request', () => {
    expect(stateNote({ ...base, status: 'executed' }, ME)?.title).toBe(
      'admin.approvals.note_executed',
    );
    expect(stateNote({ ...base, status: 'expired' }, ME)?.title).toBe(
      'admin.approvals.note_expired',
    );
    expect(stateNote({ ...base, status: 'cancelled' }, ME)?.title).toBe(
      'admin.approvals.note_cancelled',
    );
    expect(stateNote({ ...base, status: 'approved' }, undefined)?.title).toBe(
      'admin.approvals.note_approved',
    );
  });
});

describe('approvalEvent', () => {
  it('reads the id, and the status when it is one', () => {
    expect(
      approvalEvent(
        JSON.stringify({
          type: 'approval.decided',
          data: { approval_id: 'a', status: 'executed' },
        }),
      ),
    ).toEqual({ id: 'a', status: 'executed' });
    expect(
      approvalEvent(JSON.stringify({ data: { approval_id: 'a', action: 'role.create' } })),
    ).toEqual({
      id: 'a',
    });
    expect(approvalEvent(JSON.stringify({ data: { approval_id: 'a', status: 'odd' } }))).toEqual({
      id: 'a',
    });
  });

  it('ignores anything else', () => {
    expect(approvalEvent('not json')).toBeNull();
    expect(approvalEvent(JSON.stringify({ data: {} }))).toBeNull();
    expect(approvalEvent(JSON.stringify({}))).toBeNull();
  });
});

describe('decisionView', () => {
  const request = {
    status: 'pending' as const,
    requested_by: OTHER,
    approver_id: null,
    permission_key: 'roles.manage',
    can_decide: true,
    refusal: null,
  };
  const refused = (
    reason: NonNullable<ApprovalDetail['refusal']>['reason'],
    permission: string | null = null,
  ) => ({ ...request, can_decide: false, refusal: { reason, permission } });

  it('lets the admin decide a pending request, and retry a failed one, when the API says so', () => {
    expect(decisionView(request, ME)).toEqual({ kind: 'decide' });
    expect(decisionView({ ...request, approver_id: ME }, ME)).toEqual({ kind: 'decide' });
    expect(decisionView({ ...request, status: 'failed' }, ME)).toEqual({ kind: 'retry' });
  });

  it('gives the requester only Cancel, and only while it waits', () => {
    const own = { ...refused('requester'), requested_by: ME };
    expect(decisionView(own, ME)).toEqual({ kind: 'own', canCancel: true });
    expect(decisionView({ ...own, status: 'failed' }, ME)).toEqual({
      kind: 'own',
      canCancel: false,
    });
  });

  it('names the approver when someone else is named', () => {
    expect(decisionView({ ...refused('named_approver'), approver_id: OTHER }, ME)).toEqual({
      kind: 'other',
      approverId: OTHER,
    });
  });

  it('names the permission the API says is missing, or the request’s own', () => {
    expect(decisionView(refused('permission', 'approvals.decide'), ME)).toEqual({
      kind: 'missing',
      permission: 'approvals.decide',
    });
    expect(decisionView(refused('permission'), ME)).toEqual({
      kind: 'missing',
      permission: 'roles.manage',
    });
  });

  it('says why for a scope or eligibility refusal, and shows nothing once it can’t be decided', () => {
    expect(decisionView(refused('scope'), ME)).toEqual({
      kind: 'refused',
      why: 'admin.approvals.decides_scope',
    });
    expect(decisionView(refused('not_eligible'), ME)).toEqual({
      kind: 'refused',
      why: 'admin.approvals.decides_not_eligible',
    });
    // A named approver with no id to name, and a refusal the console doesn't know, fail closed.
    expect(decisionView(refused('named_approver'), ME)).toEqual({
      kind: 'refused',
      why: 'admin.approvals.decides_not_eligible',
    });
    expect(decisionView({ ...request, can_decide: false }, ME)).toEqual({
      kind: 'refused',
      why: 'admin.approvals.decides_not_eligible',
    });
    expect(decisionView(refused('not_pending'), ME)).toEqual({ kind: 'closed' });
  });

  it('has nothing to decide on a closed request, or before the admin is known', () => {
    for (const status of ['approved', 'rejected', 'expired', 'executed', 'cancelled'] as const) {
      expect(decisionView({ ...request, status }, ME)).toEqual({ kind: 'closed' });
    }
    expect(decisionView(request, undefined)).toEqual({ kind: 'closed' });
  });
});

describe('the list’s sort and filters', () => {
  it('reads the URL within the contract’s bounds and drops the rest', () => {
    expect(
      approvalsSearch({
        tab: 'all',
        sort: 'expires_at:asc',
        status: 'pending',
        permission_key: 'roles.manage',
        requester_id: '0193b0a4-1c2d-7e3f-8a9b-000000000001',
        target_type: 'admin_role',
        range: '7d',
      }),
    ).toEqual({
      tab: 'all',
      sort: 'expires_at:asc',
      status: 'pending',
      permission_key: 'roles.manage',
      requester_id: '0193b0a4-1c2d-7e3f-8a9b-000000000001',
      target_type: 'admin_role',
      range: '7d',
    });
    expect(
      approvalsSearch({
        tab: 'other',
        sort: 'reason:asc',
        status: 'open',
        permission_key: 'x'.repeat(101),
        requester_id: 'not-a-uuid',
        target_type: '',
        range: 'forever',
      }),
    ).toEqual({});
    // The default sort is left out of the URL.
    expect(approvalsSearch({ sort: 'requested_at:asc' })).toEqual({});
  });

  it('keeps a custom range only with two days in order', () => {
    expect(approvalsSearch({ range: 'custom', from: '2026-12-01', to: '2026-12-09' })).toEqual({
      range: 'custom',
      from: '2026-12-01',
      to: '2026-12-09',
    });
    expect(approvalsSearch({ range: 'custom', from: '2026-12-09', to: '2026-12-01' })).toEqual({});
    expect(approvalsSearch({ range: 'custom', from: '2026-12-01' })).toEqual({});
    expect(approvalsSearch({ range: 'custom', from: '1 Dec', to: '2026-12-09' })).toEqual({});
  });

  it('knows when a filter is set', () => {
    expect(isFiltered({})).toBe(false);
    expect(isFiltered({ tab: 'all', sort: 'expires_at:desc' })).toBe(false);
    for (const set of [
      { status: 'pending' as const },
      { permission_key: 'roles.manage' },
      { requester_id: 'id' },
      { target_type: 'admin_role' },
      { range: 'today' as const },
    ]) {
      expect(isFiltered(set)).toBe(true);
    }
  });

  it('maps the sort to the table and back, and captions it', () => {
    expect(sortColumn('requested_at:asc')).toEqual({ columnId: 'requested_at', direction: 'asc' });
    expect(sortColumn('expires_at:desc')).toEqual({ columnId: 'expires_at', direction: 'desc' });
    expect(sortFrom('expires_at', 'asc')).toBe('expires_at:asc');
    expect(sortFrom('reason', 'asc')).toBeUndefined();
    expect(sortCaption('requested_at:asc')).toBe('Approval requests, oldest first');
    expect(sortCaption('expires_at:asc')).toBe('Approval requests, expiring soonest first');
  });

  it('offers only target types the catalogue names', () => {
    for (const type of APPROVAL_TARGET_TYPES) expect(targetLabel(type)).not.toBe(type);
  });
});

describe('noteError', () => {
  it('needs a note to reject, not to approve', () => {
    expect(noteError('reject', '   ')).toBe('admin.approvals.note_required');
    expect(noteError('approve', '')).toBeUndefined();
  });

  it('keeps any note given between 5 and 2,000 characters', () => {
    expect(noteError('approve', 'ok')).toBe('admin.approvals.note_too_short');
    expect(noteError('reject', ' abcd ')).toBe('admin.approvals.note_too_short');
    expect(noteError('reject', 'abcde')).toBeUndefined();
    expect(noteError('approve', 'x'.repeat(2000))).toBeUndefined();
    expect(noteError('reject', 'x'.repeat(2001))).toBe('admin.approvals.note_too_long');
  });
});

describe('approveBody', () => {
  it('sends the note trimmed, or no note', () => {
    expect(approveBody('  checked  ')).toEqual({ note: 'checked' });
    expect(approveBody('   ')).toEqual({});
  });
});
