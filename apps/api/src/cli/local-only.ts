// The guards every local-only developer tool shares (MOD-01-API-dev-invite, P-0667): it runs
// only against a database on this machine, only where the database itself reports a local
// environment, and only for reserved test addresses. `dev-admin-invite` and `dev-member-seed`
// use them; their refusal messages are the ones `dev-admin-invite` has always printed.

/** Hosts a local tool writes to; anything else could be a shared database. */
export const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);

/**
 * What a local database login reports from `app_env()`: `development` is the function's default
 * when no `app.env` is set, and `local` when a developer sets it. A hosted login carries its own
 * `app.env` (TRX-056). Anything else is refused, not only `staging` and `production`. A hosted
 * login reached through a tunnel with no `app.env` set would report `development`; the host check
 * (localhost or 127.0.0.1 only) is the guard that catches that case.
 */
export const LOCAL_REPORTED_ENVS: ReadonlySet<string> = new Set(['development', 'local']);

/** The refusal message for what the database reported, or null when it is a local database. */
export const reportedEnvRefusal = (reported: string): string | null =>
  LOCAL_REPORTED_ENVS.has(reported)
    ? null
    : `refused: the database reports app_env() = ${reported || 'nothing'}; only development or local`;

/** The refusal message for `APP_ENV`, or null when it is `local`. Checked before any connection. */
export const appEnvRefusal = (appEnv: string | undefined): string | null => {
  const value = appEnv?.trim();
  return value === 'local'
    ? null
    : `refused: APP_ENV is ${value || 'unset'}; this tool runs only with APP_ENV=local`;
};

/** The domain of an address, lower-cased, or null when it is not an address. */
const domainOf = (email: string) =>
  /^[^@\s]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(email)?.[1]?.toLowerCase() ?? null;

/** Reserved names only (RFC 2606): `*.test`, `example.com`, `example.org` and their subdomains. */
export const isTestAddress = (email: string) => {
  const domain = domainOf(email);
  if (!domain) return false;
  return (
    domain.endsWith('.test') ||
    ['example.com', 'example.org'].some((d) => domain === d || domain.endsWith(`.${d}`))
  );
};

/** Exactly `@example.test`: the one domain a seeded member may have (P-0667). */
export const isExampleTestAddress = (email: string) => domainOf(email) === 'example.test';

/**
 * Why the tool will not touch this database, or null when the URL names this machine. `name` is
 * the setting the URL came from, for the message.
 */
export const nonLocalDatabase = (url: string, name = 'ADMIN_DATABASE_URL') => {
  const host = new URL(url).hostname;
  return LOCAL_HOSTS.has(host) ? null : `${name} points at ${host}; only localhost or 127.0.0.1`;
};
