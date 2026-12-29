import {
  ConfigBootstrapSchema,
  HealthSchema,
  PublicPlanListSchema,
  PublicSiteConfigSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import {
  expectOriginRefusal,
  expectStatus,
  FORGED_CLIENT_IP,
  FORGED_SECRET,
  joinUrl,
  realSleep,
  shownVersion,
  waitForWorkerBeat,
  workerBeatName,
  type FetchLike,
  type SmokeCheck,
} from '../staging-smoke/checks';

// The production smoke checks (P-1257, TRX-1031): the read-only half of the staging smoke
// (MOD-00-OPS-02, `../staging-smoke/checks.ts`) and reads of the public answers the contracts
// define. Every request is a GET: nothing is created, signed in, written or sent, and no secret is
// read. The staging smoke's R2 presign checks write and delete objects with the media token, so
// they are not here. The target guard is `./guard.ts`; the entry point is `../production-smoke.ts`.

export interface ProductionSmokeOptions {
  /** The API as members reach it, through Cloudflare (`https://<api host>`). */
  apiUrl: string;
  /** The api service's own Railway address, which must refuse everything. */
  originUrl: string;
  /** The commit the API and the worker must report (`GITHUB_SHA` in CD); unset, any passes. */
  expectedVersion?: string | undefined;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  workerWaitMs?: number;
  workerPollMs?: number;
}

/** The version the `/v1/config` read names: any valid one; the web's update state is `none`. */
const CONFIG_QUERY = 'v1/config?platform=web&version=0.0.0';

/** A JSON body read against its contract schema; only the first issue's path is reported. */
const parsed = <T extends z.ZodType>(schema: T, body: string): z.infer<T> => {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new Error('the answer is not JSON');
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`the answer does not match its contract at "${issue?.path.join('.') ?? ''}"`);
  }
  return result.data;
};

export const runProductionSmoke = async (
  options: ProductionSmokeOptions,
): Promise<SmokeCheck[]> => {
  const doFetch: FetchLike = options.fetch ?? fetch;
  const sleep = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const expectedVersion = options.expectedVersion?.trim() || undefined;
  const results: SmokeCheck[] = [];

  const check = async (name: string, run: () => Promise<string>) => {
    try {
      results.push({ name, ok: true, detail: await run() });
    } catch (error) {
      results.push({ name, ok: false, detail: error instanceof Error ? error.message : 'failed' });
    }
  };
  const get = (base: string, path: string, headers: Record<string, string> = {}) =>
    doFetch(joinUrl(base, path), { method: 'GET', headers, redirect: 'manual' });

  // ---- The service names itself: production, on the deployed commit. Checked first; anything
  // else stops the run, so a check meant for production never goes on against another one.
  await check('edge: /health reports production', async () => {
    const health = parsed(
      HealthSchema,
      await expectStatus(await get(options.apiUrl, 'health'), 200),
    );
    if (health.environment !== 'production') {
      throw new Error(`the API reports ${health.environment}, not production`);
    }
    if (expectedVersion !== undefined && health.version !== expectedVersion) {
      throw new Error(`version ${shownVersion(health.version)}, not the deployed commit`);
    }
    return `production, version ${shownVersion(health.version)}`;
  });
  if (!results[0]?.ok) return results;

  // ---- Through Cloudflare (the staging smoke's first half, unchanged)
  await check('edge: /ready is 200', async () => {
    await expectStatus(await get(options.apiUrl, 'ready'), 200);
    return '200';
  });
  await check('edge: a client-sent origin secret is overwritten', async () => {
    await expectStatus(
      await get(options.apiUrl, 'ready', { 'X-Origin-Secret': FORGED_SECRET }),
      200,
    );
    return '200';
  });
  await check(workerBeatName(expectedVersion), () =>
    waitForWorkerBeat({
      apiUrl: options.apiUrl,
      fetch: doFetch,
      sleep,
      now,
      expectedVersion,
      ...(options.workerWaitMs === undefined ? {} : { workerWaitMs: options.workerWaitMs }),
      ...(options.workerPollMs === undefined ? {} : { workerPollMs: options.workerPollMs }),
    }),
  );

  // ---- At the origin directly
  await check('origin: /ready is refused', async () =>
    expectOriginRefusal(await get(options.originUrl, 'ready')),
  );
  await check('origin: /health is refused', async () =>
    expectOriginRefusal(await get(options.originUrl, 'health')),
  );
  await check('origin: /health/worker is refused', async () =>
    expectOriginRefusal(await get(options.originUrl, 'health/worker')),
  );
  await check('origin: forged Cloudflare headers are refused', async () =>
    expectOriginRefusal(
      await get(options.originUrl, 'ready', {
        'X-Origin-Secret': FORGED_SECRET,
        'CF-Connecting-IP': FORGED_CLIENT_IP,
      }),
    ),
  );

  // ---- The public answers, read against their contracts (no sign-in on any of them)
  await check('edge: GET /v1/config matches its contract', async () => {
    const config = parsed(
      ConfigBootstrapSchema,
      await expectStatus(await get(options.apiUrl, CONFIG_QUERY), 200),
    );
    return `${Object.keys(config.flags).length} flags, ${config.locales.length} locales`;
  });
  await check('edge: GET /public/v1/config matches its contract', async () => {
    parsed(
      PublicSiteConfigSchema,
      await expectStatus(await get(options.apiUrl, 'public/v1/config'), 200),
    );
    return '200';
  });
  await check('edge: GET /public/v1/plans matches its contract', async () => {
    const plans = parsed(
      PublicPlanListSchema,
      await expectStatus(await get(options.apiUrl, 'public/v1/plans'), 200),
    );
    return `${plans.plans.length} plans`;
  });

  return results;
};
