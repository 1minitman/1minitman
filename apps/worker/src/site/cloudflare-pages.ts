import {
  SiteDeployRefusedError,
  SiteDeployUnavailableError,
  type BuildState,
  type PurgeTarget,
  type SiteDeployer,
} from './deployer';

// The real site deployer (MOD-15-OPS-01, P-1128; TRX-902). Fixed endpoints only, and no others:
//
// - GitHub: POST /repos/:repo/actions/workflows/:workflow/dispatches (start a build),
//   GET …/workflows/:workflow/runs?event=workflow_dispatch (its status), and
//   POST /repos/:repo/actions/runs/:id/cancel.
// - Cloudflare: GET /accounts/:account/pages/projects/:project (the live deployment),
//   GET …/projects/:project/deployments?env=production (the build's deployment),
//   POST …/deployments/:id/rollback, and POST /zones/:zone/purge_cache.
// - The smoke test: GET PUBLIC_SITE_URL + path (with the Access service token outside production).
//
// Correlation needs no run id from the dispatch: the workflow names its run `cms <runRef>` and
// uploads with `--commit-message cms:<runRef>`, so the run is found by `display_title` and the
// Pages deployment by its commit message. The HTTP status maps to the typed errors; a vendor's
// text is never read into an error, a log or the database.
//
// Purge (coordinator ruling 4, 27 Dec 2026): our zone is on Cloudflare's Free plan (infra/README.md;
// `vendor_settings.cloudflare.settings.plan`, migration 0001). Purge by prefix is available on every
// plan, Free included, at 100 operations a request and, on Free, 5 such requests a minute (bucket
// 25); single-file purge is 100 URLs a request (800 URLs a second on Free):
// https://developers.cloudflare.com/cache/how-to/purge-cache/ ("Availability and limits") and
// https://developers.cloudflare.com/cache/how-to/purge-cache/purge_by_prefix/ (no scheme, at most
// 31 path separators, no query string). So prefixes go as `prefixes`, exact paths as `files`
// (a prefix of `/journal/x` would also purge `/journal/x-y`), each in chunks of PURGE_CHUNK.

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Items per purge request: under the 100 a request Cloudflare takes on every plan. */
export const PURGE_CHUNK = 30;
/** Runs listed when looking for ours; a dispatch is found among the newest. */
export const RUNS_PAGE = 30;

const GITHUB = 'https://api.github.com';
const CLOUDFLARE = 'https://api.cloudflare.com/client/v4';

export interface CloudflarePagesConfig {
  fetch: Fetch;
  /** `staging` or `production`: the workflow's `environment` input. */
  appEnv: string;
  githubToken: string;
  /** `owner/name`. */
  repository: string;
  /** The workflow file name (`site-publish.yml`) or id. */
  workflow: string;
  /** The branch the workflow is dispatched on. */
  ref: string;
  cloudflareToken: string;
  accountId: string;
  project: string;
  zoneId: string;
  siteUrl: string;
  /** Cloudflare Access service token for the smoke test outside production. */
  access?: { clientId: string; clientSecret: string };
}

/** An HTTP status as a typed error; null for success. */
export const statusError = (
  response: Pick<Response, 'status' | 'headers'>,
): SiteDeployRefusedError | SiteDeployUnavailableError | null => {
  const { status } = response;
  if (status >= 200 && status < 300) return null;
  if (status === 401 || status === 403) return new SiteDeployRefusedError('unauthorized');
  if (status === 404) return new SiteDeployRefusedError('not_found');
  if (status === 409) return new SiteDeployRefusedError('conflict');
  if (status === 400 || status === 422) return new SiteDeployRefusedError('invalid');
  if (status === 429) {
    const after = Number(response.headers.get('retry-after'));
    return new SiteDeployUnavailableError(
      'rate_limited',
      Number.isFinite(after) && after > 0 ? after : undefined,
    );
  }
  return new SiteDeployUnavailableError('server');
};

