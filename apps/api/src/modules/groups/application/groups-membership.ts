import { ProblemError } from '../../../platform/errors';
import { GROUPS_ENABLED_FLAG } from '../domain/groups';
import type { GroupsFlags, MembershipRow } from './groups-ports';

// Join, leave, mute, approve, decline and remove (MOD-12-API-04, P-0547; rules 8, 9, 17, 19;
// TRX-332). The rules are held by 0146's definers in the database; this maps their refusals to the
// contract's answers and reads back what the client shows.

/** A refusal of 0146, by its message (each with its own SQLSTATE in the definer). */
export type MembershipRefusal =
  | 'not found'
  | 'group paused'
  | 'badge required'
  | 'invite only'
  | 'banned'
  | 'group full'
  | 'owner cannot leave'
  | 'group role required'
  | 'not pending';

export interface GroupMemberRow {
  userId: string;
  nickname: string | null;
  role: string;
  status: string;
  joinedAt: string | null;
  requestedAt: string | null;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; refusal: MembershipRefusal };

export interface GroupsMembershipWriter {
  join(memberId: string, groupId: string): Promise<Outcome<MembershipRow>>;
  leave(memberId: string, groupId: string): Promise<Outcome<null>>;
  /** Null: the caller holds no active membership. */
  mute(memberId: string, groupId: string, muted: boolean): Promise<MembershipRow | null>;
  decide(
    managerId: string,
    groupId: string,
    userId: string,
    approve: boolean,
  ): Promise<Outcome<GroupMemberRow>>;
  remove(managerId: string, groupId: string, userId: string): Promise<Outcome<GroupMemberRow>>;
}

export interface GroupsMembershipDeps {
  writer: GroupsMembershipWriter;
  flags: GroupsFlags;
}

/** The contract's answer to each refusal. */
export const problemOf = (refusal: MembershipRefusal): ProblemError => {
  switch (refusal) {
    case 'not found':
      return new ProblemError('not_found');
    case 'group paused':
      return new ProblemError('group_paused');
    case 'badge required':
      // TRX-002: joining needs the Black Badge (the B0 trigger).
      return new ProblemError('entitlement', { entitlement: 'groups.join', upsell: 'B0' });
    case 'invite only':
    case 'group role required':
      return new ProblemError('group_role_required');
    case 'banned':
      return new ProblemError('group_banned');
    case 'group full':
      return new ProblemError('group_full');
    case 'owner cannot leave':
      return new ProblemError('owner_cannot_leave');
    case 'not pending':
      return new ProblemError('not_pending');
  }
};

export const membershipView = (row: MembershipRow) => ({
  status: row.status,
  role: row.role,
  muted: row.muted,
  unread_count: row.unreadCount,
  last_read_at: row.lastReadAt,
  joined_at: row.joinedAt,
  requested_at: row.requestedAt,
});

export const memberView = (row: GroupMemberRow) => ({
  user_id: row.userId,
  nickname: row.nickname,
  photo_url: null,
  role: row.role,
  status: row.status,
  joined_at: row.joinedAt,
  requested_at: row.requestedAt,
});

const settled = <T>(outcome: Outcome<T>): T => {
  if (!outcome.ok) throw problemOf(outcome.refusal);
  return outcome.value;
};

export const createGroupsMembership = (deps: GroupsMembershipDeps) => {
  const enabled = async (memberId: string) => {
    if (!(await deps.flags.isOn(GROUPS_ENABLED_FLAG, { userId: memberId }))) {
      throw new ProblemError('feature_disabled');
    }
  };
  return {
    join: async (memberId: string, groupId: string) => {
      await enabled(memberId);
      return membershipView(settled(await deps.writer.join(memberId, groupId)));
    },
    leave: async (memberId: string, groupId: string) => {
      await enabled(memberId);
      settled(await deps.writer.leave(memberId, groupId));
    },
    mute: async (memberId: string, groupId: string, muted: boolean) => {
      await enabled(memberId);
      const row = await deps.writer.mute(memberId, groupId, muted);
      if (!row) throw new ProblemError('not_found');
      return membershipView(row);
    },
    approve: async (managerId: string, groupId: string, userId: string) => {
      await enabled(managerId);
      return memberView(settled(await deps.writer.decide(managerId, groupId, userId, true)));
    },
    decline: async (managerId: string, groupId: string, userId: string) => {
      await enabled(managerId);
      return memberView(settled(await deps.writer.decide(managerId, groupId, userId, false)));
    },
    remove: async (managerId: string, groupId: string, userId: string) => {
      await enabled(managerId);
      return memberView(settled(await deps.writer.remove(managerId, groupId, userId)));
    },
  };
};

export type GroupsMembership = ReturnType<typeof createGroupsMembership>;
