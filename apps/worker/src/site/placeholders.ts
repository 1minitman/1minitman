import type { Database } from '@1minitman/db';
import type { SiteDeployerState } from '@1minitman/contracts';
import { cloudflarePagesDeployer, type Fetch } from './cloudflare-pages';
import {
  SiteDeployPlaceholderError,
  SiteDeployRefusedError,
  type BuildStatus,
  type SiteDeployer,
  type SiteDeployerSource,
} from './deployer';

// The PLACEHOLDER site deployer (MOD-15-OPS-01, P-1128; TRX-902) until the owner's tokens exist.
// Coordinator ruling (27 Dec 2026): it refuses everywhere but `local`, `dev` and `test`, so a
// staging or production run never "succeeds" without a real build (every method throws
// SiteDeployPlaceholderError: `site.publish` keeps the runs queued as `not_configured`). In those
// three it keeps an in-memory host for the life of the process: each build succeeds at once as
// deployment `placeholder-<n>` and goes live. Gate evidence never counts a `placeholder-` id.

/** The APP_ENVs where the in-memory placeholder may answer (EnvironmentSchema has no `test`). */
export const PLACEHOLDER_ENVS: readonly string[] = ['local', 'dev', 'test'];
export const PLACEHOLDER_ID_PREFIX = 'placeholder-';

export const placeholderSiteDeployer = (appEnv: string): SiteDeployer => {
  let live: string | null = null;
  let deployments = 0;
  const builds = new Map<string, BuildStatus>();
  const refuse = () => {
    if (!PLACEHOLDER_ENVS.includes(appEnv)) throw new SiteDeployPlaceholderError();
  };
  return {
    async liveDeployment() {
      refuse();
      return live;
    },
    async triggerBuild({ runRef }) {
      refuse();
      deployments += 1;
      const deploymentId = `${PLACEHOLDER_ID_PREFIX}${deployments}`;
      builds.set(runRef, { state: 'success', deploymentId });
      live = deploymentId;
      return { buildRef: runRef };
    },
    async buildStatus(buildRef) {
      refuse();
      return builds.get(buildRef) ?? { state: 'queued', deploymentId: null };
    },
    async cancelBuild() {
      refuse();
    },
    async rollback(deploymentId) {
      refuse();
      if (!deploymentId.startsWith(PLACEHOLDER_ID_PREFIX)) {
        throw new SiteDeployRefusedError('not_found');
      }
      live = deploymentId;
    },
    async purge() {
      refuse();
    },
    async smokeTest() {
      refuse();
      return [];
    },
  };
};

/** The settings the real adapter needs, all of them (names only; values never logged). */
export const SITE_DEPLOYER_ENV = [
  'SITE_BUILD_GITHUB_TOKEN',
  'SITE_BUILD_GITHUB_REPOSITORY',
  'SITE_BUILD_WORKFLOW',
  'SITE_BUILD_REF',
  'CLOUDFLARE_SITE_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_PAGES_PROJECT_SITE',
  'PUBLIC_SITE_URL',
] as const;

/** `vendor_settings.cloudflare.zone_id` (settings, not a secret; as P-1120 names it). */
export const readCloudflareZoneId = async (database: Database): Promise<string | null> => {
  const [row] = await database.sql<{ zone_id: string | null }[]>`
    SELECT settings ->> 'zone_id' AS zone_id FROM vendor_settings WHERE vendor = 'cloudflare'`;
  const zone = row?.zone_id?.trim();
  return zone ? zone : null;
};

export interface SiteDeployerSourceOptions {
  env?: Record<string, string | undefined>;
  fetch?: Fetch;
  zoneId?: (database: Database) => Promise<string | null>;
}

type Env = Record<string, string | undefined>;

/** Every SITE_DEPLOYER_ENV value, trimmed, or null while any is missing. */
const deployerSettings = (env: Env): Record<(typeof SITE_DEPLOYER_ENV)[number], string> | null => {
  const value = (name: string) => env[name]?.trim() || undefined;
  const settings = Object.fromEntries(SITE_DEPLOYER_ENV.map((name) => [name, value(name)]));
  return SITE_DEPLOYER_ENV.every((name) => settings[name] !== undefined)
    ? (settings as Record<(typeof SITE_DEPLOYER_ENV)[number], string>)
    : null;
};

/**
 * P-1426 (TRX-1201): what `createSiteDeployerSource` would give a run now: `configured` when every
 * SITE_DEPLOYER_ENV name and the zone id are set, else `placeholder`. The worker's heartbeat
 * carries it, so A29's runs list says what the worker actually has; the same test the source
 * makes, so the two never disagree.
 */
export const siteDeployerState = async (
  database: Database,
  options: Pick<SiteDeployerSourceOptions, 'env' | 'zoneId'> = {},
): Promise<SiteDeployerState> => {
  if (!deployerSettings(options.env ?? process.env)) return 'placeholder';
  return (await (options.zoneId ?? readCloudflareZoneId)(database)) ? 'configured' : 'placeholder';
};

/**
 * The deployer for each run, read when it starts: the real Cloudflare Pages adapter when every
 * SITE_DEPLOYER_ENV name and the zone id are set, else the placeholder (one per APP_ENV).
 */
export const createSiteDeployerSource = (
  options: SiteDeployerSourceOptions = {},
): SiteDeployerSource => {
  const placeholders = new Map<string, SiteDeployer>();
  return async (database) => {
    const env = options.env ?? process.env;
    const appEnv = env.APP_ENV?.trim() || 'local';
    const value = (name: string) => env[name]?.trim() || undefined;
    const settings = deployerSettings(env);
    if (settings) {
      const zoneId = await (options.zoneId ?? readCloudflareZoneId)(database);
      if (zoneId) {
        const accessClientId = value('CF_ACCESS_CLIENT_ID');
        const accessClientSecret = value('CF_ACCESS_CLIENT_SECRET');
        return cloudflarePagesDeployer({
          fetch: options.fetch ?? fetch,
          appEnv,
          githubToken: settings.SITE_BUILD_GITHUB_TOKEN!,
          repository: settings.SITE_BUILD_GITHUB_REPOSITORY!,
          workflow: settings.SITE_BUILD_WORKFLOW!,
          ref: settings.SITE_BUILD_REF!,
          cloudflareToken: settings.CLOUDFLARE_SITE_TOKEN!,
          accountId: settings.CLOUDFLARE_ACCOUNT_ID!,
          project: settings.CLOUDFLARE_PAGES_PROJECT_SITE!,
          zoneId,
          siteUrl: settings.PUBLIC_SITE_URL!,
          ...(accessClientId && accessClientSecret
            ? { access: { clientId: accessClientId, clientSecret: accessClientSecret } }
            : {}),
        });
      }
    }
    let placeholder = placeholders.get(appEnv);
    if (!placeholder) {
      placeholder = placeholderSiteDeployer(appEnv);
      placeholders.set(appEnv, placeholder);
    }
    return placeholder;
  };
};

export const siteDeployerFromProcess: SiteDeployerSource = createSiteDeployerSource();
