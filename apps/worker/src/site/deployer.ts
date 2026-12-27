import type { Database } from '@1minitman/db';

// The port `site.publish` builds the website through (MOD-15-WRK-01a, P-0853; the real adapter is
// MOD-15-OPS-01's, P-1128, TRX-902). The Pages projects are Direct Upload projects with no deploy
// hook (GAP-MOD00-44 (a)), so a build is a GitHub `workflow_dispatch` of the site-only workflow
// (`.github/workflows/site-publish.yml`, P-1129), which builds `apps/site` and uploads it with
// `wrangler pages deploy --commit-message cms:<runRef>`; status, rollback and the cache purge go to
// Cloudflare. It has these seven methods and no general request method.
//
// Deployment and build ids are the host's own identifiers (not secrets); nothing else crosses this
// port. Errors carry fixed codes only, never vendor text.

/** Where a build is. `canceled`: stopped before it finished (by us or by hand). */
export type BuildState = 'queued' | 'building' | 'success' | 'failure' | 'canceled';

export interface BuildStatus {
  state: BuildState;
  /** The Pages deployment the build produced, once it exists. */
  deploymentId: string | null;
}

/** Exact paths of the site (`/journal/x`), or path prefixes (`/` is the whole site). */
export type PurgeTarget = { paths: readonly string[] } | { prefixes: readonly string[] };

export interface SiteDeployer {
  /** The deployment serving the site now: what a failed publish rolls back to. Null: none yet. */
  liveDeployment(signal?: AbortSignal): Promise<string | null>;
  /** Starts a build of the whole site; `buildRef` is how its status is asked for. */
  triggerBuild(request: { runRef: string }, signal?: AbortSignal): Promise<{ buildRef: string }>;
  /** Where the build is now (one read; the job polls). */
  buildStatus(buildRef: string, signal?: AbortSignal): Promise<BuildStatus>;
  /** Stops a build that has not finished (P-0853 finding 5). Finished or not found: no error. */
  cancelBuild(buildRef: string, signal?: AbortSignal): Promise<void>;
  /** Makes `deploymentId` the live deployment again. */
  rollback(deploymentId: string, signal?: AbortSignal): Promise<void>;
  /** Purges the CDN copies of these paths, or of everything under these prefixes. */
  purge(target: PurgeTarget, signal?: AbortSignal): Promise<void>;
  /** Requests each path from the live site; the paths that did not answer as expected. */
  smokeTest(paths: readonly string[], signal?: AbortSignal): Promise<readonly string[]>;
}

/** The port's methods, exactly: nothing else can be asked of the host through it. */
export const SITE_DEPLOYER_METHODS = [
  'liveDeployment',
  'triggerBuild',
  'buildStatus',
  'cancelBuild',
  'rollback',
  'purge',
  'smokeTest',
] as const satisfies readonly (keyof SiteDeployer)[];

/**
 * The deployer for one run, read when it starts (a worker without the settings still starts). The
 * database is there for `vendor_settings.cloudflare.zone_id`.
 */
export type SiteDeployerSource = (database: Database) => SiteDeployer | Promise<SiteDeployer>;

/** The host cannot be reached or did not answer usefully; tried again on the next run. */
export class SiteDeployUnavailableError extends Error {
  override readonly name = 'SiteDeployUnavailableError';
  constructor(
    readonly kind: 'unreachable' | 'timeout' | 'rate_limited' | 'server',
    readonly retryAfterSeconds?: number,
  ) {
    super(`site host unavailable: ${kind}`);
  }
}

/** The host refused the call; the code only, never its message. */
export class SiteDeployRefusedError extends Error {
  override readonly name = 'SiteDeployRefusedError';
  constructor(readonly code: 'unauthorized' | 'not_found' | 'conflict' | 'invalid') {
    super(`site host refused: ${code}`);
  }
}

/** The PLACEHOLDER deployer outside local, dev and test: nothing is configured (MOD-15-OPS-01). */
export class SiteDeployPlaceholderError extends Error {
  override readonly name = 'SiteDeployPlaceholderError';
  constructor() {
    super('The site deployer is not configured: the deployer is a placeholder (MOD-15-OPS-01)');
  }
}

/** The fixed codes a run records: never a vendor's text, a URL or a stack. */
export type DeployErrorCode =
  | 'not_configured'
  | 'unreachable'
  | 'timeout'
  | 'rate_limited'
  | 'server_error'
  | 'unauthorized'
  | 'not_found'
  | 'conflict'
  | 'invalid';

export const deployErrorCode = (error: unknown): DeployErrorCode => {
  if (error instanceof SiteDeployPlaceholderError) return 'not_configured';
  if (error instanceof SiteDeployUnavailableError) {
    return error.kind === 'server' ? 'server_error' : error.kind;
  }
  if (error instanceof SiteDeployRefusedError) return error.code;
  return 'server_error';
};
