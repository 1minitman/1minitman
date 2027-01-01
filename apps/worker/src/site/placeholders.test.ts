import { describe, expect, test } from 'bun:test';
import type { Database } from '@1minitman/db';
import {
  deployErrorCode,
  SITE_DEPLOYER_METHODS,
  SiteDeployPlaceholderError,
  SiteDeployRefusedError,
  SiteDeployUnavailableError,
  type SiteDeployer,
} from './deployer';
import {
  createSiteDeployerSource,
  placeholderSiteDeployer,
  SITE_DEPLOYER_ENV,
  siteDeployerFromProcess,
  siteDeployerState,
} from './placeholders';

// MOD-15-OPS-01 (P-1128, TRX-902; coordinator rulings of 27 Dec 2026): the placeholder refuses in
// production, staging and every APP_ENV but local, dev and test; there it is an in-memory host. The
// source picks the real adapter only when every setting and the zone id are there. No database and
// no network: the zone reader and fetch are stubs.

const database = {} as Database;
const FULL: Record<string, string> = {
  APP_ENV: 'staging',
  SITE_BUILD_GITHUB_TOKEN: 'gh-token',
  SITE_BUILD_GITHUB_REPOSITORY: 'owner/repo',
  SITE_BUILD_WORKFLOW: 'site-publish.yml',
  SITE_BUILD_REF: 'develop',
  CLOUDFLARE_SITE_TOKEN: 'cf-token',
  CLOUDFLARE_ACCOUNT_ID: 'acc',
  CLOUDFLARE_PAGES_PROJECT_SITE: '1minitman-staging-site',
  PUBLIC_SITE_URL: 'https://staging.example.com',
};

