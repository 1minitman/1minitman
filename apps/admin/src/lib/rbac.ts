import type {
  AdminApprovalSchema,
  AdminGrantSchema,
  AdminPermissionSchema,
  AdminRoleMatrixSchema,
  AdminRoleSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';

// Admin spec A05 (MOD-01-ADM-03): what the role, permission, matrix and grant pages show, worked
// out from the A05 reads. Every label comes from the API (role names, permission descriptions)
// or from the catalogue; the boards' own role names and permission labels are not used
// (GAP-MOD01-40).

export type Permission = z.infer<typeof AdminPermissionSchema>;
export type Role = z.infer<typeof AdminRoleSchema>;
export type RoleMatrix = z.infer<typeof AdminRoleMatrixSchema>;
export type MatrixRole = RoleMatrix['roles'][number];
export type Grant = z.infer<typeof AdminGrantSchema>;
export type Approval = z.infer<typeof AdminApprovalSchema>;
export type ScopeKind = Grant['scope_kind'];

/**
 * The permission domains of the seed, in the order of the admin spec's Appendix A. Permissions
 * are grouped by `domain`; the boards' nine "areas" have no source (GAP-MOD01-40).
 */
export const DOMAINS = [
  'access',
  'members',
  'verification',
  'safety',
  'billing',
  'comms',
  'support',
  'content',
  'platform',
  'analytics',
  'privacy',
  'research',
] as const;
export type Domain = (typeof DOMAINS)[number];

const isDomain = (value: string): value is Domain => (DOMAINS as readonly string[]).includes(value);

/** The name of a domain; a domain the seed adds later shows its key until it has a name. */
export const domainName = (domain: string) =>
  isDomain(domain) ? t(`admin.rbac.domain.${domain}` as MessageKey) : domain;

/** Groups items by domain, in the order of `DOMAINS`, then any other domain by key. */
export const groupByDomain = <T extends { domain: string }>(items: readonly T[]) => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(item.domain);
    if (group) group.push(item);
    else groups.set(item.domain, [item]);
  }
  const rank = (domain: string) => (isDomain(domain) ? DOMAINS.indexOf(domain) : DOMAINS.length);
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([domain, members]) => ({ domain, items: members }));
};

/** System roles first, then custom ones; each by name. */
export const sortRoles = <T extends { is_system: boolean; name: string }>(roles: readonly T[]) =>
  [...roles].sort(
    (a, b) => Number(b.is_system) - Number(a.is_system) || a.name.localeCompare(b.name),
  );

export type RoleType = 'all' | 'system' | 'custom';
export type RoleStatus = 'any' | 'active' | 'retired';

/** The roles list's search (name or key, any case), type and status filters. */
export const filterRoles = <T extends Pick<Role, 'name' | 'key' | 'is_system' | 'archived_at'>>(
  roles: readonly T[],
  { search, type, status }: { search: string; type: RoleType; status: RoleStatus },
) => {
  const needle = search.trim().toLowerCase();
  return roles.filter(
    (role) =>
      (needle === '' || role.name.toLowerCase().includes(needle) || role.key.includes(needle)) &&
      (type === 'all' || role.is_system === (type === 'system')) &&
      (status === 'any' || (role.archived_at === null) === (status === 'active')),
  );
};

/** "2 of max 2" for a role with a holder limit, else the count alone. */
export const holdersText = ({ holders, max_holders }: Pick<Role, 'holders' | 'max_holders'>) =>
  max_holders === null
    ? String(holders)
    : t('admin.rbac.holders_of_max', { count: holders, max: max_holders });

const SCOPE_WORD: Record<Exclude<ScopeKind, 'global' | 'own'>, MessageKey> = {
  country: 'admin.rbac.scope_word.country',
  city: 'admin.rbac.scope_word.city',
  queue: 'admin.rbac.scope_word.queue',
};

/**
 * What a permission can be limited to: "Everywhere only", or the scope kinds besides global as
 * one phrase ("Country, city or queue"). `own` is never granted (DEC-010), so it is left out.
 */
