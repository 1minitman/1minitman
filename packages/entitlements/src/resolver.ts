import { ENTITLEMENTS, ENTITLEMENT_KEYS, type EntitlementSet, type EntitlementValue } from './keys';
import { MEMBER_ROLES, PLANS, type MemberRole, type Plan } from './roles';

/*
 * The read-only entitlement resolver (MOD-03-API-08, ruling R2; GAP-MOD03-22, TRX-144). The
 * values live in the seeded `role_entitlements`; `v_member_entitlements` joins them to the
 * member's role. The resolved set is cached in Redis `ent:{user_id}` for 10 minutes [DD §14].
 * Nothing here changes an entitlement: MOD-10 owns that and clears the cache when it does.
 */

/** What `GET /v1/me/entitlements` answers. */
export interface MemberEntitlements {
  role: MemberRole;
  plan: Plan;
  isVerified: boolean;
  isRestricted: boolean;
  entitlements: EntitlementSet;
}

/** [DD §14]: `ent:{user_id}`, 10 minutes. */
export const ENTITLEMENT_CACHE_SECONDS = 600;
export const entitlementCacheKey = (memberId: string) => `ent:${memberId}`;

/** Raised when stored entitlements do not match the vocabulary of this package. */
export class EntitlementShapeError extends Error {
  override readonly name = 'EntitlementShapeError';
}

const valueOk = (type: (typeof ENTITLEMENTS)[keyof typeof ENTITLEMENTS], value: unknown) => {
  if (type === 'bool') return typeof value === 'boolean';
  if (type === 'int') return Number.isInteger(value);
  return value === null || Number.isInteger(value);
};

/** Checks a stored map: exactly the known keys, each value of its type (`null` = unlimited). */
export const parseEntitlementSet = (raw: unknown): EntitlementSet => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new EntitlementShapeError('entitlements are not an object');
  }
  const map = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(map).filter((key) => !(key in ENTITLEMENTS));
  if (unknownKeys.length > 0) {
    throw new EntitlementShapeError(`unknown entitlement keys: ${unknownKeys.join(', ')}`);
  }
  const set = {} as Record<string, EntitlementValue>;
  for (const key of ENTITLEMENT_KEYS) {
    if (!(key in map)) throw new EntitlementShapeError(`missing entitlement ${key}`);
    if (!valueOk(ENTITLEMENTS[key], map[key])) {
      throw new EntitlementShapeError(`entitlement ${key} is not ${ENTITLEMENTS[key]}`);
    }
    set[key] = map[key] as EntitlementValue;
  }
  return set as EntitlementSet;
};

/** Checks a whole resolved record (from the database or the cache). */
export const parseMemberEntitlements = (raw: unknown): MemberEntitlements => {
  const record = (raw ?? {}) as Record<string, unknown>;
  if (!MEMBER_ROLES.includes(record.role as MemberRole)) {
    throw new EntitlementShapeError('unknown role');
  }
  if (!PLANS.includes(record.plan as Plan)) throw new EntitlementShapeError('unknown plan');
  if (typeof record.isVerified !== 'boolean' || typeof record.isRestricted !== 'boolean') {
    throw new EntitlementShapeError('flags are not booleans');
  }
  return {
    role: record.role as MemberRole,
    plan: record.plan as Plan,
    isVerified: record.isVerified,
    isRestricted: record.isRestricted,
    entitlements: parseEntitlementSet(record.entitlements),
  };
};

/** A record as loaded, with the matrix version it was read under (rule 18). */
export type LoadedEntitlements = MemberEntitlements & { matrixVersion?: number };

/** The stored record of one member; `null` when there is no such member. */
export interface EntitlementSource {
  load(memberId: string): Promise<LoadedEntitlements | null>;
  /**
   * The current `entitlement_matrix_version` (MOD-10 rule 18, migration 0115). When given, a
   * cached record kept under another version is reloaded, so a matrix change is visible on the
   * very next request.
   */
  matrixVersion?(): Promise<number>;
}

/** The cache; every call may reject (the resolver then reads the source). */
export interface EntitlementCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, seconds: number): Promise<void>;
}

export interface EntitlementResolver {
  resolve(memberId: string): Promise<MemberEntitlements | null>;
}

/**
 * Cache first, then the source. A cache that fails or holds a record that no longer parses is
 * reported through `onCacheError` and the source answers, so a Redis outage never blocks a read.
 */
export const createEntitlementResolver = (deps: {
  source: EntitlementSource;
  cache?: EntitlementCache;
  onCacheError?: (operation: 'get' | 'set', error: unknown) => void;
}): EntitlementResolver => ({
  async resolve(memberId) {
    const key = entitlementCacheKey(memberId);
    if (deps.cache) {
      try {
        const cached = await deps.cache.get(key);
        if (cached !== null) {
          const raw = JSON.parse(cached) as { matrixVersion?: unknown };
          const current = deps.source.matrixVersion ? await deps.source.matrixVersion() : undefined;
          if (current === undefined || raw.matrixVersion === current) {
            return parseMemberEntitlements(raw);
          }
        }
      } catch (error) {
        deps.onCacheError?.('get', error);
      }
    }
    const loaded = await deps.source.load(memberId);
    if (!loaded) return null;
    const { matrixVersion, ...record } = loaded;
    if (deps.cache) {
      try {
        await deps.cache.set(
          key,
          JSON.stringify(matrixVersion === undefined ? record : { ...record, matrixVersion }),
          ENTITLEMENT_CACHE_SECONDS,
        );
      } catch (error) {
        deps.onCacheError?.('set', error);
      }
    }
    return record;
  },
});
