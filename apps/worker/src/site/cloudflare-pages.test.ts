import { describe, expect, test } from 'bun:test';
import {
  SMOKE_MAX_REDIRECTS,
  cloudflarePagesDeployer,
  commitMessage,
  PURGE_CHUNK,
  runName,
  statusError,
  type CloudflarePagesConfig,
} from './cloudflare-pages';
import { SiteDeployRefusedError, SiteDeployUnavailableError } from './deployer';

// The real site deployer (MOD-15-OPS-01, P-1128, TRX-902) against a stubbed fetch: no network.
// Fixed endpoints only, the run found by its name and the deployment by its commit message, HTTP
// statuses as typed errors without the vendor's text, the purge in chunks, and the smoke test with
// the Access service token outside production.

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that answers each request from `answer` and records it. */
const stub = (answer: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    sent.push({
      url,
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return answer(url, init);
  };
  return { fetch, sent };
};

const config = (
  fetch: CloudflarePagesConfig['fetch'],
  extra: Partial<CloudflarePagesConfig> = {},
) =>
  cloudflarePagesDeployer({
    fetch,
    appEnv: 'staging',
    githubToken: 'gh-token',
    repository: 'owner/repo',
    workflow: 'site-publish.yml',
    ref: 'develop',
    cloudflareToken: 'cf-token',
    accountId: 'acc',
    project: 'proj',
    zoneId: 'zone',
    siteUrl: 'https://site.example.com',
    access: { clientId: 'access-id', clientSecret: 'access-secret' },
    ...extra,
  });

const GH_RUNS =
  'https://api.github.com/repos/owner/repo/actions/workflows/site-publish.yml/runs?event=workflow_dispatch&per_page=30';
const CF_PROJECT = 'https://api.cloudflare.com/client/v4/accounts/acc/pages/projects/proj';
const REF = '0194f0a0-0000-7000-8000-000000000001';

const runs = (...list: object[]) => Response.json({ workflow_runs: list });
const deployments = (...list: object[]) => Response.json({ success: true, result: list });

describe('MOD-15-OPS-01: the Cloudflare Pages site deployer', () => {
  test('liveDeployment reads the canonical deployment; none is null; a strange id is null', async () => {
    const answers = [
      Response.json({ result: { canonical_deployment: { id: 'dep-1' } } }),
      Response.json({ result: { canonical_deployment: null } }),
      Response.json({ result: { canonical_deployment: { id: '../x' } } }),
    ];
    const { fetch, sent } = stub(() => answers.shift()!);
    const port = config(fetch);
    expect(await port.liveDeployment()).toBe('dep-1');
    expect(await port.liveDeployment()).toBeNull();
    expect(await port.liveDeployment()).toBeNull();
    expect(sent[0]).toMatchObject({
      url: CF_PROJECT,
      method: 'GET',
      headers: { Authorization: 'Bearer cf-token' },
    });
  });

  test('triggerBuild dispatches the workflow with the environment and the run ref', async () => {
    const { fetch, sent } = stub(() => new Response(null, { status: 204 }));
    expect(await config(fetch).triggerBuild({ runRef: REF })).toEqual({ buildRef: REF });
    expect(sent).toEqual([
      {
        url: 'https://api.github.com/repos/owner/repo/actions/workflows/site-publish.yml/dispatches',
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: 'Bearer gh-token',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': '1minitman-worker',
          'Content-Type': 'application/json',
        },
        body: { ref: 'develop', inputs: { environment: 'staging', run_ref: REF } },
      },
    ]);
    // A ref that could leave its URL segment is refused before any call.
    await expect(config(fetch).triggerBuild({ runRef: 'a/b' })).rejects.toEqual(
      new SiteDeployRefusedError('invalid'),
    );
    expect(sent).toHaveLength(1);
  });

  test('buildStatus finds the run by its name and the deployment by its commit message', async () => {
    expect(runName(REF)).toBe(`cms ${REF}`);
    expect(commitMessage(REF)).toBe(`cms:${REF}`);
    const mine = (status: string, conclusion: string | null = null) => ({
      id: 42,
      display_title: runName(REF),
      status,
      conclusion,
    });
    const other = {
      id: 7,
      display_title: 'cms another',
      status: 'completed',
      conclusion: 'success',
    };
    const deployment = (id: string, stage: string, message = commitMessage(REF)) => ({
      id,
      deployment_trigger: { metadata: { commit_message: message } },
      latest_stage: { status: stage },
    });
    const answers: Response[] = [
      runs(other),
      runs(mine('queued')),
      runs(mine('in_progress')),
      runs(mine('completed', 'cancelled')),
      runs(mine('completed', 'failure')),
      runs(mine('completed', 'success')),
      deployments(deployment('dep-x', 'success', 'cms:else')),
      runs(mine('completed', 'success')),
      deployments(deployment('dep-9', 'active')),
      runs(mine('completed', 'success')),
      deployments(deployment('dep-9', 'failure')),
      runs(mine('completed', 'success')),
      deployments(deployment('dep-9', 'success')),
    ];
    const { fetch, sent } = stub(() => answers.shift()!);
    const port = config(fetch);
    const states = [];
    for (let i = 0; i < 9; i += 1) states.push(await port.buildStatus(REF));
    expect(states).toEqual([
      { state: 'queued', deploymentId: null },
      { state: 'queued', deploymentId: null },
      { state: 'building', deploymentId: null },
      { state: 'canceled', deploymentId: null },
      { state: 'failure', deploymentId: null },
      { state: 'building', deploymentId: null },
      { state: 'building', deploymentId: 'dep-9' },
      { state: 'failure', deploymentId: 'dep-9' },
      { state: 'success', deploymentId: 'dep-9' },
    ]);
    expect(new Set(sent.map((s) => s.url))).toEqual(
      new Set([GH_RUNS, `${CF_PROJECT}/deployments?env=production`]),
    );
  });

  test('cancelBuild cancels a run still going; finished, missing or a 409 is no error', async () => {
    const answers: Response[] = [
      runs({ id: 42, display_title: runName(REF), status: 'in_progress' }),
      new Response(null, { status: 202 }),
      runs({ id: 42, display_title: runName(REF), status: 'completed' }),
      runs(),
      runs({ id: 42, display_title: runName(REF), status: 'queued' }),
      new Response(null, { status: 409 }),
      runs({ id: 42, display_title: runName(REF), status: 'queued' }),
      new Response(null, { status: 403 }),
    ];
    const { fetch, sent } = stub(() => answers.shift()!);
    const port = config(fetch);
    await port.cancelBuild(REF);
    await port.cancelBuild(REF);
    await port.cancelBuild(REF);
    await port.cancelBuild(REF);
    await expect(port.cancelBuild(REF)).rejects.toEqual(new SiteDeployRefusedError('unauthorized'));
    expect(sent.filter((s) => s.method === 'POST').map((s) => s.url)).toEqual([
      'https://api.github.com/repos/owner/repo/actions/runs/42/cancel',
      'https://api.github.com/repos/owner/repo/actions/runs/42/cancel',
      'https://api.github.com/repos/owner/repo/actions/runs/42/cancel',
    ]);
  });

  test('rollback posts to the deployment; an id that could leave its segment is refused', async () => {
    const { fetch, sent } = stub(() => Response.json({ success: true }));
    await config(fetch).rollback('dep-1');
    expect(sent.map((s) => [s.method, s.url])).toEqual([
      ['POST', `${CF_PROJECT}/deployments/dep-1/rollback`],
    ]);
    await expect(config(fetch).rollback('../../zones')).rejects.toEqual(
      new SiteDeployRefusedError('invalid'),
    );
  });

  test(`purge: exact paths as files and prefixes without a scheme, ${PURGE_CHUNK} a request`, async () => {
    const { fetch, sent } = stub(() => Response.json({ success: true }));
    const port = config(fetch);
    const paths = Array.from({ length: PURGE_CHUNK + 1 }, (_, i) => `/p${i}`);
    await port.purge({ paths });
    await port.purge({ prefixes: ['/', 'cms/abc/'] });
    expect(sent.map((s) => s.url)).toEqual(
      Array(3).fill('https://api.cloudflare.com/client/v4/zones/zone/purge_cache'),
    );
    expect(sent[0]!.body).toEqual({
      files: paths.slice(0, PURGE_CHUNK).map((p) => `https://site.example.com${p}`),
    });
    expect(sent[1]!.body).toEqual({ files: [`https://site.example.com/p${PURGE_CHUNK}`] });
    expect(sent[2]!.body).toEqual({ prefixes: ['site.example.com/', 'site.example.com/cms/abc/'] });
  });

  test('the smoke test: 200 passes; anything else, a redirect off the site or no answer fails; Access headers outside production', async () => {
    const offsite = new Response('', {
      status: 302,
      headers: { location: 'https://elsewhere.example/' },
    });
    const answers: Record<string, () => Response> = {
      'https://site.example.com/': () => new Response('ok', { status: 200 }),
      'https://site.example.com/gone': () => new Response('', { status: 404 }),
      'https://site.example.com/away': () => offsite,
    };
    const { fetch, sent } = stub((url) => {
      const answer = answers[url];
      if (!answer) throw new TypeError('fetch failed');
      return answer();
    });
    expect(await config(fetch).smokeTest(['/', '/gone', 'away', '/down'])).toEqual([
      '/gone',
      'away',
      '/down',
    ]);
    expect(sent[0]!.headers).toMatchObject({
      'CF-Access-Client-Id': 'access-id',
      'CF-Access-Client-Secret': 'access-secret',
    });
    const production = stub(() => new Response('ok', { status: 200 }));
    expect(await config(production.fetch, { appEnv: 'production' }).smokeTest(['/'])).toEqual([]);
    expect(production.sent[0]!.headers['CF-Access-Client-Id']).toBeUndefined();
  });

  test('the smoke test never sends the Access secret off the site: a redirect elsewhere fails unrequested', async () => {
    const { fetch, sent } = stub((url, init) => {
      expect(init.redirect).toBe('manual');
      if (url === 'https://site.example.com/leak')
        return new Response('', { status: 302, headers: { location: 'https://evil.example/x' } });
      if (url === 'https://site.example.com/scheme')
        return new Response('', { status: 301, headers: { location: 'http://site.example.com/' } });
      return new Response('ok', { status: 200 });
    });
    expect(await config(fetch).smokeTest(['/leak', '/scheme'])).toEqual(['/leak', '/scheme']);
    expect(sent.map((s) => s.url)).toEqual([
      'https://site.example.com/leak',
      'https://site.example.com/scheme',
    ]);
    expect(sent.some((s) => !s.url.startsWith('https://site.example.com/'))).toBe(false);
  });

  test('the smoke test follows redirects on the site itself, with the same headers, up to the limit', async () => {
    const { fetch, sent } = stub((url) => {
      if (url === 'https://site.example.com/about')
        return new Response('', { status: 308, headers: { location: '/about/' } });
      if (url === 'https://site.example.com/about/') return new Response('ok', { status: 200 });
      if (url === 'https://site.example.com/no-location') return new Response('', { status: 302 });
      const hop = Number(new URL(url).searchParams.get('n') ?? '0');
      return new Response('', { status: 302, headers: { location: `/loop?n=${hop + 1}` } });
    });
    expect(await config(fetch).smokeTest(['/about', '/no-location', '/loop'])).toEqual([
      '/no-location',
      '/loop',
    ]);
    expect(sent.slice(0, 2).map((s) => s.url)).toEqual([
      'https://site.example.com/about',
      'https://site.example.com/about/',
    ]);
    expect(sent[1]!.headers).toMatchObject({ 'CF-Access-Client-Secret': 'access-secret' });
    expect(sent.filter((s) => s.url.includes('/loop')).length).toBe(SMOKE_MAX_REDIRECTS + 1);
  });

  test('HTTP statuses become typed errors; the body is never read into them', async () => {
    const answer = (status: number, headers: Record<string, string> = {}) =>
      statusError({ status, headers: new Headers(headers) });
    expect(answer(204)).toBeNull();
    expect(answer(401)).toEqual(new SiteDeployRefusedError('unauthorized'));
    expect(answer(403)).toEqual(new SiteDeployRefusedError('unauthorized'));
    expect(answer(404)).toEqual(new SiteDeployRefusedError('not_found'));
    expect(answer(409)).toEqual(new SiteDeployRefusedError('conflict'));
    expect(answer(400)).toEqual(new SiteDeployRefusedError('invalid'));
    expect(answer(422)).toEqual(new SiteDeployRefusedError('invalid'));
    const limited = answer(429, { 'retry-after': '12' }) as SiteDeployUnavailableError;
    expect([limited.kind, limited.retryAfterSeconds]).toEqual(['rate_limited', 12]);
    expect((answer(429) as SiteDeployUnavailableError).retryAfterSeconds).toBeUndefined();
    expect(answer(503)).toEqual(new SiteDeployUnavailableError('server'));
    expect(answer(302)).toEqual(new SiteDeployUnavailableError('server'));

    const failing = stub(
      () => new Response('{"errors":[{"message":"token abc leaked"}]}', { status: 500 }),
    );
    const error = await config(failing.fetch)
      .liveDeployment()
      .catch((e: unknown) => e);
    expect(error).toEqual(new SiteDeployUnavailableError('server'));
    expect(String((error as Error).message)).not.toContain('abc');
  });

  test('no answer is unreachable, a timeout or abort is timeout, and a body that is not JSON is server', async () => {
    const thrown = (error: Error) => config(() => Promise.reject(error)).liveDeployment();
    await expect(thrown(new TypeError('fetch failed'))).rejects.toEqual(
      new SiteDeployUnavailableError('unreachable'),
    );
    await expect(thrown(new DOMException('t', 'TimeoutError'))).rejects.toEqual(
      new SiteDeployUnavailableError('timeout'),
    );
    await expect(thrown(new DOMException('a', 'AbortError'))).rejects.toEqual(
      new SiteDeployUnavailableError('timeout'),
    );
    const garbled = stub(() => new Response('<html>', { status: 200 }));
    await expect(config(garbled.fetch).liveDeployment()).rejects.toEqual(
      new SiteDeployUnavailableError('server'),
    );
    const signal = new AbortController().signal;
    const passed = stub(() => Response.json({ result: {} }));
    let seen: AbortSignal | undefined;
    await config(
      (url, init) => ((seen = init?.signal ?? undefined), passed.fetch(url, init)),
    ).liveDeployment(signal);
    expect(seen).toBe(signal);
  });
});
