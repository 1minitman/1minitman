import { createHash } from 'node:crypto';
import type { AdminCatalogueType } from '@1minitman/contracts';

/**
 * The admin catalogue types (MOD-02-API-07; plan §4.1, rule 18; GAP-MOD02-16, TRX-130): the
 * table behind each `/catalogues/{type}`, its columns and who may change which of them.
 * Column names are a fixed list here and never come from a request.
 */
export interface CatalogueDef {
  type: AdminCatalogueType;
  /** The resource in audit actions, snake case: `catalogue.<resource>.create|update|deactivate`. */
  resource: string;
  table: string;
  id: { column: string; kind: 'int' | 'text' };
  /** Every column the API returns, in order. */
  columns: readonly string[];
  /** Columns set on create (the id is generated for `int` ids). */
  createColumns: readonly string[];
  /** Columns a PATCH may set under `catalogues.manage`. */
  direct: readonly string[];
  /** Columns a PATCH may set only through approval. */
  approval?: { permission: string; action: string; fields: readonly string[] };
  /** The create goes through approval under this permission and action. */
  createApproval?: { permission: string; action: string };
  /** `ORDER BY` of the admin list: columns, ascending unless `desc`. */
  orderBy: readonly { column: string; desc?: true }[];
}

const def = (d: CatalogueDef) => d;

export const CATALOGUES: Record<AdminCatalogueType, CatalogueDef> = {
  prompts: def({
    type: 'prompts',
    resource: 'prompt',
    table: 'prompts',
    id: { column: 'id', kind: 'int' },
    columns: ['id', 'key', 'text_key', 'allows_text', 'allows_voice', 'sort', 'is_active'],
    createColumns: ['key', 'text_key', 'allows_text', 'allows_voice', 'sort'],
    direct: ['text_key', 'allows_text', 'allows_voice', 'sort', 'is_active'],
    orderBy: [{ column: 'sort' }, { column: 'key' }],
  }),
  vibes: def({
    type: 'vibes',
    resource: 'vibe_tag',
    table: 'vibe_tags',
    id: { column: 'id', kind: 'int' },
    columns: ['id', 'slug', 'category', 'label_key', 'aliases', 'popularity', 'is_active'],
    createColumns: ['slug', 'category', 'label_key', 'aliases', 'popularity'],
    direct: ['category', 'label_key', 'aliases', 'popularity', 'is_active'],
    orderBy: [{ column: 'slug' }],
  }),
  effects: def({
    type: 'effects',
    resource: 'message_effect',
    table: 'message_effects',
    id: { column: 'key', kind: 'text' },
    columns: ['key', 'label_key', 'animation_ref', 'min_role', 'plays_once', 'is_active'],
    createColumns: ['key', 'label_key', 'animation_ref', 'min_role', 'plays_once'],
    direct: ['label_key', 'animation_ref', 'min_role', 'plays_once', 'is_active'],
    orderBy: [{ column: 'key' }],
  }),
  options: def({
    type: 'options',
    resource: 'option',
    table: 'options',
    id: { column: 'id', kind: 'int' },
    columns: ['id', 'set_key', 'key', 'label_key', 'sort', 'is_prefer_not_to_say', 'is_active'],
    createColumns: ['set_key', 'key', 'label_key', 'sort', 'is_prefer_not_to_say'],
    direct: ['label_key', 'sort', 'is_prefer_not_to_say', 'is_active'],
    orderBy: [{ column: 'set_key' }, { column: 'sort' }, { column: 'key' }],
  }),
  industries: def({
    type: 'industries',
    resource: 'industry',
    table: 'industries',
    id: { column: 'id', kind: 'int' },
    columns: ['id', 'slug', 'label_key', 'aliases', 'is_active'],
    createColumns: ['slug', 'label_key', 'aliases'],
    direct: ['label_key', 'aliases', 'is_active'],
    orderBy: [{ column: 'slug' }],
  }),
  languages: def({
    type: 'languages',
    resource: 'language',
    table: 'languages',
    id: { column: 'code', kind: 'text' },
    columns: [
      'code',
      'name_key',
      'native_name',
      'aliases',
      'is_app_locale',
      'popularity',
      'is_active',
    ],
    createColumns: ['code', 'name_key', 'native_name', 'aliases', 'popularity'],
    // TRX-027: of a non-app language only.
    direct: ['aliases', 'popularity', 'is_active'],
    approval: {
      permission: 'config.markets',
      action: 'language.app_locale.update',
      fields: ['is_app_locale'],
    },
    orderBy: [{ column: 'popularity', desc: true }, { column: 'code' }],
  }),
  'report-reasons': def({
    type: 'report-reasons',
    resource: 'report_reason',
    table: 'report_reasons',
    id: { column: 'key', kind: 'text' },
    columns: [
      'key',
      'label_key',
      'severity',
      'sla_minutes',
      'human_within_1h',
      'sort',
      'is_active',
    ],
    createColumns: ['key', 'label_key', 'severity', 'sla_minutes', 'human_within_1h', 'sort'],
    direct: ['label_key', 'sort', 'is_active'],
    approval: {
      permission: 'abuse_rules.manage',
      action: 'report_reason.update',
      fields: ['severity', 'sla_minutes', 'human_within_1h'],
    },
    createApproval: { permission: 'abuse_rules.manage', action: 'report_reason.create' },
    orderBy: [{ column: 'sort' }, { column: 'key' }],
  }),
};

/** The columns whose values make up the content `ETag`: every column any write may change. */
export const editableColumns = (d: CatalogueDef): readonly string[] => [
  ...d.direct,
  ...(d.approval?.fields ?? []),
];

/**
 * The content `ETag` of a row (GAP-MOD02-16 decision 1): the first 16 hex characters of the
 * SHA-256 of its editable columns, as JSON in a fixed order. The catalogue tables have no
 * version column, so the content is the version; a column no write can change does not count.
 */
export const contentEtag = (d: CatalogueDef, row: Record<string, unknown>): string =>
  createHash('sha256')
    .update(JSON.stringify(editableColumns(d).map((column) => row[column] ?? null)))
    .digest('hex')
    .slice(0, 16);

export type PatchKind = 'direct' | 'approval';

/**
 * Which permission a PATCH body needs: the direct fields, the approval fields, or (both named)
 * neither, which is a 422 (GAP-MOD02-16 decision 7).
 */
export const patchKind = (d: CatalogueDef, body: Record<string, unknown>): PatchKind | 'mixed' => {
  const named = Object.keys(body).filter((key) => key !== 'reason' && key !== 'approver_id');
  const approval = named.filter((key) => d.approval?.fields.includes(key));
  if (approval.length === 0) return 'direct';
  return approval.length === named.length ? 'approval' : 'mixed';
};

/** The audit verb of a direct change: deactivate when it turns `is_active` off, else update. */
export const auditVerb = (
  before: Record<string, unknown>,
  changes: Record<string, unknown>,
): 'update' | 'deactivate' =>
  changes.is_active === false && before.is_active === true ? 'deactivate' : 'update';
