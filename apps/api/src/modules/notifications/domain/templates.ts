// The rules of a notification template edit (MOD-11-API-04a; [ADM A25], rules 5 and 8;
// GAP-MOD11-17, TRX-152). Pure: the repository and the approval executor apply them to the row
// they hold locked.

/** The category whose templates may bypass quiet hours (rule 8). */
export const BYPASS_CATEGORY = 'security';

/** The fields a PATCH writes at once; `required_channels` goes through an approval instead. */
export const DIRECT_FIELDS = [
  'channels',
  'title_key',
  'body_key',
  'deep_link',
  'email_template',
  'bypass_quiet_hours',
  'is_active',
] as const;
export type DirectField = (typeof DIRECT_FIELDS)[number];

/**
 * What a PATCH asks for (GAP-MOD11-17): `required_channels` alone is an approval; other fields
 * are direct; both together, or nothing, is refused.
 */
export const patchKind = (
  changes: Record<string, unknown>,
): 'approval' | 'direct' | 'mixed' | 'empty' => {
  const fields = Object.keys(changes).filter((field) => changes[field] !== undefined);
  const approval = fields.includes('required_channels');
  if (fields.length === 0) return 'empty';
  if (!approval) return 'direct';
  return fields.length === 1 ? 'approval' : 'mixed';
};

export interface TemplateShape {
  category_key: string;
  channels: readonly string[];
  required_channels: readonly string[];
  bypass_quiet_hours: boolean;
}

export interface FieldProblem {
  path: string;
  message: string;
}

/** Rules 5 and 8 on the template as it would be after the change; null when it holds. */
export const templateProblem = (template: TemplateShape): FieldProblem | null => {
  const missing = template.required_channels.filter((c) => !template.channels.includes(c));
  if (missing.length > 0) {
    return {
      path: template.channels.length > 0 ? 'required_channels' : 'channels',
      message: `Required channels must be among the channels; not sent on: ${missing.join(', ')}`,
    };
  }
  if (template.bypass_quiet_hours && template.category_key !== BYPASS_CATEGORY) {
    return {
      path: 'bypass_quiet_hours',
      message: 'Only security templates may bypass quiet hours',
    };
  }
  return null;
};

/** A cursor over the codes, as the other admin lists encode theirs. */
export class BadCursorError extends Error {
  constructor() {
    super('The cursor does not belong to this list');
    this.name = 'BadCursorError';
  }
}

const LIST = 'templates';

export const encodeCursor = (code: string): string =>
  Buffer.from(JSON.stringify({ l: LIST, v: [code] })).toString('base64url');

export const decodeCursor = (cursor: string): string => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      l?: unknown;
      v?: unknown;
    };
    if (parsed.l === LIST && Array.isArray(parsed.v) && typeof parsed.v[0] === 'string') {
      return parsed.v[0];
    }
  } catch {
    // Refused below.
  }
  throw new BadCursorError();
};
