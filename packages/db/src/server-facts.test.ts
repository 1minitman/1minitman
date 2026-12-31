import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import {
  GROUP_ROLES,
  POSTGRES_MAJOR,
  readServerFacts,
  serverFactProblems,
  versionAtLeast,
  type ServerFacts,
} from './server-facts';
import { databaseReady } from './test-env';

// P-0990 (TRX-765; MOD-19-QA-01 part c, GAP-MOD19-08): the suites run on the server the schema
// needs: PostgreSQL 16, PostGIS ≥ 3.4, citext, pgcrypto and pg_trgm ≥ 1.6 (0360, P-1350), and roles.sql's group roles, none able
// to log in or a superuser, row security bypassed exactly where roles.sql says.

const good: ServerFacts = {
  versionNum: 160004,
  version: '16.4',
  extensions: { postgis: '3.4.2', citext: '1.6', pgcrypto: '1.3', pg_trgm: '1.6', plpgsql: '1.0' },
  roles: Object.fromEntries(
    Object.entries(GROUP_ROLES).map(([name, role]) => [
      name,
      { canLogin: false, bypassRls: role.bypassRls, superuser: false },
    ]),
  ),
};

describe('server facts: the rules', () => {
  test('a server as the schema needs has no problem', () => {
    expect(serverFactProblems(good)).toEqual([]);
  });

  test('another PostgreSQL major is a deliberate change, said so', () => {
    for (const num of [150008, 170001]) {
      const [problem] = serverFactProblems({ ...good, versionNum: num });
      expect(problem).toContain('a major upgrade is a deliberate change');
    }
  });

  test('a missing or old extension, and each role rule, is named', () => {
    const { postgis: _postgis, ...noPostgis } = good.extensions;
    expect(serverFactProblems({ ...good, extensions: noPostgis })).toEqual([
      'extension postgis is not installed',
    ]);
    expect(
      serverFactProblems({ ...good, extensions: { ...good.extensions, postgis: '3.3.9' } }),
    ).toEqual(['extension postgis is 3.3.9, below 3.4']);
    const { pg_trgm: _trgm, ...noTrgm } = good.extensions;
    expect(serverFactProblems({ ...good, extensions: noTrgm })).toEqual([
      'extension pg_trgm is not installed',
    ]);
    const { app_queue: _queue, ...noQueue } = good.roles;
    expect(serverFactProblems({ ...good, roles: noQueue })).toEqual([
      'role app_queue does not exist (run the roles step)',
    ]);
    const roles = (name: string, change: object) => ({
      ...good,
      roles: { ...good.roles, [name]: { ...good.roles[name]!, ...change } },
    });
    expect(serverFactProblems(roles('app_api', { bypassRls: true }))).toEqual([
      'role app_api bypasses row security; roles.sql says it does not',
    ]);
    expect(serverFactProblems(roles('app_worker', { bypassRls: false }))).toEqual([
      'role app_worker does not bypass row security; roles.sql says it does',
    ]);
    expect(serverFactProblems(roles('app_api', { canLogin: true }))).toEqual([
      'role app_api can log in; group roles are NOLOGIN',
    ]);
    expect(serverFactProblems(roles('app_readonly', { superuser: true }))).toEqual([
      'role app_readonly is a superuser',
    ]);
  });

  test('versions compare part by part', () => {
    expect(versionAtLeast('3.4.2', '3.4')).toBe(true);
    expect(versionAtLeast('3.10', '3.4')).toBe(true);
    expect(versionAtLeast('3.3.9', '3.4')).toBe(false);
    expect(versionAtLeast('1.6', '1.6')).toBe(true);
  });
});

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

describe.skipIf(!ready)('server facts: this server (P-0990)', () => {
  const sql = postgres(url ?? '', { max: 1, onnotice: () => {} });
  afterAll(() => sql.end());

  test(`is PostgreSQL ${POSTGRES_MAJOR} with the schema's extensions and roles`, async () => {
    expect(serverFactProblems(await readServerFacts(sql))).toEqual([]);
  });
});
