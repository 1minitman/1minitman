// When `pnpm db:roles` may create the throwaway login users of roles/local-logins.sql (password
// `minitman`, three of them with BYPASSRLS). Only on a database on this machine, and only when
// APP_ENV is `local` (the .env.example value; unset counts as local). A hosted database never gets
// them: a deploy sets APP_ENV to its environment, and a shell that still carries APP_ENV=local from
// .env.development but points DATABASE_MIGRATION_URL at a hosted database is refused, not obeyed.

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export class LocalLoginsRefusedError extends Error {
  override name = 'LocalLoginsRefusedError';
}

/** True to create the local logins, false to skip them; throws when the inputs disagree. */
export const shouldCreateLocalLogins = (appEnv: string | undefined, url: string): boolean => {
  const env = appEnv?.trim() || 'local';
  if (env !== 'local') return false;

  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    throw new LocalLoginsRefusedError('DATABASE_MIGRATION_URL is not a valid URL.');
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    // The host only, never the URL: it carries the password.
    throw new LocalLoginsRefusedError(
      `APP_ENV is local but the database host ${host} is not this machine. ` +
        'Set APP_ENV to the environment (staging or production) to apply roles there; ' +
        'the local login users are never created on a hosted database.',
    );
  }
  return true;
};