describe('MOD-15-OPS-01: the site deployer placeholder and its source', () => {
  test('the port has exactly its seven methods', () => {
    const port = placeholderSiteDeployer('local');
    expect(Object.keys(port).sort()).toEqual([...SITE_DEPLOYER_METHODS].sort());
  });

  test('production, staging and demo refuse every method; nothing is built', async () => {
    for (const env of ['production', 'staging', 'demo']) {
      const port = placeholderSiteDeployer(env);
      const calls: Promise<unknown>[] = [
        port.liveDeployment(),
        port.triggerBuild({ runRef: 'r' }),
        port.buildStatus('r'),
        port.cancelBuild('r'),
        port.rollback('placeholder-1'),
        port.purge({ paths: ['/'] }),
        port.smokeTest(['/']),
      ];
      for (const call of calls) {
        await expect(call).rejects.toBeInstanceOf(SiteDeployPlaceholderError);
      }
    }
  });

  test('local, dev and test: an in-memory host whose builds succeed as placeholder-<n>', async () => {
    for (const env of ['local', 'dev', 'test']) {
      const port: SiteDeployer = placeholderSiteDeployer(env);
      expect(await port.liveDeployment()).toBeNull();
      expect(await port.buildStatus('unknown')).toEqual({ state: 'queued', deploymentId: null });
      expect(await port.triggerBuild({ runRef: 'run-1' })).toEqual({ buildRef: 'run-1' });
      expect(await port.buildStatus('run-1')).toEqual({
        state: 'success',
        deploymentId: 'placeholder-1',
      });
      await port.triggerBuild({ runRef: 'run-2' });
      expect(await port.liveDeployment()).toBe('placeholder-2');
      await port.rollback('placeholder-1');
      expect(await port.liveDeployment()).toBe('placeholder-1');
      await expect(port.rollback('dep-real')).rejects.toBeInstanceOf(SiteDeployRefusedError);
      await port.cancelBuild('run-2');
      await port.purge({ prefixes: ['/'] });
      expect(await port.smokeTest(['/'])).toEqual([]);
    }
  });

  test('the source: the real adapter with every setting and a zone id; else the placeholder, one per APP_ENV', async () => {
    const requests: string[] = [];
    const fetch = (url: string) => {
      requests.push(url);
      return Promise.resolve(
        Response.json({ result: { canonical_deployment: { id: 'dep-abc' } } }),
      );
    };
    const real = await createSiteDeployerSource({
      env: { ...FULL, CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'secret' },
      fetch,
      zoneId: () => Promise.resolve('zone-1'),
    })(database);
    expect(await real.liveDeployment()).toBe('dep-abc');
    expect(requests).toEqual([
      'https://api.cloudflare.com/client/v4/accounts/acc/pages/projects/1minitman-staging-site',
    ]);
    // No zone id: the placeholder, which refuses in staging.
    const noZone = createSiteDeployerSource({ env: FULL, zoneId: () => Promise.resolve(null) });
    const first = await noZone(database);
    await expect(first.liveDeployment()).rejects.toBeInstanceOf(SiteDeployPlaceholderError);
    expect(await noZone(database)).toBe(first);
    // Any one setting missing or blank: the placeholder, and the zone is not even read.
    for (const name of SITE_DEPLOYER_ENV) {
      let read = false;
      const port = await createSiteDeployerSource({
        env: { ...FULL, APP_ENV: 'local', [name]: ' ' },
        zoneId: () => ((read = true), Promise.resolve('zone-1')),
      })(database);
      expect(await port.liveDeployment()).toBeNull();
      expect(read).toBe(false);
    }
    // No APP_ENV is local.
    const fallback = await createSiteDeployerSource({ env: {} })(database);
    expect(await fallback.smokeTest(['/'])).toEqual([]);
    expect(typeof siteDeployerFromProcess).toBe('function');
  });

  // P-1426 (TRX-1201): the heartbeat's `site_deployer` says what a run would get, by the same test.
  test('P-1426: siteDeployerState is configured exactly when the source gives the real adapter', async () => {
    const zone = (id: string | null) => () => Promise.resolve(id);
    expect(await siteDeployerState(database, { env: FULL, zoneId: zone('zone-1') })).toBe(
      'configured',
    );
    expect(await siteDeployerState(database, { env: FULL, zoneId: zone(null) })).toBe(
      'placeholder',
    );
    for (const name of SITE_DEPLOYER_ENV) {
      let read = false;
      expect(
        await siteDeployerState(database, {
          env: { ...FULL, [name]: ' ' },
          zoneId: () => ((read = true), Promise.resolve('zone-1')),
        }),
      ).toBe('placeholder');
      // As the source: a missing setting never reads the zone.
      expect(read).toBe(false);
    }
    expect(await siteDeployerState(database, { env: {} })).toBe('placeholder');
    // Agreement with the source, case by case: the real adapter has no placeholder refusal.
    for (const [env, id] of [
      [FULL, 'zone-1'],
      [FULL, null],
      [{ ...FULL, CLOUDFLARE_SITE_TOKEN: '' }, 'zone-1'],
    ] as const) {
      const state = await siteDeployerState(database, { env, zoneId: zone(id) });
      const port = await createSiteDeployerSource({
        env,
        zoneId: zone(id),
        fetch: () => Promise.resolve(Response.json({ result: { canonical_deployment: null } })),
      })(database);
      const placeholder = await port.liveDeployment().then(
        () => false,
        (error: unknown) => error instanceof SiteDeployPlaceholderError,
      );
      expect({ state, placeholder }).toEqual({
        state,
        placeholder: state === 'placeholder',
      });
    }
  });

  test('deployErrorCode: fixed codes for every error, server_error for anything else', () => {
    expect(deployErrorCode(new SiteDeployPlaceholderError())).toBe('not_configured');
    expect(deployErrorCode(new SiteDeployUnavailableError('unreachable'))).toBe('unreachable');
    expect(deployErrorCode(new SiteDeployUnavailableError('timeout'))).toBe('timeout');
    expect(deployErrorCode(new SiteDeployUnavailableError('rate_limited', 5))).toBe('rate_limited');
    expect(deployErrorCode(new SiteDeployUnavailableError('server'))).toBe('server_error');
    for (const code of ['unauthorized', 'not_found', 'conflict', 'invalid'] as const) {
      expect(deployErrorCode(new SiteDeployRefusedError(code))).toBe(code);
    }
    expect(deployErrorCode(new Error('vendor text with a token'))).toBe('server_error');
    expect(deployErrorCode('text')).toBe('server_error');
  });
});
