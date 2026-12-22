// MOD-15-WRK-01a (P-0853, TRX-627): the port `site.publish` builds the website through. The real
// adapter (Cloudflare Pages: the deploy hook, the build status, the cache purge and the deployment
// rollback) is MOD-15-OPS-01's, which needs the owner's tokens; until then no deployer is
// configured and queued runs wait (coordinator, 22 Dec 2026: no failure, no `job.failed`).
// Deployment ids are the host's own identifiers (not secrets); nothing else crosses this port.

/** How a build ended. */
export type BuildOutcome = 'success' | 'failure' | 'timeout';

export interface SiteDeployer {
  /** The deployment serving the site now: what a failed publish rolls back to. Null: none yet. */
  liveDeployment(): Promise<string | null>;
  /** Starts a build of the whole site (the deploy hook); its deployment id. */
  triggerBuild(): Promise<string>;
  /** Waits for the build to finish, at most `timeoutMs`. */
  waitForBuild(
    deploymentId: string,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<BuildOutcome>;
  /** Purges the HTML and Open Graph image caches of these paths. */
  purge(paths: readonly string[]): Promise<void>;
  /** Requests each path from the live site; the paths that did not answer as expected. */
  smokeTest(paths: readonly string[]): Promise<readonly string[]>;
  /** Makes `deploymentId` the live deployment again. */
  rollback(deploymentId: string): Promise<void>;
}

/** Read when a run starts, so a worker without the settings still starts. Null: not configured. */
export type SiteDeployerSource = () => SiteDeployer | null;

/** Until MOD-15-OPS-01 supplies the Cloudflare Pages adapter: nothing is configured. */
export const siteDeployerNotConfigured: SiteDeployerSource = () => null;
