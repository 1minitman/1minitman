import type { AdminGroupDetailSchema, AdminGroupMemberSchema } from '@1minitman/contracts';
import type { z } from 'zod';

// Admin spec A18 `/engagement/groups/:id` (MOD-12-ADM-02, P-0896; TRX-671; coordinator rulings of
// 24 Dec 2026): what the detail shows and offers, pure, so the page and its tests share it. The
// member list comes from `GET /admin/v1/groups/{id}/members`; transfer goes to an active admin of
// the group only, so one owner holds; a member other than the owner can be removed.

export type AdminGroupDetail = z.infer<typeof AdminGroupDetailSchema>;
export type AdminGroupMember = z.infer<typeof AdminGroupMemberSchema>;

/** The member list's role filter: everyone, or one group role. */
export const MEMBER_ROLE_FILTERS = ['all', 'owner', 'admin', 'member'] as const;
export type MemberRoleFilter = (typeof MEMBER_ROLE_FILTERS)[number];

/** `GET /admin/v1/groups/{id}/members`'s query for a role filter and page. */
export const membersQuery = (role: MemberRoleFilter, cursor?: string) => ({
  ...(role === 'all' ? {} : { role }),
  ...(cursor ? { cursor } : {}),
});

/** The transfer picker's query: active admins only (the API refuses anyone else). */
export const TRANSFER_QUERY = { role: 'admin', status: 'active' } as const;

/** Who a transfer may go to, from any list: an active admin of the group. */
export const transferTargets = (members: readonly AdminGroupMember[]) =>
  members.filter((member) => member.role === 'admin' && member.status === 'active');

/** Transfer is offered on a group that is not removed or deleted. */
export const transferShown = (group: Pick<AdminGroupDetail, 'status'>) =>
  group.status !== 'removed' && group.status !== 'deleted';

/** A member may be removed by staff while active, never the owner (409 `owner_cannot_leave`). */
export const removable = (member: Pick<AdminGroupMember, 'role' | 'status'>) =>
  member.status === 'active' && member.role !== 'owner';

/** The membership statuses counted, in the order the detail shows them; zero counts left out. */
const STATUS_ORDER = ['active', 'pending_approval', 'invited', 'left', 'removed', 'banned'];
export const statusCounts = (byStatus: Record<string, number>) =>
  STATUS_ORDER.filter((status) => (byStatus[status] ?? 0) > 0).map(
    (status) => [status, byStatus[status]!] as const,
  );

/** A member's name on the page: their nickname, else "deleted" with the id's last 8. */
export const memberLabel = (member: Pick<AdminGroupMember, 'nickname' | 'user_id'>) =>
  member.nickname ?? `…${member.user_id.slice(-8)}`;
