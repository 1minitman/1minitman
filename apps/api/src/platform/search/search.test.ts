import { describe, expect, test } from 'bun:test';
import type { AdminAuthPorts, AdminCheck } from '../auth/admin';
import type { AdminPrincipal } from '../auth/principals';
import { ProblemError } from '../errors';
import { createLogger } from '../logger';
import {
  createAdminSearch,
  createAdminSearchRegistry,
  emptyAdminSearch,
  parseSearchTypes,
  type AdminSearchProvider,
} from './search';

// MOD-00-API-followup-search-framework: the registry and the permission-filtered search
// (MOD-00 plan §4.1 stage B; [ADM A04]; GAP-MOD00-82, GAP-MOD00-83).

const admin: AdminPrincipal = { adminId: 'a-1', sessionId: 's-1' };
const allow = { allow: true } as const;

/** Ports that grant `held` in global scope; a key in `scopedOnly` is held in a scope only. */
const ports = (
  held: readonly string[],
  scopedOnly: readonly string[] = [],
): Pick<AdminAuthPorts, 'permission' | 'scope'> => {
  const permission: AdminCheck = ({ permission: key }) =>
    Promise.resolve(
      held.includes(key) || scopedOnly.includes(key)
        ? allow
        : { allow: false, code: 'permission', details: { permission: key } },
    );
  const scope: AdminCheck = ({ permission: key, scoped }) =>
    Promise.resolve(
      scopedOnly.includes(key) && !scoped ? { allow: false, code: 'not_found' } : allow,
    );
  return { permission, scope };
};

const provider = (
  type: string,
  permission: string,
  count = 1,
  calls: string[] = [],
): AdminSearchProvider => ({
  type,
  permission,
  search: ({ q, limit }) => {
    calls.push(`${type}:${q}:${limit}`);
    return Promise.resolve(
      Array.from({ length: count }, (_, i) => ({
        id: `${type}-${i}`,
        title: `${type} ${i}`,
        link: `/${type}/${i}`,
      })),
    );
  },
});

const logger = createLogger('error');

const searchWith = (
  providers: AdminSearchProvider[],
  held: string[],
  scopedOnly: string[] = [],
) => {
  const registry = createAdminSearchRegistry();
  for (const p of providers) registry.register(p);
  return createAdminSearch({ registry, ports: ports(held, scopedOnly), logger });
};

describe('the admin search registry', () => {
  test('keeps providers in registration order', () => {
    const registry = createAdminSearchRegistry();
    registry.register(provider('admins', 'admins.read'));
    registry.register(provider('roles', 'roles.read'));
    expect(registry.providers().map((p) => p.type)).toEqual(['admins', 'roles']);
  });

  test('refuses a repeated type, a malformed type and a missing permission', () => {
    const registry = createAdminSearchRegistry();
    registry.register(provider('admins', 'admins.read'));
    expect(() => registry.register(provider('admins', 'roles.read'))).toThrow('registered twice');
    expect(() => registry.register(provider('Bad Type', 'roles.read'))).toThrow('not a valid');
    expect(() => registry.register(provider('roles', ''))).toThrow('needs a permission');
  });
});

describe('the admin search', () => {
  test('the query length is admin.search_query_min_chars to _max_chars, read per search (P-1008)', async () => {
    const calls: string[] = [];
    const registry = createAdminSearchRegistry();
    registry.register(provider('admins', 'admins.read', 1, calls));
    let bounds = { min: 4, max: 6 };
    const search = createAdminSearch({
      registry,
      ports: ports(['admins.read'], []),
      logger,
      queryLength: () => Promise.resolve(bounds),
    });
    const refused = async (q: string) => {
      try {
        await search.search(admin, q);
        return null;
      } catch (error) {
        return (error as ProblemError).details?.errors?.[0]?.code ?? null;
      }
    };
    expect([await refused('ada'), await refused('adaline')]).toEqual(['too_short', 'too_long']);
    expect((await search.search(admin, 'adal')).groups).toHaveLength(1);
    bounds = { min: 2, max: 100 };
    expect((await search.search(admin, 'ada')).groups).toHaveLength(1);
    expect(calls).toEqual(['admins:adal:5', 'admins:ada:5']);
  });

  test('answers only the types the admin may read, in registry order', async () => {
    const calls: string[] = [];
    const search = searchWith(
      [
        provider('admins', 'admins.read', 1, calls),
        provider('audit', 'audit.read', 1, calls),
        provider('roles', 'roles.read', 1, calls),
      ],
      ['roles.read', 'admins.read'],
    );
    const result = await search.search(admin, 'ada');
    expect(result.groups.map((g) => g.type)).toEqual(['admins', 'roles']);
    // A type the admin may not read is never searched.
    expect(calls.sort()).toEqual(['admins:ada:5', 'roles:ada:5']);
  });

  test('a permission held only in a scope gives none of that type (fail closed)', async () => {
    const search = searchWith([provider('admins', 'admins.read')], [], ['admins.read']);
    expect((await search.search(admin, 'ada')).groups).toEqual([]);
  });

  test('types narrows the search; an unknown type is 422 on types', async () => {
    const search = searchWith(
      [provider('admins', 'admins.read'), provider('roles', 'roles.read')],
      ['admins.read', 'roles.read'],
    );
    expect((await search.search(admin, 'ada', ['roles'])).groups.map((g) => g.type)).toEqual([
      'roles',
    ]);
    const refused = await search
      .search(admin, 'ada', ['roles', 'members'])
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ProblemError);
    expect((refused as ProblemError).code).toBe('validation');
    expect((refused as ProblemError).details).toMatchObject({
      errors: [{ path: 'types', code: 'invalid_format' }],
    });
  });

  test('a known type the admin may not read is left out, not refused', async () => {
    const search = searchWith([provider('audit', 'audit.read')], []);
    expect(await search.search(admin, 'ada', ['audit'])).toEqual({ groups: [] });
  });

  test('at most 5 items per type, and a type with none is left out', async () => {
    const search = searchWith(
      [provider('admins', 'admins.read', 8), provider('roles', 'roles.read', 0)],
      ['admins.read', 'roles.read'],
    );
    const { groups } = await search.search(admin, 'ada');
    expect(groups).toHaveLength(1);
    expect(groups[0]?.items).toHaveLength(5);
  });

  test('a failing provider is left out and the others still answer', async () => {
    const failing: AdminSearchProvider = {
      type: 'audit',
      permission: 'audit.read',
      search: () => Promise.reject(new Error('database down')),
    };
    const search = searchWith(
      [failing, provider('admins', 'admins.read')],
      ['audit.read', 'admins.read'],
    );
    expect((await search.search(admin, 'ada')).groups.map((g) => g.type)).toEqual(['admins']);
  });

  test('with no provider: no groups, and any named type is unknown', async () => {
    expect(await emptyAdminSearch.search(admin, 'ada')).toEqual({ groups: [] });
    const refused = await emptyAdminSearch
      .search(admin, 'ada', ['members'])
      .catch((e: unknown) => e);
    expect((refused as ProblemError).code).toBe('validation');
  });

  test('parses types as a comma list, blanks dropped and repeats kept once', () => {
    expect(parseSearchTypes(undefined)).toBeUndefined();
    expect(parseSearchTypes(' , ')).toBeUndefined();
    expect(parseSearchTypes('admins, roles,admins,')).toEqual(['admins', 'roles']);
  });
});
