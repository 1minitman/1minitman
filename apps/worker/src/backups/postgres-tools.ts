import type { Database } from '@1minitman/db';

/**
 * Running the PostgreSQL client programs (`pg_dump`, `pg_restore`) as child processes. The
 * connection goes in the child's environment (`PGHOST`, `PGPASSWORD`, ...), never on its command
 * line, where any local user could read it in the process list, and never in a log line. The child
 * gets nothing else of the worker's environment but `PATH`.
 */

export class PostgresToolError extends Error {
  override readonly name = 'PostgresToolError';
}

/** URL query parameters libpq understands, mapped to their environment variables. */
const PARAMS: Record<string, string> = {
  sslmode: 'PGSSLMODE',
  channel_binding: 'PGCHANNELBINDING',
  options: 'PGOPTIONS',
  application_name: 'PGAPPNAME',
  connect_timeout: 'PGCONNECT_TIMEOUT',
};

/** `postgres://user:pass@host:port/db?sslmode=require` as libpq environment variables. */
export const connectionEnv = (url: string): Record<string, string> => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PostgresToolError('database URL is not a valid URL');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new PostgresToolError('database URL must start with postgres://');
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!parsed.hostname || !parsed.username || !database) {
    throw new PostgresToolError('database URL needs a host, a user and a database name');
  }
  const env: Record<string, string> = {
    PGHOST: decodeURIComponent(parsed.hostname),
    PGPORT: parsed.port || '5432',
    PGUSER: decodeURIComponent(parsed.username),
    PGDATABASE: database,
  };
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
  for (const [name, value] of parsed.searchParams) {
    const variable = PARAMS[name];
    // The name only: a value could be anything.
    if (!variable) throw new PostgresToolError(`unsupported database URL parameter: ${name}`);
    env[variable] = value;
  }
  return env;
};

/** The child's whole environment: the connection plus `PATH` to find the program. */
export const childEnv = (connection: Record<string, string>) => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  ...connection,
});

const notFound = (binary: string) =>
  new PostgresToolError(
    `${binary} was not found: install the PostgreSQL client of the server's major version ` +
      '(the worker image needs postgresql-client), or set PG_DUMP_PATH / PG_RESTORE_PATH',
  );

/** Starts a client program; throws a clear error when it is not installed. */
export const spawnTool = (
  binary: string,
  args: string[],
  env: Record<string, string>,
  options: { stdin?: 'pipe' | 'ignore'; signal?: AbortSignal } = {},
) => {
  try {
    return Bun.spawn([binary, ...args], {
      env,
      stdin: options.stdin ?? 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      signal: options.signal,
    });
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') throw notFound(binary);
    throw error;
  }
};

/**
 * Waits for the program and throws on a non-zero exit with the first line of its error output,
 * with the password removed in case a driver ever quotes it.
 */
export const finished = async (
  binary: string,
  child: ReturnType<typeof spawnTool>,
  env: Record<string, string>,
) => {
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code === 0) return;
  let line = stderr.trim().split('\n')[0]?.slice(0, 300) ?? '';
  if (env.PGPASSWORD) line = line.replaceAll(env.PGPASSWORD, '[redacted]');
  throw new PostgresToolError(`${binary} exited with ${code}${line ? `: ${line}` : ''}`);
};

/** The major version of a client program (`pg_dump (PostgreSQL) 16.4` → 16). */
export const toolMajor = async (binary: string, env: Record<string, string>) => {
  const child = spawnTool(binary, ['--version'], env);
  const out = await new Response(child.stdout).text();
  await finished(binary, child, env);
  const match = /\(PostgreSQL\)\s+(\d+)/.exec(out);
  if (!match) throw new PostgresToolError(`${binary} --version did not name a PostgreSQL version`);
  return Number(match[1]);
};

/** The server's major version (`server_version_num` 160004 → 16). */
export const serverMajor = async (database: Database) => {
  const [row] = await database.sql<{ major: number }[]>`
    SELECT current_setting('server_version_num')::int / 10000 AS major`;
  if (!row) throw new PostgresToolError('server version unknown');
  return row.major;
};

/**
 * The client must have the server's major version: an older `pg_dump` refuses a newer server, and
 * an archive from a newer one may not restore with the server's own `pg_restore`.
 */
export const assertSameMajor = (binary: string, tool: number, server: number) => {
  if (tool !== server) {
    throw new PostgresToolError(
      `${binary} is PostgreSQL ${tool} but the server is ${server}: install the version ${server} client`,
    );
  }
};
