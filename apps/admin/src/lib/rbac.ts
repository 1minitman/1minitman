import type {
  AdminApprovalSchema,
  AdminGrantSchema,
  AdminPermissionSchema,
  AdminRoleDetailSchema,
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
export type RoleDetail = z.infer<typeof AdminRoleDetailSchema>;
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
export const permissionChange = ({ payload }: Pick<Approval, 'payload'>) =>
  setChange(asKeys(payload.before['permissions']), asKeys(payload.after['permissions']));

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

/** Hours until a request expires, to the nearest hour (72 h when just sent), at least 0. */
export const hoursLeft = (expiresAt: string, now = Date.now()) =>
  Math.max(0, Math.round((Date.parse(expiresAt) - now) / 3_600_000));

// ---- The A05 writes (MOD-01-ADM-03b) ----

type Catalogue = readonly Pick<Permission, 'key' | 'depends_on'>[];

/** The keys with every dependency they need, and theirs (the API adds none, A05 rule 4). */
export const withDependencies = (keys: Iterable<string>, catalogue: Catalogue) => {
  const byKey = new Map(catalogue.map((item) => [item.key, item]));
  const out = new Set<string>();
  const stack = [...keys];
  while (stack.length > 0) {
    const key = stack.pop() as string;
    if (out.has(key)) continue;
    out.add(key);
    stack.push(...(byKey.get(key)?.depends_on ?? []));
  }
  return out;
};

/** The ticked permissions that need this one; while any does, it stays ticked and locked. */
export const neededBy = (key: string, selected: ReadonlySet<string>, catalogue: Catalogue) =>
  catalogue
    .filter((item) => selected.has(item.key) && item.depends_on.includes(key))
    .map((item) => item.key)
    .sort();

/** Ticks a permission with its dependencies, or unticks it unless another ticked one needs it. */
export const togglePermission = (
  selected: ReadonlySet<string>,
  key: string,
  catalogue: Catalogue,
): ReadonlySet<string> => {
  if (!selected.has(key)) return withDependencies([...selected, key], catalogue);
  if (neededBy(key, selected, catalogue).length > 0) return selected;
  const next = new Set(selected);
  next.delete(key);
  return next;
};

/** What changes between two permission sets, each list by key. */
export const setChange = (before: Iterable<string>, after: Iterable<string>) => {
  const from = new Set(before);
  const to = new Set(after);
  return {
    added: [...to].filter((key) => !from.has(key)).sort(),
    removed: [...from].filter((key) => !to.has(key)).sort(),
  };
};

/** A custom role's key (A05 rule 3). */
export const KEY_PATTERN = /^[a-z_]{3,40}$/;

/** A key suggested from the name: lower case, words joined by `_`, at most 40 characters. */
export const suggestKey = (name: string) =>
  name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, '_')
    .replace(/^_+/, '')
    .slice(0, 40)
    .replace(/_+$/, '');

/** The limits the API checks on the A05 writes (`AdminRoleCreate`, `AdminReasonSchema`). */
export const LIMITS = {
  name: { min: 2, max: 60 },
  description: { min: 10, max: 500 },
  reason: { min: 5, max: 2000 },
  maxHolders: { min: 1, max: 32767 },
} as const;

const length = (value: string) => [...value.trim()].length;
const within = (value: string, { min, max }: { min: number; max: number }) =>
  length(value) >= min && length(value) <= max;

