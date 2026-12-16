import type { AdminRoleHistoryEntrySchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { formatDay } from '../auth/format';
import { actionLabel, fieldLabel } from './approvals';
import { actorText } from './audit';
import { t, type MessageKey } from './i18n';
import { adminName, scopeText, type PlaceNames, type ScopeKind } from './rbac';

// The A05 History tab (P-0321, board A-A05b): one line of words for each row of
// `GET /roles/{role_id}/history` (TRX-183). The actions are those the role and grant executors
// write (rbac-executors.ts) and the `<action>.request` rows the approval engine writes when one
// is sent for approval. The board draws "Granted to …", "Grant to … ended" and "Role created …";
// every other line is provisional copy (GAP-MOD01-61, PLACEHOLDER).

export type RoleHistoryEntry = z.infer<typeof AdminRoleHistoryEntrySchema>;

/** A catalogue key and the values that fill it. */
export interface HistoryText {
  key: MessageKey;
  values?: Record<string, string>;
}

const REQUEST = '.request';
const SCOPE_KINDS = ['global', 'own', 'country', 'city', 'queue'] as const;

const field = (record: Record<string, unknown> | null, key: string) => record?.[key];
const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);
const count = (value: unknown) => String(Array.isArray(value) ? value.length : 0);

/** The admin a grant row is about: the name the row carries, else the end of the id. */
const granteeOf = (entry: RoleHistoryEntry, names?: ReadonlyMap<string, string>) =>
  entry.grantee_display_name ??
  (entry.grantee_id ? adminName(entry.grantee_id, names) : t('admin.audit.actor_admin'));

/** The scope a new grant was given, as the Holders tab writes it ("Everywhere", "City: Lagos"). */
const scopeOf = (after: Record<string, unknown> | null, places: PlaceNames) => {
  const kind = text(field(after, 'scope_kind'));
  if (!kind || !SCOPE_KINDS.includes(kind as ScopeKind)) return undefined;
  const value = text(field(after, 'scope_value')) ?? null;
  return scopeText({ scope_kind: kind as ScopeKind, scope_value: value }, places);
};

/**
 * What happened, from the action and the row's names and fields. An action this list does not
 * know shows the console's action label, or its own name (GAP-MOD01-47).
 */
export const historyWhat = (
  entry: RoleHistoryEntry,
  places: PlaceNames = {},
  names?: ReadonlyMap<string, string>,
): HistoryText => {
  const { action, after } = entry;
  if (action.endsWith(REQUEST)) {
    const label = actionLabel(action.slice(0, -REQUEST.length));
    return entry.grantee_id || entry.grantee_display_name
      ? {
          key: 'admin.role.history_requested_for',
          values: { action: label, name: granteeOf(entry, names) },
        }
      : { key: 'admin.role.history_requested', values: { action: label } };
  }
  switch (action) {
    case 'role.create':
      return { key: 'admin.role.history_created' };
    case 'role.clone':
      // The source by name while it exists (TRX-195); both lines are provisional (GAP-MOD01-61).
      return entry.source_role_name
        ? { key: 'admin.role.history_cloned_from', values: { source: entry.source_role_name } }
        : { key: 'admin.role.history_cloned' };
    case 'role.update': {
      const fields = Object.keys(after ?? {}).map(fieldLabel);
      return fields.length === 0
        ? { key: 'admin.role.history_edited' }
        : { key: 'admin.role.history_edited_fields', values: { fields: fields.join(', ') } };
    }
    case 'role.permissions.set':
      return {
        key: 'admin.role.history_permissions',
        values: { added: count(field(after, 'added')), removed: count(field(after, 'removed')) },
      };
    case 'role.retire':
      return { key: 'admin.role.history_retired' };
    case 'role.restore':
      return { key: 'admin.role.history_restored' };
    case 'grant.create': {
      const name = granteeOf(entry, names);
      const scope = scopeOf(after, places) ?? t('admin.rbac.scope.everywhere');
      const ends = text(field(after, 'expires_at'));
      return ends
        ? {
            key: 'admin.role.history_granted_until',
            values: { name, scope, ends: formatDay(ends) },
          }
        : { key: 'admin.role.history_granted', values: { name, scope } };
    }
    // Removed by an admin, or ended by its time limit (TRX-198): the board's same line.
    case 'grant.revoke':
    case 'grant.expire':
      return { key: 'admin.role.history_ended', values: { name: granteeOf(entry, names) } };
    case 'grant.extend': {
      const name = granteeOf(entry, names);
      const ends = text(field(after, 'expires_at'));
      return ends
        ? { key: 'admin.role.history_extended', values: { name, ends: formatDay(ends) } }
        : { key: 'admin.role.history_extended_plain', values: { name } };
    }
    default:
      return { key: 'admin.role.history_other', values: { action: actionLabel(action) } };
  }
};

/**
 * Who did it (board A05b). A row of an approved request reads "{requester} · approved by
 * {approver}" (TRX-195, GAP-MOD01-60): on the executed row the actor is the approver, so the
 * requester comes from `requester_display_name`. Any other row names its actor, or "An admin" or
 * "System", with "· approved by …" only when there is an approver who is not the name shown.
 */
export const historyWho = (
  entry: Pick<
    RoleHistoryEntry,
    | 'actor_kind'
    | 'admin_display_name'
    | 'action'
    | 'requester_display_name'
    | 'approver_display_name'
  >,
) => {
  // A grant that reached its end time (TRX-198): board A05b's "System · time limit reached".
  if (entry.action === 'grant.expire' && entry.actor_kind === 'system') {
    return t('admin.role.history_time_limit');
  }
  const { requester_display_name: requester, approver_display_name: approver } = entry;
  if (requester && approver) {
    return t('admin.role.history_who_approved', { who: requester, approver });
  }
  const who = actorText(entry);
  return approver && approver !== who
    ? t('admin.role.history_who_approved', { who, approver })
    : who;
};

/** The keys of the whole line, filled in. */
export const historyLine = (
  entry: RoleHistoryEntry,
  places: PlaceNames = {},
  names?: ReadonlyMap<string, string>,
) => {
  const what = historyWhat(entry, places, names);
  return { what: t(what.key, what.values), who: historyWho(entry) };
};

/** Whether a row names a city, so the page reads the city names only when one does. */
export const namesCity = (entries: readonly RoleHistoryEntry[]) =>
  entries.some((entry) => field(entry.after, 'scope_kind') === 'city');
