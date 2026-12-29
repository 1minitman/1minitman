// The production smoke check's target guard (P-1257, TRX-1031): MOD-00-OPS-02's smoke check,
// read-only, for production (MOD-00-OPS-03 deploys it). The check runs only when it is told twice, in two places, that production is the
// target: `SMOKE_TARGET=production` in the shell and `--production` on the command line, with both
// addresses given. Any other shape is refused before a single request is sent, with the reason and
// exit code 2. A host that names a non-production environment, a local or reserved name, an IP
// literal or the staging address is refused too, so a copied staging command never runs here.

/** What the guard reads: the shell and the command line. Never a file. */
export interface TargetInput {
  env: Record<string, string | undefined>;
  argv: readonly string[];
}

export type Target =
  | { ok: true; apiUrl: string; originUrl: string; expectedVersion: string | undefined }
  | { ok: false; reason: string };

/** The confirming variable and its only accepted value. */
export const TARGET_VARIABLE = 'SMOKE_TARGET';
export const TARGET_VALUE = 'production';
/** The confirming command-line flag. */
export const TARGET_FLAG = '--production';

/** Host labels that name another environment. */
const NOT_PRODUCTION_LABELS = new Set([
  'staging',
  'stage',
  'stg',
  'dev',
  'development',
  'preview',
  'demo',
  'test',
  'qa',
  'sandbox',
  'local',
  'localhost',
]);
/** Top-level names that are never a public production host (RFC 2606, RFC 6761). */
const RESERVED_TLDS = new Set(['localhost', 'local', 'test', 'example', 'invalid', 'internal']);

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Why a URL is not a production host, or undefined when it may be one. */
const hostRefusal = (name: string, raw: string | undefined): string | undefined => {
  const value = raw?.trim();
  if (!value) return `set ${name}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${name} is not a URL`;
  }
  if (url.protocol !== 'https:') return `${name} must be an https:// address`;
  if (url.username || url.password) return `${name} must not carry a user name or password`;
  const host = url.hostname.toLowerCase();
  if (IPV4.test(host) || host.startsWith('[')) return `${name} must be a host name, not an IP`;
  const labels = host.split('.');
  if (labels.length < 2 || RESERVED_TLDS.has(labels.at(-1) ?? '')) {
    return `${name} is a local or reserved host (${host})`;
  }
  const named = labels
    .flatMap((label) => label.split('-'))
    .find((part) => NOT_PRODUCTION_LABELS.has(part));
  if (named) return `${name} names another environment ("${named}" in ${host})`;
  return undefined;
};

const sameHost = (a: string, b: string) => new URL(a).hostname === new URL(b).hostname;

/** Decides whether the production smoke may run, and against what. */
export const productionTarget = ({ env, argv }: TargetInput): Target => {
  const refuse = (reason: string): Target => ({ ok: false, reason });
  if (env[TARGET_VARIABLE] !== TARGET_VALUE) {
    return refuse(`set ${TARGET_VARIABLE}=${TARGET_VALUE} to run against production`);
  }
  if (!argv.includes(TARGET_FLAG)) return refuse(`pass ${TARGET_FLAG} to run against production`);
  const apiUrl = env.PRODUCTION_API_URL?.trim() ?? '';
  const originUrl = env.PRODUCTION_ORIGIN_URL?.trim() ?? '';
  const refused =
    hostRefusal('PRODUCTION_API_URL', apiUrl) ?? hostRefusal('PRODUCTION_ORIGIN_URL', originUrl);
  if (refused) return refuse(refused);
  if (sameHost(apiUrl, originUrl)) {
    return refuse('PRODUCTION_API_URL and PRODUCTION_ORIGIN_URL are the same host');
  }
  // A shell still holding the staging settings must not point the check at them.
  for (const name of ['STAGING_API_URL', 'STAGING_ORIGIN_URL'] as const) {
    const staging = env[name]?.trim();
    if (!staging) continue;
    let stagingHost: string;
    try {
      stagingHost = new URL(staging).hostname;
    } catch {
      continue;
    }
    for (const url of [apiUrl, originUrl]) {
      if (new URL(url).hostname === stagingHost) return refuse(`a target is ${name}'s host`);
    }
  }
  const expected = (env.SMOKE_EXPECTED_VERSION ?? env.GITHUB_SHA)?.trim() || undefined;
  return { ok: true, apiUrl, originUrl, expectedVersion: expected };
};
