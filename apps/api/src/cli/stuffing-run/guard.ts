// The credential-stuffing run's target guard (P-1268, TRX-1042). The run sends failed sign-ins, so
// it goes only where it is told twice it may: `--yes-owner`, and a target whose host is exactly
// the documented staging API host or one named with `--allow-host`. A host that looks like
// production (no label naming another environment) is refused even when it is allowed by name,
// and so are user names in the URL, a path, an IP other than loopback, and plain http anywhere
// but loopback (the local API the tests start). Every refusal comes before any request.

/** The staging API's public host (LOG-05 P-0034's smoke; `apps/mobile/eas.json`). */
export const STAGING_API_HOST = 'api-staging.1minitman.com';

/** Host labels that name an environment other than production (as the production smoke's guard). */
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
/** Top-level names that are never a public host (RFC 2606, RFC 6761). */
const RESERVED_TLDS = new Set(['localhost', 'local', 'test', 'example', 'invalid', 'internal']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

export interface RunOptions {
  target: string;
  pastLimiter: boolean;
  /** Sends per second within a batch. */
  rate: number;
  /** Sends asked for instead of the threshold's; still capped by the limiter unless past it. */
  count?: number;
  wait: boolean;
  json: boolean;
}

export type Parsed = { ok: true; options: RunOptions } | { ok: false; reason: string };

/** Whether a host could be a production host: no label names another environment. */
export const looksLikeProduction = (host: string): boolean => {
  if (LOOPBACK.has(host)) return false;
  const labels = host.split('.');
  if (RESERVED_TLDS.has(labels.at(-1) ?? '')) return false;
  return !host.split(/[.-]/).some((label) => NOT_PRODUCTION_LABELS.has(label));
};

/** Why a target may not be sent to, or undefined when it may. */
export const targetRefusal = (raw: string, allowed: readonly string[]): string | undefined => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return '--target is not a URL';
  }
  const host = url.hostname.toLowerCase();
  if (url.username || url.password) return '--target must not carry a user name or password';
  if (url.pathname !== '/' || url.search || url.hash) {
    return '--target is the API origin only, with no path (the run adds /v1/auth/password/login)';
  }
  const loopback = LOOPBACK.has(host);
  if (!loopback && (IPV4.test(host) || host.startsWith('['))) {
    return '--target must be a host name, not an IP (loopback aside)';
  }
  if (looksLikeProduction(host)) {
    return `${host} looks like a production host: refused whatever --allow-host says`;
  }
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    return '--target must be https:// (http only for a loopback API)';
  }
  const names = new Set([STAGING_API_HOST, ...allowed.map((name) => name.toLowerCase())]);
  if (!names.has(host)) {
    return `${host} is not the staging API (${STAGING_API_HOST}) nor named with --allow-host`;
  }
  return undefined;
};

const usage =
  'usage: stuffing:run --target <https://api origin> --yes-owner [--allow-host <host>]…\n' +
  '       [--past-limiter] [--rate <per second>] [--count <n>] [--no-wait] [--json]';

/** The command line, checked; a refusal names the reason and the usage. */
export const parseRunArgs = (argv: readonly string[]): Parsed => {
  const refuse = (reason: string): Parsed => ({ ok: false, reason: `${reason}\n${usage}` });
  let target = '';
  let owner = false;
  const allowed: string[] = [];
  const options: Omit<RunOptions, 'target'> = {
    pastLimiter: false,
    rate: 2,
    wait: true,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[(i += 1)] ?? '';
    if (arg === '--target') target = next();
    else if (arg === '--yes-owner') owner = true;
    else if (arg === '--allow-host') allowed.push(next());
    else if (arg === '--past-limiter') options.pastLimiter = true;
    else if (arg === '--no-wait') options.wait = false;
    else if (arg === '--json') options.json = true;
    else if (arg === '--rate' || arg === '--count') {
      const value = Number(next());
      const max = arg === '--rate' ? 20 : 5000;
      if (!Number.isInteger(value) || value < 1 || value > max) {
        return refuse(`${arg} must be a whole number from 1 to ${max}`);
      }
      if (arg === '--rate') options.rate = value;
      else options.count = value;
    } else return refuse(`unknown argument: ${arg}`);
  }
  if (!owner) return refuse('--yes-owner is required: only the owner runs this, against staging');
  if (!target) return refuse('--target is required');
  const refusal = targetRefusal(target, allowed);
  if (refusal) return refuse(refusal);
  return { ok: true, options: { ...options, target: new URL(target).origin } };
};
