import { ProblemError } from '../../../platform/errors';
import type { CursorCodec } from '../../../platform/pagination';
import {
  GROUPS_ENABLED_FLAG,
  GROUPS_PAGE_SIZE,
  kilometres,
  listModeOf,
  type GroupListMode,
  type GroupListQuery,
} from '../domain/groups';
import type {
  GroupDetailRow,
  GroupRow,
  GroupsFlags,
  GroupsReader,
  MembershipRow,
} from './groups-ports';

// `GET /v1/groups` and `GET /v1/groups/{id}` (MOD-12-API-02, P-0534; rules 1, 6, 8, 19, 23;
// TRX-321). Every read runs as the member, so 0135's policies decide what is readable; the reader
// adds the listing rules (active, undeleted, not invite-only) and rule 19 (a group whose owner is in
// a blocked pair with the caller is neither listed nor read).

export type GroupsCodecs = Record<GroupListMode, CursorCodec>;

export interface GroupsReadsDeps {
  reader: GroupsReader;
  flags: GroupsFlags;
  codecs: GroupsCodecs;
}

const membershipView = (my: MembershipRow | null) =>
  my
    ? {
        status: my.status,
        role: my.role,
        muted: my.muted,
        unread_count: my.unreadCount,
        last_read_at: my.lastReadAt,
        joined_at: my.joinedAt,
        requested_at: my.requestedAt,
      }
    : null;

export const cardView = (row: GroupRow) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  topic: row.topic,
  icon_key: row.iconKey,
  join_rule: row.joinRule,
  post_rule: row.postRule,
  status: row.status,
  member_count: row.memberCount,
  max_members: row.maxMembers,
  city_id: row.cityId,
  slug: row.slug,
  distance_km: row.distanceM === null ? null : kilometres(row.distanceM),
  my: membershipView(row.my),
});

export const detailView = (row: GroupDetailRow, memberId: string) => {
  const owner = row.ownerId === memberId;
  return {
    ...cardView(row),
    owner_id: row.ownerId,
    rules: row.rules,
    // The rename note is the owner's alone.
    review_note_key: owner ? row.reviewNoteKey : null,
    rename_requested_at: owner ? row.renameRequestedAt : null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export const createGroupsReads = (deps: GroupsReadsDeps) => {
  const enabled = async (memberId: string) => {
    if (!(await deps.flags.isOn(GROUPS_ENABLED_FLAG, { userId: memberId }))) {
      throw new ProblemError('feature_disabled');
    }
  };

  const list = async (memberId: string, query: GroupListQuery) => {
    await enabled(memberId);
    const mode = listModeOf(query);
    const codec = deps.codecs[mode];
    const at = codec.decode(query.cursor);
    const rows = await deps.reader.list(
      memberId,
      { mode, q: query.q, topic: query.topic },
      at ? { key: at.key, id: at.id } : undefined,
      GROUPS_PAGE_SIZE + 1,
    );
    const page = rows.slice(0, GROUPS_PAGE_SIZE);
    const last = page.at(-1);
    const more = rows.length > GROUPS_PAGE_SIZE;
    return {
      items: page.map(cardView),
      next_cursor:
        more && last ? codec.encode({ key: last.sortKey, id: last.id, toward: 'next' }) : null,
      has_more: more,
    };
  };

  const detail = async (memberId: string, groupId: string) => {
    await enabled(memberId);
    const row = await deps.reader.detail(memberId, groupId);
    if (!row) throw new ProblemError('not_found');
    return detailView(row, memberId);
  };

  return { list, detail };
};

export type GroupsReads = ReturnType<typeof createGroupsReads>;