export const limitText = (allowed: readonly ScopeKind[]) => {
  const words = (['country', 'city', 'queue'] as const)
    .filter((kind) => allowed.includes(kind))
    .map((kind) => t(SCOPE_WORD[kind]));
  if (words.length === 0) return t('admin.rbac.everywhere_only');
  const phrase = new Intl.ListFormat('en-GB', { type: 'disjunction' }).format(words);
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
};

export const CASE_KINDS = [
  'report',
  'badge_review',
  'media_review',
  'face_mismatch_review',
  'group_review',
  'appeal',
  'restriction_review',
  'safety_escalation',
  'abuse_rule_hit',
  'payment_risk',
] as const;

/** The name of a queue (`case_kind_t`); an unknown value shows as sent. */
export const queueName = (value: string) =>
  (CASE_KINDS as readonly string[]).includes(value)
    ? t(`admin.rbac.queue.${value}` as MessageKey)
    : value;

/** Names for scope values the page could read: country codes and city ids, as text. */
export interface PlaceNames {
  countries?: ReadonlyMap<string, string>;
  cities?: ReadonlyMap<string, string>;
}

/** A grant's scope: "Everywhere", "Country: Nigeria", "City: Lagos", "Queue: Badge review". */
export const scopeText = (
  { scope_kind, scope_value }: Pick<Grant, 'scope_kind' | 'scope_value'>,
  names: PlaceNames = {},
) => {
  const value = scope_value ?? '';
  switch (scope_kind) {
    case 'global':
      return t('admin.rbac.scope.everywhere');
    case 'own':
      return t('admin.rbac.scope.own');
    case 'country':
      return t('admin.rbac.scope.country', { value: names.countries?.get(value) ?? value });
    case 'city':
      return t('admin.rbac.scope.city', { value: names.cities?.get(value) ?? value });
    case 'queue':
      return t('admin.rbac.scope.queue', { value: queueName(value) });
  }
};

/** The roles that hold each permission: live roles only, system first, then by name. */
export const rolesByPermission = (matrix: RoleMatrix) => {
  const holders = new Map<string, MatrixRole[]>();
  for (const role of sortRoles(matrix.roles.filter((item) => item.archived_at === null))) {
    for (const key of role.permissions) {
      const list = holders.get(key);
      if (list) list.push(role);
      else holders.set(key, [role]);
    }
  }
  return holders;
};

/** An admin's name, or "Admin …1a2b" when the page could not read names (`admins.read`). */
export const adminName = (id: string, names?: ReadonlyMap<string, string>) =>
  names?.get(id) ?? t('admin.rbac.admin_unnamed', { id: id.slice(-4) });

/** The last four characters of an approval id, as the A01 ApprovalNotice shows them. */
export const shortId = (id: string) => `…${id.slice(-4)}`;

const asKeys = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** The permissions a `role.permissions.set` request adds and removes. */
export const permissionChange = ({ payload }: Pick<Approval, 'payload'>) => {
  const before = new Set(asKeys(payload.before['permissions']));
  const after = new Set(asKeys(payload.after['permissions']));
  return {
    added: [...after].filter((key) => !before.has(key)).sort(),
    removed: [...before].filter((key) => !after.has(key)).sort(),
  };
};

const DECIDED = new Set<Approval['status']>(['approved', 'executed', 'failed', 'rejected']);

/** One role's requests: those still waiting, and the latest one a second admin decided. */
export const roleRequests = (approvals: readonly Approval[], roleId: string) => {
  const mine = approvals.filter(
    (item) => item.target_type === 'admin_role' && item.target_id === roleId,
  );
  const decided = mine
    .filter((item) => DECIDED.has(item.status) && item.decided_at !== null)
    .sort((a, b) => (b.decided_at ?? '').localeCompare(a.decided_at ?? ''));
  return {
    pending: mine.filter((item) => item.status === 'pending'),
    /** Shown while the latest decision on the role is a rejection (GAP-MOD01-40). */
    rejected: decided[0]?.status === 'rejected' ? decided[0] : undefined,
  };
};

/** Whole hours until a request expires, at least 0. */
export const hoursLeft = (expiresAt: string, now = Date.now()) =>
  Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 3_600_000));