/** A failed fetch (no answer) as a typed error: a timeout or abort, else unreachable. */
const transportError = (error: unknown) => {
  const name = (error as { name?: unknown } | null)?.name;
  return new SiteDeployUnavailableError(
    name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable',
  );
};

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** A host id we put in a URL: letters, digits, `-` and `_`, at most 100 (migration 0331). */
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const checkedId = (id: string) => {
  if (!ID.test(id)) throw new SiteDeployRefusedError('invalid');
  return id;
};

interface WorkflowRun {
  id: number;
  display_title?: string;
  status?: string;
  conclusion?: string | null;
}

interface PagesDeployment {
  id: string;
  deployment_trigger?: { metadata?: { commit_message?: string } };
  latest_stage?: { status?: string };
}

export const runName = (runRef: string) => `cms ${runRef}`;
export const commitMessage = (runRef: string) => `cms:${runRef}`;

/** Redirects the smoke test follows on the site itself (Pages adds or drops a trailing slash). */
export const SMOKE_MAX_REDIRECTS = 3;

/**
 * One smoke-test GET. Redirects are followed by hand and only on the site's own origin: fetch keeps
 * custom headers on a cross-origin redirect, so following one would hand the staging Access secret
 * to another host. A redirect off the site fails without being requested.
 */
async function smokeOne(
  fetch: CloudflarePagesConfig['fetch'],
  start: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const origin = new URL(start).origin;
  let url = start;
  for (let hop = 0; hop <= SMOKE_MAX_REDIRECTS; hop++) {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    });
    await response.body?.cancel().catch(() => {});
    if (response.status < 300 || response.status >= 400) return response.status === 200;
    const location = response.headers.get('location');
    if (!location) return false;
    const next = new URL(location, url);
    if (next.origin !== origin) return false;
    url = next.href;
  }
  return false;
}

