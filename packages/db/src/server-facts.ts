import type postgres from 'postgres';

// The database server's facts (P-0990, TRX-765; MOD-19-QA-01 part c, GAP-MOD19-08): its version,
// the extensions the schema needs, and the group roles `roles/roles.sql` makes, with the attributes
// that decide what each may do. `server-facts.test.ts` holds a server to them, so a suite run
// shows what it ran on; `pnpm check:rc` writes them into a release candidate's record. On a hosted
// PostgreSQL 16 branch the same reading proves parity with production.

/** The PostgreSQL major the schema is built and tested on (Neon, local and CI: 16). */
export const POSTGRES_MAJOR = 16;
/**
 * The extensions the migrations create (0001: PostGIS, citext, pgcrypto; 0361: pg_trgm, P-1350,
 * TRX-1125), with the lowest version each must be.
 */
export const REQUIRED_EXTENSIONS: Readonly<Record<string, string>> = {
  postgis: '3.4',
  citext: '1.0',
  pgcrypto: '1.0',
  pg_trgm: '1.6',
};
/** The group roles of roles.sql and whether each bypasses row security (its table). */
export const GROUP_ROLES: Readonly<Record<string, { bypassRls: boolean }>> = {
  app_migrator: { bypassRls: false },
  app_api: { bypassRls: false },
  app_admin_api: { bypassRls: true },
  app_worker: { bypassRls: true },
  app_queue: { bypassRls: false },
  app_readonly: { bypassRls: false },
  app_backup: { bypassRls: true },
};

export interface ServerFacts {
  versionNum: number;
  version: string;
  extensions: Record<string, string>;
  roles: Record<string, { canLogin: boolean; bypassRls: boolean; superuser: boolean }>;
}

export const readServerFacts = async (sql: postgres.Sql): Promise<ServerFacts> => {
  const [server] = await sql<{ num: string; version: string }[]>`
    SELECT current_setting('server_version_num') AS num, current_setting('server_version') AS version`;
  const extensions = await sql<{ name: string; version: string }[]>`
    SELECT extname AS name, extversion AS version FROM pg_extension ORDER BY 1`;
  const roles = await sql<
    { name: string; can_login: boolean; bypass_rls: boolean; superuser: boolean }[]
  >`
    SELECT rolname AS name, rolcanlogin AS can_login, rolbypassrls AS bypass_rls,
           rolsuper AS superuser
      FROM pg_roles WHERE rolname = ANY(${Object.keys(GROUP_ROLES)}) ORDER BY 1`;
  return {
    versionNum: Number(server!.num),
    version: server!.version,
    extensions: Object.fromEntries(extensions.map((row) => [row.name, row.version])),
    roles: Object.fromEntries(
      roles.map((row) => [
        row.name,
        { canLogin: row.can_login, bypassRls: row.bypass_rls, superuser: row.superuser },
      ]),
    ),
  };
};

/** `3.4.2` ≥ `3.4`, compared part by part as numbers. */
export const versionAtLeast = (have: string, need: string): boolean => {
  const parts = (text: string) =>
    text.split(/[.\s-]/).map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(have), parts(need)];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
};

/**
 * What is wrong with these facts, one line each; empty when the server is as the schema needs.
 * A different PostgreSQL major is a deliberate upgrade: change POSTGRES_MAJOR with it.
 */
export const serverFactProblems = (facts: ServerFacts): string[] => {
  const problems: string[] = [];
  const major = Math.floor(facts.versionNum / 10_000);
  if (major !== POSTGRES_MAJOR) {
    problems.push(
      `PostgreSQL ${major} (${facts.version}), not ${POSTGRES_MAJOR}: a major upgrade is a deliberate change; raise POSTGRES_MAJOR with it`,
    );
  }
  for (const [name, need] of Object.entries(REQUIRED_EXTENSIONS)) {
    const have = facts.extensions[name];
    if (!have) problems.push(`extension ${name} is not installed`);
    else if (!versionAtLeast(have, need))
      problems.push(`extension ${name} is ${have}, below ${need}`);
  }
  for (const [name, want] of Object.entries(GROUP_ROLES)) {
    const role = facts.roles[name];
    if (!role) {
      problems.push(`role ${name} does not exist (run the roles step)`);
      continue;
    }
    if (role.canLogin) problems.push(`role ${name} can log in; group roles are NOLOGIN`);
    if (role.superuser) problems.push(`role ${name} is a superuser`);
    if (role.bypassRls !== want.bypassRls) {
      problems.push(
        `role ${name} ${role.bypassRls ? 'bypasses' : 'does not bypass'} row security; roles.sql says it ${want.bypassRls ? 'does' : 'does not'}`,
      );
    }
  }
  return problems;
};
