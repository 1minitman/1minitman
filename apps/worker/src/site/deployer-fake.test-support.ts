import {
  SiteDeployPlaceholderError,
  SiteDeployUnavailableError,
  type BuildState,
  type BuildStatus,
  type SiteDeployer,
  type SITE_DEPLOYER_METHODS,
} from './deployer';

// A recording site deployer for the worker's tests (MOD-15-WRK-01a, P-0853; MOD-15-OPS-01,
// P-1128). Builds are `dep-<n>`; a build that succeeds goes live. `calls` lists what was asked of
// the host, in order (the live-deployment reads are counted apart, in `liveReads`).

type Method = (typeof SITE_DEPLOYER_METHODS)[number];

export interface FakeSiteDeployerOptions {
  /** The deployment live before any build; null: none yet. Default `dep-live`. */
  live?: string | null;
  /** How every build ends (after `statuses`); `building`: it never ends. Default `success`. */
  buildOutcome?: BuildState;
  /** Answers to the first status reads, in order: a status, or an error thrown. */
  statuses?: (BuildStatus | Error)[];
  smokeFails?: string[];
  /** The rollback answers but the live deployment does not move. */
  rollbackSticks?: boolean;
  /** Every call throws: the host cannot be reached. */
  unreachable?: boolean;
  /** Every call throws SiteDeployPlaceholderError, as the placeholder outside local, dev, test. */
  placeholder?: boolean;
}

export const fakeSiteDeployer = (options: FakeSiteDeployerOptions = {}) => {
  const calls: string[] = [];
  let builds = 0;
  let liveReads = 0;
  let live: string | null = options.live === undefined ? 'dep-live' : options.live;
  const statuses = [...(options.statuses ?? [])];
  const deploymentOf = new Map<string, string>();
  const failing = new Map<Method, Error>();

  /** Throws the error queued for `method`, or the fake's standing failure. */
  const gate = (method: Method) => {
    if (options.placeholder) throw new SiteDeployPlaceholderError();
    if (options.unreachable) throw new SiteDeployUnavailableError('unreachable');
    const error = failing.get(method);
    if (error) {
      failing.delete(method);
      throw error;
    }
  };

  const deployer: SiteDeployer = {
    async liveDeployment() {
      liveReads += 1;
      gate('liveDeployment');
      return live;
    },
    async triggerBuild({ runRef }) {
      calls.push('trigger');
      builds += 1;
      gate('triggerBuild');
      deploymentOf.set(runRef, `dep-${builds}`);
      return { buildRef: runRef };
    },
    async buildStatus(buildRef) {
      calls.push('status');
      gate('buildStatus');
      const next = statuses.shift();
      if (next instanceof Error) throw next;
      if (next) return next;
      const deploymentId = deploymentOf.get(buildRef) ?? null;
      const state = options.buildOutcome ?? 'success';
      if (state === 'success' && deploymentId) live = deploymentId;
      return { state, deploymentId: state === 'queued' ? null : deploymentId };
    },
    async cancelBuild(buildRef) {
      calls.push(`cancel ${buildRef}`);
      gate('cancelBuild');
    },
    async rollback(deploymentId) {
      calls.push(`rollback ${deploymentId}`);
      gate('rollback');
      if (!options.rollbackSticks) live = deploymentId;
    },
    async purge(target) {
      gate('purge');
      if ('prefixes' in target) calls.push(`purge-prefix ${target.prefixes.join(' ')}`);
      else calls.push(`purge ${target.paths.join(' ')}`);
    },
    async smokeTest(paths) {
      calls.push(`smoke ${paths.join(' ')}`);
      gate('smokeTest');
      return options.smokeFails ?? [];
    },
  };

  return {
    deployer,
    calls,
    builds: () => builds,
    liveReads: () => liveReads,
    liveId: () => live,
    /** The next call to `method` throws `error` (once). */
    failNext: (method: Method, error: Error) => {
      failing.set(method, error);
    },
  };
};
