// The rules of an admin broadcast (MOD-11-API-05a; [ADM A26], rules 15–17; GAP-MOD11-27 to -35,
// coordinator 10 Dec 2026). Pure: the repository and the approval executor apply them to the
// rows they hold locked.
import {
  BROADCAST_CANCELLABLE,
  BROADCAST_ESTIMATE_MAX_AGE_MINUTES,
  type BroadcastContent,
} from '@1minitman/contracts';
import type { FieldProblem } from './templates';

/** Rule 17: messages of this category are never broadcast. */
export const SECURITY_CATEGORY = 'security';

/** The audited verb of a send; the request is `broadcast.schedule.request` (plan §4). */
export const BROADCAST_SCHEDULE_ACTION = 'broadcast.schedule';

export interface CategoryFacts {
  key: string;
  is_transactional: boolean;
}

export interface TemplateFacts {
  category_key: string;
  channels: readonly string[];
  is_active: boolean;
}

export interface BroadcastSource {
  category_key: string;
  channels: readonly string[];
  template_code: string | null;
  content: BroadcastContent | null;
}

/**
 * Rule 17 (GAP-MOD11-30) and the source rule on the draft as it would be after the change:
 * the category exists and is not `security`; a transactional category takes a template only;
 * a template exists, is active, belongs to the category and offers every chosen channel;
 * content covers exactly the chosen channels. Null when it holds.
 */
export const broadcastProblem = (
  draft: BroadcastSource,
  category: CategoryFacts | null,
  template: TemplateFacts | null,
): FieldProblem | null => {
  if (!category) return { path: 'category_key', message: 'No such category' };
  if (category.key === SECURITY_CATEGORY) {
    return { path: 'category_key', message: 'Security messages are never broadcast' };
  }
  if ((draft.template_code === null) === (draft.content === null)) {
    return { path: 'content', message: 'Give a template or content, not both and not neither' };
  }
  if (draft.content !== null) {
    if (category.is_transactional) {
      return {
        path: 'content',
        message: 'A transactional category is broadcast with a template only',
      };
    }
    const written = Object.keys(draft.content).sort().join(',');
    if (written !== [...draft.channels].sort().join(',')) {
      return { path: 'content', message: 'Write content for each chosen channel and no other' };
    }
    return null;
  }
  if (!template) return { path: 'template_code', message: 'No such template' };
  if (!template.is_active) return { path: 'template_code', message: 'The template is inactive' };
  if (template.category_key !== category.key) {
    return { path: 'template_code', message: 'The template belongs to another category' };
  }
  const missing = draft.channels.filter((channel) => !template.channels.includes(channel));
  if (missing.length > 0) {
    return {
      path: 'channels',
      message: `The template is not sent on: ${missing.join(', ')}`,
    };
  }
  return null;
};

/**
 * GAP-MOD11-33: an estimate is fresh for `notifications.broadcast_estimate_max_age_minutes`
 * (P-1008, migration 0290; seeded at the contract's 15).
 */
export const estimateIsFresh = (
  computedAt: string | null | undefined,
  now: Date,
  maxAgeMinutes: number = BROADCAST_ESTIMATE_MAX_AGE_MINUTES,
): boolean => {
  if (!computedAt) return false;
  const age = now.getTime() - new Date(computedAt).getTime();
  return age >= 0 && age < maxAgeMinutes * 60_000;
};

/** P-1008 (TRX-784): the key's bounds; the contract's 15 is the fallback. */
export const ESTIMATE_MAX_AGE_SETTING = {
  fallback: BROADCAST_ESTIMATE_MAX_AGE_MINUTES,
  min: 1,
  max: 60,
} as const;

/** GAP-MOD11-34: `sent` and `cancelled` are final. */
export const isCancellable = (status: string): boolean =>
  (BROADCAST_CANCELLABLE as readonly string[]).includes(status);

/** A cursor over broadcast ids (uuid v7, so newest first by id), as the other lists encode theirs. */
export class BadBroadcastCursorError extends Error {
  constructor() {
    super('The cursor does not belong to this list');
    this.name = 'BadBroadcastCursorError';
  }
}

const LIST = 'broadcasts';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const encodeBroadcastCursor = (id: string): string =>
  Buffer.from(JSON.stringify({ l: LIST, v: [id] })).toString('base64url');

export const decodeBroadcastCursor = (cursor: string): string => {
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
  throw new BadBroadcastCursorError();
};
