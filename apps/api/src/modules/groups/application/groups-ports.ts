import type { GroupListMode } from '../domain/groups';

export interface Position {
  key: string;
  id: string;
}

export interface MembershipRow {
  status: string;
  role: string;
  muted: boolean;
  unreadCount: number;
  lastReadAt: string | null;
  joinedAt: string | null;
  requestedAt: string | null;
}

export interface GroupRow {
  id: string;
  ownerId: string;
  name: string;
  description: string | null;
  topic: string;
  iconKey: string | null;
  joinRule: string;
  postRule: string;
  status: string;
  memberCount: number;
  maxMembers: number;
  cityId: number | null;
  slug: string | null;
  /** Metres, only in `near`. */
  distanceM: number | null;
  /** The keyset key of this row in its mode. */
  sortKey: string;
  my: MembershipRow | null;
}

export interface GroupDetailRow extends GroupRow {
  rules: { position: number; text: string }[];
  reviewNoteKey: string | null;
  renameRequestedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GroupListFilter {
  mode: GroupListMode;
  q?: string | undefined;
  topic?: string | undefined;
}

/** Reads as the member (0135's row policies apply), never across a blocked pair (rule 19). */
export interface GroupsReader {
  list(
    memberId: string,
    filter: GroupListFilter,
    after: Position | undefined,
    limit: number,
  ): Promise<GroupRow[]>;
  /** Null: not readable, removed or deleted, or the owner is in a blocked pair with the caller. */
  detail(memberId: string, groupId: string): Promise<GroupDetailRow | null>;
}

/** The platform flag reader (the first member route gated by a flag; reuse this port). */
export interface GroupsFlags {
  isOn(key: string, caller: { userId?: string }): Promise<boolean>;
}