/** "" for no limit; otherwise a whole number in range, or `undefined` when it is not one. */
export const parseMaxHolders = (value: string): number | null | undefined => {
  const text = value.trim();
  if (text === '') return null;
  if (!/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return number >= LIMITS.maxHolders.min && number <= LIMITS.maxHolders.max ? number : undefined;
};

export interface RoleDraft {
  name: string;
  key: string;
  description: string;
  maxHolders: string;
  permissions: ReadonlySet<string>;
  reason: string;
}
export type DraftField = 'name' | 'key' | 'description' | 'max_holders' | 'permissions' | 'reason';
export interface DraftError {
  field: DraftField;
  message: MessageKey;
}

/** What to fix before a role is sent, in the order of the form. The key is fixed on an edit. */
export const draftErrors = (draft: RoleDraft, { checkKey }: { checkKey: boolean }) => {
  const errors: DraftError[] = [];
  if (!within(draft.name, LIMITS.name)) {
    errors.push({ field: 'name', message: 'admin.builder.error_name' });
  }
  if (checkKey && !KEY_PATTERN.test(draft.key)) {
    errors.push({ field: 'key', message: 'admin.builder.error_key' });
  }
  if (!within(draft.description, LIMITS.description)) {
    errors.push({ field: 'description', message: 'admin.builder.error_description' });
  }
  if (parseMaxHolders(draft.maxHolders) === undefined) {
    errors.push({ field: 'max_holders', message: 'admin.builder.error_max_holders' });
  }
  if (draft.permissions.size === 0) {
    errors.push({ field: 'permissions', message: 'admin.builder.error_permissions' });
  }
  if (!within(draft.reason, LIMITS.reason)) {
    errors.push({ field: 'reason', message: 'admin.builder.error_reason' });
  }
  return errors;
};

export type BuilderMode =
  | { kind: 'new' }
  | { kind: 'clone'; sourceId: string; permissions: readonly string[] }
  | {
      kind: 'edit';
      roleId: string;
      name: string;
      description: string;
      maxHolders: number | null;
      permissions: readonly string[];
    };

export type BuilderRequest =
  | {
      op: 'create';
      body: {
        key: string;
        name: string;
        description: string;
        max_holders?: number;
        permissions: string[];
        reason: string;
      };
    }
  | {
      op: 'clone';
      sourceId: string;
      body: {
        key: string;
        name: string;
        description: string;
        max_holders?: number;
        reason: string;
      };
    }
  | {
      op: 'update';
      roleId: string;
      body: { name?: string; description?: string; max_holders?: number | null; reason: string };
    }
  | { op: 'permissions'; roleId: string; body: { permissions: string[]; reason: string } };

const sameSet = (a: Iterable<string>, b: Iterable<string>) => {
  const { added, removed } = setChange(a, b);
  return added.length === 0 && removed.length === 0;
};

/**
 * The requests a valid draft sends (GAP-MOD01-40, points 1 and 2): a clone with its
 * permissions unchanged is a clone, with them changed a new role; an edit sends only what
 * changed, columns and permissions as two requests.
 */
export const builderRequests = (mode: BuilderMode, draft: RoleDraft): BuilderRequest[] => {
  const name = draft.name.trim();
  const description = draft.description.trim();
  const reason = draft.reason.trim();
  const maxHolders = parseMaxHolders(draft.maxHolders) ?? null;
  const permissions = [...draft.permissions].sort();
  const limit = maxHolders === null ? {} : { max_holders: maxHolders };
  if (mode.kind === 'edit') {
    const requests: BuilderRequest[] = [];
    const columns = {
      ...(name === mode.name ? {} : { name }),
      ...(description === mode.description ? {} : { description }),
      ...(maxHolders === mode.maxHolders ? {} : { max_holders: maxHolders }),
    };
    if (Object.keys(columns).length > 0) {
      requests.push({ op: 'update', roleId: mode.roleId, body: { ...columns, reason } });
    }
    if (!sameSet(mode.permissions, permissions)) {
      requests.push({ op: 'permissions', roleId: mode.roleId, body: { permissions, reason } });
    }
    return requests;
  }
  const columns = { key: draft.key, name, description, ...limit };
  if (mode.kind === 'clone' && sameSet(mode.permissions, permissions)) {
    return [{ op: 'clone', sourceId: mode.sourceId, body: { ...columns, reason } }];
  }
  return [{ op: 'create', body: { ...columns, permissions, reason } }];
};

/**
 * What a request changes, without its reason: two requests with the same key ask for the same
 * change, whatever reason each gives.
 */
export const requestKey = (request: BuilderRequest) => {
  const { reason: _reason, ...change } = request.body;
  return JSON.stringify({ ...request, body: change });
};

/**
 * The requests still to send after some were accepted: a builder edit whose second request was
 * refused sends only that one again, not the first a second time (#198 review).
 */
export const unsentRequests = (
  requests: readonly BuilderRequest[],
  sentKeys: ReadonlySet<string>,
) => requests.filter((request) => !sentKeys.has(requestKey(request)));

/** The role keys the signed-in admin holds now: none of their permissions can be changed here. */
export const heldRoleKeys = (roles: readonly { key: string }[] | undefined) =>
  new Set((roles ?? []).map((role) => role.key));

export const GRANT_SCOPES = ['global', 'country', 'city', 'queue'] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];

/** The scopes a role can be granted in: those at least one of its permissions allows. */
export const grantScopes = (permissions: readonly { allowed_scopes: readonly string[] }[]) =>
  GRANT_SCOPES.filter(
    (kind) => kind === 'global' || permissions.some((item) => item.allowed_scopes.includes(kind)),
  );

/** A date field's day as the end of that day in UTC, the time a grant ends. */
export const endOfDay = (day: string) => `${day}T23:59:59.000Z`;

/** The calendar day of a time, as a date field takes it. */
export const dayOf = (time: number | string) => new Date(time).toISOString().slice(0, 10);

