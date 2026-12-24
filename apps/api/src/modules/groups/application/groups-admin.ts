import type { z } from 'zod';
import type { AdminGroupMembersQuerySchema, AdminGroupsQuerySchema } from '@1minitman/contracts';
import type { Logger } from '../../../platform/logger';
import type { AuditContext, Scope } from '../../admin-access';
import type { GroupsFlags } from './groups-ports';
import { flagGatedPublish, type GroupPublish } from './groups-messages';
import { membershipView } from './groups-membership';
import type { AudienceMember } from './groups-manage';

// A18 Groups for staff (MOD-12-API-09, P-0584; plan §4.1 admin table, rules 21–22; GAP-MOD12-10,
// -20, -22; TRX-369). One permission, `groups.moderate`, scoped by the group's country (its city's,
// else its owner's) and city; a group outside the admin's scopes is 404 (rule 21). Every write
// carries a reason and writes its audit event in the same transaction; no route returns a message
// body (rule 22). After a change, group.updated goes to every active member with their own row,
// unless `groups.enabled` is off for that member: rule 1 is member-facing (DECIDED, api-coordinator,
// 22 Dec 2026), so these routes keep working with the flag off and only the frames wait.

/** The admin acting, as every A18 call carries it. */
export interface GroupsAdminActor {
  context: AuditContext;
  adminId: string;
  scopes: Scope[];
}

export type AdminGroupsQuery = z.output<typeof AdminGroupsQuerySchema>;
export type AdminGroupMembersQuery = z.output<typeof AdminGroupMembersQuerySchema>;

/** The four status moves of A18. */
export type GroupStatusAction = 'approve' | 'pause' | 'resume' | 'remove';

export interface GroupsAdminStore {
  list(actor: GroupsAdminActor, query: AdminGroupsQuery): Promise<unknown>;
  /** The A18 detail, or a 404 when unknown or out of scope. */
  detail(actor: GroupsAdminActor, groupId: string): Promise<unknown>;
  /** P-0896 (TRX-671): a page of the group's members; a 404 when unknown or out of scope. */
  members(
    actor: GroupsAdminActor,
    groupId: string,
    query: AdminGroupMembersQuery,
  ): Promise<unknown>;
  act(actor: GroupsAdminActor, groupId: string, action: GroupStatusAction): Promise<unknown>;
  /**
   * P-0746 (GAP-MOD12-48): keeps the group and dismisses its reports: the open review cases its
   * reports opened are decided `dismiss`, their reports resolved `dismissed`; 409 `illegal_state`
   * when none is open.
   */
  dismissReports(actor: GroupsAdminActor, groupId: string): Promise<unknown>;
  transfer(actor: GroupsAdminActor, groupId: string, userId: string): Promise<unknown>;
  requestRename(actor: GroupsAdminActor, groupId: string, noteKey: string): Promise<unknown>;
  removeMember(actor: GroupsAdminActor, groupId: string, userId: string): Promise<unknown>;
  /** Every active member with their own row, and the group's status, for group.updated. */
  audience(groupId: string): Promise<{ status: string; members: AudienceMember[] } | null>;
}

export interface GroupsAdminDeps {
  store: GroupsAdminStore;
  publish: GroupPublish;
  logger: Logger;
  /** Rule 1 (member-facing): no frame to a member while `groups.enabled` is off for them. */
  flags: GroupsFlags;
}

export const createGroupsAdmin = (deps: GroupsAdminDeps) => {
  const publish = flagGatedPublish(deps.flags, deps.publish);
  /** group.updated to each active member, with their own membership; best effort. */
  const announce = async (groupId: string) => {
    try {
      const audience = await deps.store.audience(groupId);
      if (!audience) return;
      for (const member of audience.members) {
        try {
          await publish(member.userId, {
            type: 'group.updated',
            data: {
              group_id: groupId,
              status: audience.status,
              membership: membershipView(member.membership),
            },
          });
        } catch (error) {
          deps.logger.warn('group frame not published', {
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
    } catch (error) {
      deps.logger.warn('group frame audience not read', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };
  const announced = async <T>(groupId: string, write: Promise<T>): Promise<T> => {
    const result = await write;
    await announce(groupId);
    return result;
  };

  return {
    list: (actor: GroupsAdminActor, query: AdminGroupsQuery) => deps.store.list(actor, query),
    detail: (actor: GroupsAdminActor, groupId: string) => deps.store.detail(actor, groupId),
    members: (actor: GroupsAdminActor, groupId: string, query: AdminGroupMembersQuery) =>
      deps.store.members(actor, groupId, query),
    act: (actor: GroupsAdminActor, groupId: string, action: GroupStatusAction) =>
      announced(groupId, deps.store.act(actor, groupId, action)),
    transfer: (actor: GroupsAdminActor, groupId: string, userId: string) =>
      announced(groupId, deps.store.transfer(actor, groupId, userId)),
    requestRename: (actor: GroupsAdminActor, groupId: string, noteKey: string) =>
      announced(groupId, deps.store.requestRename(actor, groupId, noteKey)),
    removeMember: (actor: GroupsAdminActor, groupId: string, userId: string) =>
      announced(groupId, deps.store.removeMember(actor, groupId, userId)),
    // The group itself does not change, so no group.updated frame goes out.
    dismissReports: (actor: GroupsAdminActor, groupId: string) =>
      deps.store.dismissReports(actor, groupId),
  };
};

export type GroupsAdmin = ReturnType<typeof createGroupsAdmin>;
