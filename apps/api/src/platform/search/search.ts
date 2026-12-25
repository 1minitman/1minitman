import {
  ADMIN_SEARCH_PER_TYPE,
  ADMIN_SEARCH_QUERY_MAX,
  ADMIN_SEARCH_QUERY_MIN,
  ADMIN_SEARCH_TYPE_PATTERN,
  type AdminSearchItem,
  type AdminSearchResult,
} from '@1minitman/contracts';
import type { AdminAuthPorts } from '../auth/admin';
import type { AdminPrincipal } from '../auth/principals';
import { ProblemError } from '../errors';
import type { Logger } from '../logger';

/*
 * Admin global search (MOD-00 plan §4.1, stage B; [ADM A04]; MOD-00-API-followup-search-framework).
 * The framework is here; each result type is a provider its owning module registers. A provider
 * names the `admin_permissions.key` that reads its type. The search runs only the providers the
 * admin may read now, in parallel; any other type is left out of the answer, never refused, so
 * a type cannot be probed. Members are found by MOD-04's provider (with its
 * `member.search.identifier` audit), not here.
 */

export interface AdminSearchQuery {
  /** The trimmed query, within the contract's bounds (GAP-MOD00-82). */
  q: string;
  /** At most this many items; the framework cuts any more (GAP-MOD00-83). */
  limit: number;
  admin: AdminPrincipal;
}

export interface AdminSearchProvider {
  /** The result type key, unique in the registry (for example `admins`). */
  type: string;
  /** The permission that reads this type, checked in global scope for every search. */
  permission: string;
  search: (query: AdminSearchQuery) => Promise<AdminSearchItem[]>;
}

export interface AdminSearchRegistry {
  /** Adds a provider; a repeated or malformed type is a programming error. */
  register: (provider: AdminSearchProvider) => void;
  /** In registration order, which is the order of the groups in an answer. */
  providers: () => readonly AdminSearchProvider[];
}

export const createAdminSearchRegistry = (): AdminSearchRegistry => {
  const providers: AdminSearchProvider[] = [];
  return {
    register: (provider) => {
      if (!ADMIN_SEARCH_TYPE_PATTERN.test(provider.type)) {
        throw new Error(`admin search type "${provider.type}" is not a valid type key`);
      }
      if (!provider.permission) {
        throw new Error(`admin search type "${provider.type}" needs a permission key`);
      }
      if (providers.some((p) => p.type === provider.type)) {
        throw new Error(`admin search type "${provider.type}" is registered twice`);
      }
      providers.push(provider);
    },
    providers: () => providers,
  };
};

export interface AdminSearch {
  /**
   * Searches `types` (every registered type when absent) that `admin` may read. An unknown type
   * is 422 `validation` on `types`.
   */
  search: (
    admin: AdminPrincipal,
    q: string,
    types?: readonly string[],
  ) => Promise<AdminSearchResult>;
}

export interface AdminSearchDeps {
  registry: AdminSearchRegistry;
  /** The pipeline's checks, as the admin stream filter uses them (MOD-01-API-05c). */
  ports: Pick<AdminAuthPorts, 'permission' | 'scope'>;
  logger: Logger;
  /**
   * `admin.search_query_min_chars` and `_max_chars`, read per search (P-1008, GAP-MOD00-82); the
   * contract's 2..100 is the outer bound. Absent: the contract's bounds alone.
   */
  queryLength?: () => Promise<{ min: number; max: number }>;
}

/** P-1008 (TRX-784): the two keys' bounds; each can only narrow the contract's 2..100. */
export const SEARCH_QUERY_SETTINGS = {
  min: { fallback: ADMIN_SEARCH_QUERY_MIN, min: ADMIN_SEARCH_QUERY_MIN, max: 20 },
  max: { fallback: ADMIN_SEARCH_QUERY_MAX, min: 20, max: ADMIN_SEARCH_QUERY_MAX },
} as const;

/** Splits `types=a,b` into keys; blanks are dropped and repeats kept once. */
export const parseSearchTypes = (types: string | undefined): string[] | undefined => {
  if (types === undefined) return undefined;
  const keys = [
    ...new Set(
      types
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  return keys.length > 0 ? keys : undefined;
};

const unknownTypes = (unknown: readonly string[]) =>
  new ProblemError('validation', {
    errors: [
      { path: 'types', code: 'invalid_format', message: `Unknown type: ${unknown.join(', ')}` },
    ],
  });

/**
 * The search with no provider registered: every query answers no groups, and any named type is
 * unknown. The surface uses it when the composition root wires no search (tests, the document
 * emitter).
 */
export const emptyAdminSearch: AdminSearch = {
  search: (_admin, _q, types) =>
    types ? Promise.reject(unknownTypes(types)) : Promise.resolve({ groups: [] }),
};

export const createAdminSearch = ({
  registry,
  ports,
  logger,
  queryLength,
}: AdminSearchDeps): AdminSearch => {
  /**
   * Whether the admin may read a type now: the permission held, in global scope. Scope
   * dimensions on search types are not matched, so a scoped holder sees none of that type: fail
   * closed, as the pipeline does for a route that forgets scope.
   */
  const mayRead = async (admin: AdminPrincipal, permission: string) => {
    const input = {
      principal: admin,
      permission,
      scoped: false,
      request: { method: 'GET', path: '/search', headers: new Headers(), ip: '' },
    };
    for (const check of [ports.permission, ports.scope]) {
      if (!(await check(input)).allow) return false;
    }
    return true;
  };

  return {
    async search(admin, q, types) {
      if (queryLength) {
        const { min, max } = await queryLength();
        const length = [...q].length;
        if (length < min || length > max) {
          throw new ProblemError('validation', {
            errors: [
              {
                path: 'q',
                code: length < min ? 'too_short' : 'too_long',
                message: `Search with ${min} to ${max} characters`,
              },
            ],
          });
        }
      }
      const all = registry.providers();
      if (types) {
        const unknown = types.filter((type) => !all.some((p) => p.type === type));
        if (unknown.length > 0) throw unknownTypes(unknown);
      }
      const asked = types ? all.filter((p) => types.includes(p.type)) : all;
      const groups = await Promise.all(
        asked.map(async (provider) => {
          if (!(await mayRead(admin, provider.permission))) return null;
          try {
            const items = await provider.search({ q, limit: ADMIN_SEARCH_PER_TYPE, admin });
            return items.length > 0
              ? { type: provider.type, items: items.slice(0, ADMIN_SEARCH_PER_TYPE) }
              : null;
          } catch (error) {
            // One failing type does not fail the search; the others still answer.
            logger.error('admin search provider failed; its group is left out', {
              type: provider.type,
              error: error instanceof Error ? error.message : String(error),
            });
            return null;
          }
        }),
      );
      return { groups: groups.filter((group) => group !== null) };
    },
  };
};
