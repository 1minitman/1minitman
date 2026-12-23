import {
  GroupInviteCandidatesPageSchema,
  GroupInviteResultSchema,
  GroupMembersPageSchema,
  GroupMembershipSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import { GROUPS_KEY } from './groups';

/**
 * D13A a group's details as a member sees them (MOD-12-MOB-04, P-0869): the group's members (paged;
 * a blocked pair never appears, rule 19), the member's own mute (no push for new messages, rule 14)
 * and Leave (rule 17), and inviting people they have matched or chatted with (rule 15; every active
 * member may). The owner's section (edit, roles, requests, transfer) waits for owner decisions
 * (GAP-MOD12-05, -07, -09, -11, -26).
 */

export type GroupMembersPage = z.infer<typeof GroupMembersPageSchema>;
export type GroupMember = GroupMembersPage['items'][number];
export type InviteCandidatesPage = z.infer<typeof GroupInviteCandidatesPageSchema>;
export type InviteCandidate = InviteCandidatesPage['items'][number];
export type InviteResult = z.infer<typeof GroupInviteResultSchema>;
export type InviteSkipReason = InviteResult['skipped'][number]['reason'];

export const groupMembersKey = (groupId: string) =>
  [...GROUPS_KEY, 'room', groupId, 'members'] as const;
export const inviteCandidatesKey = (q: string) => [...GROUPS_KEY, 'invite-candidates', q] as const;

/** The candidate search starts after a pause in typing, as D12's search does. */
export const CANDIDATE_SEARCH_PAUSE_MS = 300;

type Init = {
  params?: { path?: Record<string, string>; query?: Record<string, string> };
  body?: unknown;
};
type Call = (path: string, init?: Init) => Promise<{ data?: unknown }>;
export interface GroupAboutClient {
  GET: Call;
  POST: Call;
  PUT: Call;
}

export interface GroupAboutCalls {
  /** `GET /v1/groups/{id}/members`: active members, for active members (TRX-037). */
  members: (groupId: string, cursor?: string | null) => Promise<GroupMembersPage>;
  /** `PUT /v1/groups/{id}/mute`: the caller's membership. */
  mute: (groupId: string, muted: boolean) => Promise<z.infer<typeof GroupMembershipSchema>>;
  /** `POST /v1/groups/{id}/leave`: safe to repeat; the owner must transfer first (409). */
  leave: (groupId: string) => Promise<void>;
  /** `GET /v1/groups/invite-candidates`: people matched or chatted with; blocks excluded. */
  candidates: (q: string, cursor?: string | null) => Promise<InviteCandidatesPage>;
  /** `POST /v1/groups/{id}/invites`: each id invited or skipped with a reason. */
  invite: (groupId: string, inviteeIds: readonly string[]) => Promise<InviteResult>;
}

const group = (groupId: string) => ({ path: { id: groupId } });

export const createGroupAboutCalls = (client: GroupAboutClient): GroupAboutCalls => ({
  members: async (groupId, cursor) =>
    parseResponse(
      GroupMembersPageSchema,
      (
        await client.GET('/v1/groups/{id}/members', {
          params: { ...group(groupId), ...(cursor ? { query: { cursor } } : {}) },
        })
      ).data,
    ),
  mute: async (groupId, muted) =>
    parseResponse(
      GroupMembershipSchema,
      (await client.PUT('/v1/groups/{id}/mute', { params: group(groupId), body: { muted } })).data,
    ),
  leave: async (groupId) => {
    await client.POST('/v1/groups/{id}/leave', { params: group(groupId) });
  },
  candidates: async (q, cursor) => {
    const query: Record<string, string> = {};
    if (q) query.q = q;
    if (cursor) query.cursor = cursor;
    return parseResponse(
      GroupInviteCandidatesPageSchema,
      (await client.GET('/v1/groups/invite-candidates', { params: { query } })).data,
    );
  },
  invite: async (groupId, inviteeIds) =>
    parseResponse(
      GroupInviteResultSchema,
      (
        await client.POST('/v1/groups/{id}/invites', {
          params: group(groupId),
          body: { invitee_ids: [...inviteeIds] },
        })
      ).data,
    ),
});

export const groupAboutCalls = createGroupAboutCalls(api as unknown as GroupAboutClient);

/** The roles shown on a member row: the owner and admins; members carry none. */
export const roleTag = (role: GroupMember['role']) => (role === 'member' ? null : role);
