import { ANNOUNCEMENT_PUBLISHED_FIELDS, type AnnouncementAudience } from '@1minitman/contracts';

// In-app announcements (MOD-11-API-05c; [ADM A26], rule 18; GAP-MOD11-41 to -48, coordinator
// 10 Dec 2026): the rules that need no database.

/** The fields an announcement's PATCH may change, in the table's order. */
export const ANNOUNCEMENT_FIELDS = [
  'title_key',
  'body_key',
  'cta_label_key',
  'cta_deep_link',
  'placement',
  'audience',
  'starts_at',
  'ends_at',
  'dismissible',
  'priority',
] as const;
export type AnnouncementField = (typeof ANNOUNCEMENT_FIELDS)[number];

/** The keys whose text must be published in `en` before an announcement goes live (GAP-45). */
export const ANNOUNCEMENT_KEYS = ['title_key', 'body_key', 'cta_label_key'] as const;

/** Rule 18: `{}` is every member, and publishing it needs a second admin. */
export const isEveryone = (audience: AnnouncementAudience | Record<string, unknown>): boolean =>
  Object.keys(audience).length === 0;

export type AnnouncementPatchKind = 'empty' | 'mixed' | 'fields' | 'publish' | 'end';

/** GAP-MOD11-42: a status change is sent on its own. */
export const announcementPatchKind = (
  changes: Partial<Record<AnnouncementField | 'status', unknown>>,
): AnnouncementPatchKind => {
  const fields = ANNOUNCEMENT_FIELDS.filter((field) => changes[field] !== undefined);
  if (changes.status === undefined) return fields.length === 0 ? 'empty' : 'fields';
  if (fields.length > 0) return 'mixed';
  return changes.status === 'published' ? 'publish' : 'end';
};

/** GAP-MOD11-43: the fields a published announcement refuses; empty when the change may go. */
export const lockedFields = (fields: readonly AnnouncementField[]): AnnouncementField[] =>
  fields.filter((field) => !(ANNOUNCEMENT_PUBLISHED_FIELDS as readonly string[]).includes(field));

/** The [SQL] checks on the row as it would be: a field problem, or null. */
export const announcementProblem = (row: {
  cta_label_key: string | null;
  cta_deep_link: string | null;
  starts_at: string;
  ends_at: string | null;
}): { path: string; message: string } | null => {
  if ((row.cta_label_key === null) !== (row.cta_deep_link === null)) {
    return { path: 'cta_deep_link', message: 'Give both CTA fields or neither' };
  }
  if (row.ends_at !== null && Date.parse(row.ends_at) <= Date.parse(row.starts_at)) {
    return { path: 'ends_at', message: 'The end comes after the start' };
  }
  return null;
};

export class BadAnnouncementCursorError extends Error {
  constructor() {
    super('The cursor does not belong to this list');
    this.name = 'BadAnnouncementCursorError';
  }
}

const LIST = 'announcements';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Newest first by id: `uuid_v7` ids sort by creation time. */
export const encodeAnnouncementCursor = (id: string): string =>
  Buffer.from(JSON.stringify({ l: LIST, v: [id] })).toString('base64url');

export const decodeAnnouncementCursor = (cursor: string): string => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    const id: unknown = Array.isArray(parsed.v) ? (parsed.v as unknown[])[0] : undefined;
    if (parsed.l === LIST && typeof id === 'string' && UUID.test(id)) return id;
  } catch {
    // Refused below.
  }
  throw new BadAnnouncementCursorError();
};
