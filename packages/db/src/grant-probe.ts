// The guard of `src/cli/grant-probe.ts` (P-0986, TRX-761): the probe takes a privilege away from
// the member API's group role and puts it back, so it may only touch a throwaway test database on
// this machine (a name that starts `t_`, a loopback host) while APP_ENV is local or unset. Anything
// else is refused before a connection is made. Pure, so it is tested without a database.

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const THROWAWAY = /^t_[a-z0-9_]+$/;
/** The objects a probe may name: a sequence or a table in `public`, by plain name. */
const OBJECT_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
export const PROBE_PRIVILEGES = ['USAGE', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;
export type ProbePrivilege = (typeof PROBE_PRIVILEGES)[number];

export class ProbeRefusedError extends Error {
  override name = 'ProbeRefusedError';
}

/** The throwaway database's name, or a refusal saying why (never the URL: it holds a password). */
export const probeDatabase = (appEnv: string | undefined, url: string | undefined): string => {
  const env = appEnv?.trim() || 'local';
  if (env !== 'local')
    throw new ProbeRefusedError(`APP_ENV is ${env}: the probe runs locally only.`);
  if (!url) throw new ProbeRefusedError('DATABASE_MIGRATION_URL is not set.');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ProbeRefusedError('DATABASE_MIGRATION_URL is not a valid URL.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ProbeRefusedError(`The database host ${host} is not this machine.`);
  }
  const name = decodeURIComponent(parsed.pathname.slice(1));
  if (!THROWAWAY.test(name)) {
    throw new ProbeRefusedError(`The database ${name} is not a throwaway one (t_…).`);
  }
  return name;
};

/** What to take away: a privilege on a sequence or a table, checked before it reaches SQL. */
export const probeTarget = (input: { kind: string; name: string; privilege: string }) => {
  if (input.kind !== 'sequence' && input.kind !== 'table') {
    throw new ProbeRefusedError('--sequence or --table names the object.');
  }
  if (!OBJECT_NAME.test(input.name))
    throw new ProbeRefusedError(`Not an object name: ${input.name}`);
  if (!(PROBE_PRIVILEGES as readonly string[]).includes(input.privilege)) {
    throw new ProbeRefusedError(`Not a privilege the probe takes: ${input.privilege}`);
  }
  if (input.kind === 'sequence' && !['USAGE', 'SELECT'].includes(input.privilege)) {
    throw new ProbeRefusedError('A sequence privilege is USAGE or SELECT.');
  }
  return {
    kind: input.kind as 'sequence' | 'table',
    name: input.name,
    privilege: input.privilege as ProbePrivilege,
  };
};
