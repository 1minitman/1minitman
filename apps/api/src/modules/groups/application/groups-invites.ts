import { ProblemError } from '../../../platform/errors';
import type { CursorCodec } from '../../../platform/pagination';
import { GROUPS_ENABLED_FLAG, GROUPS_PAGE_SIZE } from '../domain/groups';
import {
  memberView,
  membershipView,
  problemOf,
  type GroupMemberRow,
  type Outcome,
} from './groups-membership';
import type { GroupsFlags, MembershipRow, Position } from './groups-ports';

// Invites and the member reads (MOD-12-API-05, P-0550; rules 15, 16, 19; TRX-335). The rules are
// held by 0149's definers; this maps their refusals to the contract's answers and pages the reads.

export interface GroupInviteRow {
  id: string;
  groupId: string;
  groupName: string;
  inviterId: string;
  inviteeId: string;
  status: string;
  createdAt: string;
  respondedAt: string | null;
  expiresAt: string;
}

export type InviteSkipReason =
  | 'not_connected'
  | 'already_member'
  | 'already_invited'
  | 'over_batch'
  | 'unavailable'
  | 'declined_recently';

export interface InviteSendRow {
  userId: string;
  invite: GroupInviteRow | null;
  reason: InviteSkipReason | null;
}

export interface CandidateRow {
  userId: string;
  nickname: string | null;
  sortKey: string;
}

export interface MemberListRow extends GroupMemberRow {
  sortKey: string;
}

export interface GroupsInvitesStore {
  send(memberId: string, groupId: string, inviteeIds: string[]): Promise<Outcome<InviteSendRow[]>>;
  accept(
    memberId: string,
    inviteId: string,
  ): Promise<Outcome<{ invite: GroupInviteRow; membership: MembershipRow }>>;
  decline(memberId: string, inviteId: string): Promise<Outcome<GroupInviteRow>>;
  mine(memberId: string, after: Position | undefined, limit: number): Promise<GroupInviteRow[]>;
  candidates(
    memberId: string,
    q: string | undefined,
    after: Position | undefined,
    limit: number,
  ): Promise<CandidateRow[]>;
  members(
    memberId: string,
    groupId: string,
    status: 'active' | 'pending_approval',
    after: Position | undefined,
    limit: number,
  ): Promise<Outcome<MemberListRow[]>>;
}

export interface GroupsInvitesCodecs {
  mine: CursorCodec;
  candidates: CursorCodec;
  members: CursorCodec;
  pending: CursorCodec;
}

export interface GroupsInvitesDeps {
  store: GroupsInvitesStore;
  flags: GroupsFlags;
  codecs: GroupsInvitesCodecs;
}

/** A member-list key: the rank (0–2) and a UTC instant, as `list_group_members` sorts. */
export const MEMBER_SORT_KEY = /^[0-2]\|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export const inviteView = (row: GroupInviteRow) => ({
  id: row.id,
  group_id: row.groupId,
  group_name: row.groupName,
  inviter_id: row.inviterId,
  invitee_id: row.inviteeId,
  status: row.status,
  created_at: row.createdAt,
  responded_at: row.respondedAt,
  expires_at: row.expiresAt,
});

/**
 * A timestamp keyset key is microseconds since the epoch (`isKeysetKey`), never the ISO text: the
 * store answers `created_at` as `YYYY-MM-DDTHH:MM:SS.ffffffZ`, exact to the microsecond.
 */
export const epochMicros = (iso: string): string =>
  (BigInt(Date.parse(`${iso.slice(0, 19)}Z`)) * 1000n + BigInt(iso.slice(20, 26))).toString();

const settled = <T>(outcome: Outcome<T>): T => {
  if (!outcome.ok) throw problemOf(outcome.refusal);
  return outcome.value;
};

const paged = <R extends { sortKey: string }, I>(
  rows: R[],
  idOf: (row: R) => string,
  codec: CursorCodec,
  view: (row: R) => I,
) => {
  const page = rows.slice(0, GROUPS_PAGE_SIZE);
  const last = page.at(-1);
  const more = rows.length > GROUPS_PAGE_SIZE;
  return {
    items: page.map(view),
    next_cursor:
      more && last ? codec.encode({ key: last.sortKey, id: idOf(last), toward: 'next' }) : null,
    has_more: more,
  };
};

export const createGroupsInvites = (deps: GroupsInvitesDeps) => {
  const enabled = async (memberId: string) => {
    if (!(await deps.flags.isOn(GROUPS_ENABLED_FLAG, { userId: memberId }))) {
      throw new ProblemError('feature_disabled');
    }
  };
  const after = (codec: CursorCodec, cursor: string | undefined): Position | undefined => {
    const at = codec.decode(cursor);
    return at ? { key: at.key, id: at.id } : undefined;
  };
  return {
    send: async (memberId: string, groupId: string, inviteeIds: string[]) => {
      await enabled(memberId);
      const rows = settled(await deps.store.send(memberId, groupId, inviteeIds));
      return {
        created: rows.flatMap((row) => (row.invite ? [inviteView(row.invite)] : [])),
        skipped: rows.flatMap((row) =>
          row.reason ? [{ user_id: row.userId, reason: row.reason }] : [],
        ),
      };
    },
    accept: async (memberId: string, inviteId: string) => {
      await enabled(memberId);
      const { invite, membership } = settled(await deps.store.accept(memberId, inviteId));
      return { invite: inviteView(invite), membership: membershipView(membership) };
    },
    decline: async (memberId: string, inviteId: string) => {
      await enabled(memberId);
      return {
        invite: inviteView(settled(await deps.store.decline(memberId, inviteId))),
        membership: null,
      };
    },
    mine: async (memberId: string, cursor: string | undefined) => {
      await enabled(memberId);
      const rows = await deps.store.mine(
        memberId,
        after(deps.codecs.mine, cursor),
        GROUPS_PAGE_SIZE + 1,
      );
      return paged(
        rows.map((row) => ({ ...row, sortKey: epochMicros(row.createdAt) })),
        (row) => row.id,
        deps.codecs.mine,
        inviteView,
      );
    },
    candidates: async (memberId: string, q: string | undefined, cursor: string | undefined) => {
      await enabled(memberId);
      const rows = await deps.store.candidates(
        memberId,
        q,
        after(deps.codecs.candidates, cursor),
        GROUPS_PAGE_SIZE + 1,
      );
      return paged(
        rows,
        (row) => row.userId,
        deps.codecs.candidates,
        (row) => ({
          user_id: row.userId,
          nickname: row.nickname,
          photo_url: null,
        }),
      );
    },
    members: async (
      memberId: string,
      groupId: string,
      status: 'active' | 'pending_approval',
      cursor: string | undefined,
    ) => {
      await enabled(memberId);
      // A cursor from the active list is refused by the pending one, and the other way round.
      const codec = status === 'active' ? deps.codecs.members : deps.codecs.pending;
      const at = after(codec, cursor);
      if (at && !MEMBER_SORT_KEY.test(at.key)) {
        throw new ProblemError('validation', {
          detail: 'The cursor is not valid for this list.',
          errors: [
            {
              path: 'cursor',
              code: 'invalid_format',
              message: 'Cursor is not an opaque cursor issued by this API',
            },
          ],
        });
      }
      const rows = settled(
        await deps.store.members(memberId, groupId, status, at, GROUPS_PAGE_SIZE + 1),
      );
      return paged(rows, (row) => row.userId, codec, memberView);
    },
  };
};

export type GroupsInvites = ReturnType<typeof createGroupsInvites>;