export interface GrantDraft {
  adminId: string;
  roleId: string;
  scope: GrantScope;
  scopeValue: string;
  ends: string;
  reason: string;
}
export type GrantField = 'admin' | 'role' | 'scope_value' | 'ends' | 'reason';

/** Where a grant holds and until when: the part a grant and an invite's role share. */
export type GrantLimit = Pick<GrantDraft, 'scope' | 'scopeValue' | 'ends'>;

/** A grant everywhere with no end, the start of every choice. */
export const EVERYWHERE: GrantLimit = { scope: 'global', scopeValue: '', ends: '' };

/**
 * What to fix in a grant's scope value and end date. `endRequired`: a second super admin's grant
 * must end (rule 5; the API checks how soon).
 */
export const limitErrors = (
  limit: GrantLimit,
  { now = Date.now(), endRequired = false }: { now?: number; endRequired?: boolean } = {},
) => {
  const errors: { field: 'scope_value' | 'ends'; message: MessageKey }[] = [];
  const value = limit.scopeValue.trim();
  if (
    limit.scope !== 'global' &&
    (value === '' || (limit.scope === 'country' && !/^[A-Z]{2}$/.test(value)))
  ) {
    errors.push({ field: 'scope_value', message: `admin.grant.error_${limit.scope}` });
  }
  if (limit.ends === '' ? endRequired : !(Date.parse(endOfDay(limit.ends)) > now)) {
    errors.push({
      field: 'ends',
      message: limit.ends === '' ? 'admin.grant.error_ends_required' : 'admin.grant.error_ends',
    });
  }
  return errors;
};

/** A limit as the API takes it: a scope value only off global, an end only when chosen. */
export const limitBody = (limit: GrantLimit) => ({
  scope_kind: limit.scope,
  ...(limit.scope === 'global' ? {} : { scope_value: limit.scopeValue.trim() }),
  ...(limit.ends === '' ? {} : { expires_at: endOfDay(limit.ends) }),
});

/**
 * What to fix before a grant is sent, in the order of the form. `endRequired`: a second super
 * admin's grant must end (rule 5; the API checks how soon).
 */
export const grantErrors = (
  draft: GrantDraft,
  { now = Date.now(), endRequired = false }: { now?: number; endRequired?: boolean } = {},
) => {
  const errors: { field: GrantField; message: MessageKey }[] = [];
  if (draft.adminId === '') errors.push({ field: 'admin', message: 'admin.grant.error_admin' });
  if (draft.roleId === '') errors.push({ field: 'role', message: 'admin.grant.error_role' });
  errors.push(...limitErrors(draft, { now, endRequired }));
  if (!within(draft.reason, LIMITS.reason)) {
    errors.push({ field: 'reason', message: 'admin.builder.error_reason' });
  }
  return errors;
};

/** The grant's body for `POST /grants`. */
export const grantBody = (draft: GrantDraft) => ({
  admin_id: draft.adminId,
  role_id: draft.roleId,
  ...limitBody(draft),
  reason: draft.reason.trim(),
});

/**
 * Why a grant cannot be sent, before asking (GAP-MOD01-40, point 10): to yourself (rule 28), or
 * to a role already at its holder limit when the admin does not hold it yet (rule 5).
 */
export const grantBlock = ({
  meId,
  adminId,
  role,
  holderIds,
}: {
  meId: string | undefined;
  adminId: string;
  role: Pick<Role, 'holders' | 'max_holders'> | undefined;
  holderIds: readonly string[];
}): 'self' | 'full' | undefined => {
  if (adminId !== '' && adminId === meId) return 'self';
  if (
    role &&
    role.max_holders !== null &&
    role.holders >= role.max_holders &&
    !holderIds.includes(adminId)
  ) {
    return 'full';
  }
  return undefined;
};

/** What a grant row offers (A05f): extend needs an end date; none on your own or a break-glass. */
export const grantActions = (grant: Grant, meId: string | undefined) => {
  if (grant.admin_id === meId || grant.status === 'revoked') return [];
  const actions: ('extend' | 'revoke')[] = [];
  if (grant.status === 'live' && grant.expires_at !== null && !grant.is_break_glass) {
    actions.push('extend');
  }
  actions.push('revoke');
  return actions;
};

interface Page<T> {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
}

/** Every item of a paged list, up to `maxPages` pages, for the names the A05 pages show. */
export const collectPages = async <T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
  maxPages = 20,
) => {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const answer = await fetchPage(cursor);
    items.push(...answer.items);
    if (!answer.has_more || answer.next_cursor === null) break;
    cursor = answer.next_cursor;
  }
  return items;
};

/** Whether a new end date is later than the grant's current one (the API refuses otherwise). */
export const extendsGrant = (day: string, current: string | null) =>
  day !== '' && current !== null && Date.parse(endOfDay(day)) > Date.parse(current);