export const cloudflarePagesDeployer = (config: CloudflarePagesConfig): SiteDeployer => {
  const [owner = '', name = ''] = config.repository.split('/');
  const repo = `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const workflow = encodeURIComponent(config.workflow);
  const account = encodeURIComponent(config.accountId);
  const project = encodeURIComponent(config.project);
  const zone = encodeURIComponent(config.zoneId);
  const site = new URL(config.siteUrl);
  const origin = site.origin;

  const call = async (
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
  ): Promise<Response> => {
    let response: Response;
    try {
      response = await config.fetch(url, { ...init, ...(signal ? { signal } : {}) });
    } catch (error) {
      throw transportError(error);
    }
    const failure = statusError(response);
    if (failure) {
      await response.body?.cancel().catch(() => {});
      throw failure;
    }
    return response;
  };

  const json = async <T>(response: Response): Promise<T> => {
    try {
      return (await response.json()) as T;
    } catch {
      throw new SiteDeployUnavailableError('server');
    }
  };

  const github = (path: string, signal: AbortSignal | undefined, init: RequestInit = {}) =>
    call(
      `${GITHUB}${path}`,
      {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${config.githubToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': '1minitman-worker',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
      },
      signal,
    );

  const cloudflare = (path: string, signal: AbortSignal | undefined, init: RequestInit = {}) =>
    call(
      `${CLOUDFLARE}${path}`,
      {
        ...init,
        headers: {
          Authorization: `Bearer ${config.cloudflareToken}`,
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
      },
      signal,
    );

  /** Our build's run among the newest dispatched runs, or null while it is not listed yet. */
  const findRun = async (buildRef: string, signal?: AbortSignal): Promise<WorkflowRun | null> => {
    const body = await json<{ workflow_runs?: WorkflowRun[] }>(
      await github(
        `/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=${RUNS_PAGE}`,
        signal,
      ),
    );
    return body.workflow_runs?.find((run) => run.display_title === runName(buildRef)) ?? null;
  };

  /** The production deployment the build uploaded, or null. */
  const findDeployment = async (buildRef: string, signal?: AbortSignal) => {
    const body = await json<{ result?: PagesDeployment[] }>(
      await cloudflare(
        `/accounts/${account}/pages/projects/${project}/deployments?env=production`,
        signal,
      ),
    );
    const found = body.result?.find(
      (d) => d.deployment_trigger?.metadata?.commit_message === commitMessage(buildRef),
    );
    return found && ID.test(found.id) ? found : null;
  };

  const purgeBody = (key: 'files' | 'prefixes', items: readonly string[], signal?: AbortSignal) =>
    cloudflare(`/zones/${zone}/purge_cache`, signal, {
      method: 'POST',
      body: JSON.stringify({ [key]: items }),
    });

  return {
    async liveDeployment(signal) {
      const body = await json<{ result?: { canonical_deployment?: { id?: string } | null } }>(
        await cloudflare(`/accounts/${account}/pages/projects/${project}`, signal),
      );
      const id = body.result?.canonical_deployment?.id;
      return id && ID.test(id) ? id : null;
    },

    async triggerBuild({ runRef }, signal) {
      checkedId(runRef);
      await github(`/repos/${repo}/actions/workflows/${workflow}/dispatches`, signal, {
        method: 'POST',
        body: JSON.stringify({
          ref: config.ref,
          inputs: { environment: config.appEnv, run_ref: runRef },
        }),
      });
      return { buildRef: runRef };
    },

    async buildStatus(buildRef, signal) {
      const run = await findRun(checkedId(buildRef), signal);
      if (!run) return { state: 'queued', deploymentId: null };
      if (run.status !== 'completed') {
        const state: BuildState = run.status === 'in_progress' ? 'building' : 'queued';
        return { state, deploymentId: null };
      }
      if (run.conclusion === 'cancelled') return { state: 'canceled', deploymentId: null };
      if (run.conclusion !== 'success') return { state: 'failure', deploymentId: null };
      const deployment = await findDeployment(buildRef, signal);
      // The workflow fails unless the upload is the production deployment, so a success without
      // it is a listing not yet caught up: still building, until the job's timeout.
      if (!deployment) return { state: 'building', deploymentId: null };
      const stage = deployment.latest_stage?.status;
      if (stage === 'failure' || stage === 'canceled') {
        return { state: 'failure', deploymentId: deployment.id };
      }
      return { state: stage === 'success' ? 'success' : 'building', deploymentId: deployment.id };
    },

    async cancelBuild(buildRef, signal) {
      const run = await findRun(checkedId(buildRef), signal);
      if (!run || run.status === 'completed' || !Number.isSafeInteger(run.id)) return;
      try {
        await github(`/repos/${repo}/actions/runs/${run.id}/cancel`, signal, { method: 'POST' });
      } catch (error) {
        // 409: it finished meanwhile; nothing to cancel.
        if (!(error instanceof SiteDeployRefusedError && error.code === 'conflict')) throw error;
      }
    },

    async rollback(deploymentId, signal) {
      await cloudflare(
        `/accounts/${account}/pages/projects/${project}/deployments/${checkedId(deploymentId)}/rollback`,
        signal,
        { method: 'POST' },
      );
    },

    async purge(target, signal) {
      const asPath = (path: string) => (path.startsWith('/') ? path : `/${path}`);
      if ('prefixes' in target) {
        // No scheme: `host/path` (purge_by_prefix).
        const prefixes = target.prefixes.map((p) => `${site.host}${asPath(p)}`);
        for (const chunk of chunks(prefixes, PURGE_CHUNK))
          await purgeBody('prefixes', chunk, signal);
        return;
      }
      const files = (target as Extract<PurgeTarget, { paths: unknown }>).paths.map(
        (p) => `${origin}${asPath(p)}`,
      );
      for (const chunk of chunks(files, PURGE_CHUNK)) await purgeBody('files', chunk, signal);
    },

    async smokeTest(paths, signal) {
      const headers: Record<string, string> = { 'User-Agent': '1minitman-worker smoke test' };
      if (config.appEnv !== 'production' && config.access) {
        headers['CF-Access-Client-Id'] = config.access.clientId;
        headers['CF-Access-Client-Secret'] = config.access.clientSecret;
      }
      const failing: string[] = [];
      for (const path of paths) {
        try {
          if (
            !(await smokeOne(
              config.fetch,
              `${origin}${path.startsWith('/') ? path : `/${path}`}`,
              headers,
              signal,
            ))
          )
            failing.push(path);
        } catch {
          failing.push(path);
        }
      }
      return failing;
    },
  };
};
