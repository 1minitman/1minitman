import { describe, expect, it } from 'vitest';
import {
  memberLabel,
  membersQuery,
  removable,
  statusCounts,
  transferShown,
  transferTargets,
  type AdminGroupMember,
} from './group-detail';

const member = (over: Partial<AdminGroupMember>): AdminGroupMember => ({
  user_id: '0191a2b3-c4d5-7e6f-8a9b-610000000abc',
  nickname: 'Tolu',
  role: 'member',
  status: 'active',
  tier: 'ACTIVE',
  joined_at: '2026-12-20T09:00:00.000Z',
  ...over,
});

describe('A18 group detail (P-0896)', () => {
  it("asks the members route for one role, or everyone, and the page's cursor", () => {
    expect(membersQuery('all')).toEqual({});
    expect(membersQuery('admin', 'abc')).toEqual({ role: 'admin', cursor: 'abc' });
  });

  it('transfers only to an active admin', () => {
    const admin = member({ user_id: 'a', role: 'admin' });
    const leftAdmin = member({ user_id: 'b', role: 'admin', status: 'left' });
    const owner = member({ user_id: 'c', role: 'owner' });
    const plain = member({ user_id: 'd' });
    expect(transferTargets([owner, leftAdmin, admin, plain])).toEqual([admin]);
  });

  it('offers transfer unless the group is removed or deleted', () => {
    expect(transferShown({ status: 'active' })).toBe(true);
    expect(transferShown({ status: 'pending_review' })).toBe(true);
    expect(transferShown({ status: 'removed' })).toBe(false);
    expect(transferShown({ status: 'deleted' })).toBe(false);
  });

  it('removes an active member or admin, never the owner or one already gone', () => {
    expect(removable({ role: 'member', status: 'active' })).toBe(true);
    expect(removable({ role: 'admin', status: 'active' })).toBe(true);
    expect(removable({ role: 'owner', status: 'active' })).toBe(false);
    expect(removable({ role: 'member', status: 'left' })).toBe(false);
    expect(removable({ role: 'member', status: 'pending_approval' })).toBe(false);
  });

  it('counts memberships by status in a fixed order, without the empty ones', () => {
    expect(statusCounts({ left: 2, active: 7, banned: 0, pending_approval: 1 })).toEqual([
      ['active', 7],
      ['pending_approval', 1],
      ['left', 2],
    ]);
    expect(statusCounts({})).toEqual([]);
  });

  it("names a member by nickname, else by the id's last 8", () => {
    expect(memberLabel(member({}))).toBe('Tolu');
    expect(memberLabel(member({ nickname: null }))).toBe('…00000abc');
  });
});
