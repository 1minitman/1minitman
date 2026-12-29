import { createDatabase, type Database } from '@1minitman/db';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import postgres from 'postgres';
import {
  mountRedirectEventsRoutes,
  postgresRedirectCountStore,
  signRedirectBatch,
  type RedirectCount,
  type RedirectCountStore,
} from '.';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';

// `POST /public/v1/redirect-events` (MOD-15-API-10, P-0852; TRX-626, TRX-639; GAP-MOD15-13;
// MOD-15 rule 21). The signature (HMAC-SHA256 over `timestamp + "." + raw body`, 300 s window) is
// checked over the raw bytes before anything is parsed; then the strict body; then
// record_redirect_counts() (0248) as the member API login. The definer's own bounds are
// change-set-0248's.

const SECRET = 'e'.repeat(64);
const NOW = 1_800_000_000;
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

const setup = (
  options: {
    secret?: string;
    store?: RedirectCountStore;
    level?: 'info' | 'error';
    /** Leaves the route on its own clock (the wall clock) instead of the fixed `NOW`. */
    wallClock?: boolean;
  } = {},
) => {
  const app = createRouter();
  const logger = createLogger(options.level ?? 'error');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  const site = createRouter().basePath('/public/v1') as Router;
  mountRedirectEventsRoutes(site, {
    ...(options.secret !== undefined ? { secret: options.secret } : {}),
    ...(options.store ? { store: options.store } : {}),
    logger,
    ...(options.wallClock ? {} : { nowSeconds: () => NOW }),
  });
  app.route('/', site);
  /** Posts `raw` signed as the edge would, unless `sign` says otherwise. */
  const post = (
    raw: string,
    sign: { timestamp?: string | null; signature?: string | null; bodyForSignature?: string } = {},
  ) => {
    const timestamp = sign.timestamp === undefined ? String(NOW) : sign.timestamp;
    const signature =
      sign.signature === undefined
        ? signRedirectBatch(
            SECRET,
            timestamp ?? '',
            new TextEncoder().encode(sign.bodyForSignature ?? raw),
          )
        : sign.signature;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (timestamp !== null) headers['x-edge-timestamp'] = timestamp;
    if (signature !== null) headers['x-edge-signature'] = signature;
    return app.request('/public/v1/redirect-events', { method: 'POST', headers, body: raw });
  };
  return { post };
};

const row = (over: Record<string, unknown> = {}) => ({
  day: today(),
  event: 'qr_scan',
  store: 'google_play',
  src: 'poster',
  placement: 'lagos-1',
  campaign: 'launch',
  country: 'NG',
  hits: 2,
  ...over,
});
const batch = (...rows: unknown[]) => JSON.stringify({ rows: rows.length ? rows : [row()] });

const recording = (result: number | 'invalid' | 'duplicate' = 1) => {
  const calls: RedirectCount[][] = [];
  const hashes: string[] = [];
  const store: RedirectCountStore = {
    record: (rows, { batchHash }) => (
      calls.push([...rows]),
      hashes.push(batchHash),
      Promise.resolve(result)
    ),
  };
  return { store, calls, hashes };
};
const problem = async (res: Response) => {
  const body = (await res.json()) as { reason: string; detail?: string };
  return { status: res.status, code: body.reason, ...(body.detail ? { detail: body.detail } : {}) };
};

describe('redirect-events route', () => {
  test('503 dependency_unavailable while the edge secret is not set, before the body is read', async () => {
    const { store, calls } = recording();
    for (const secret of [undefined, '']) {
      const res = await setup({ ...(secret !== undefined ? { secret } : {}), store }).post(batch());
      expect(await problem(res)).toMatchObject({ status: 503, code: 'dependency_unavailable' });
    }
    expect(calls).toEqual([]);
  });

  test('TRX-639: 401 for a missing header, a bad signature, a stale or future timestamp, or a tampered body; nothing stored', async () => {
    const { store, calls } = recording();
    const { post } = setup({ secret: SECRET, store });
    const raw = batch();
    const cases = {
      'no timestamp': await post(raw, { timestamp: null }),
      'no signature': await post(raw, { signature: null }),
      'malformed signature': await post(raw, { signature: 'deadbeef' }),
      'wrong secret': await post(raw, {
        signature: signRedirectBatch('f'.repeat(64), String(NOW), new TextEncoder().encode(raw)),
      }),
      'stale timestamp': await post(raw, { timestamp: String(NOW - 301) }),
      'future timestamp': await post(raw, { timestamp: String(NOW + 301) }),
      'timestamp not a number': await post(raw, { timestamp: '1.8e9' }),
      'tampered body': await post(raw.replace('"hits":2', '"hits":2000'), {
        bodyForSignature: raw,
      }),
    };
    for (const [name, res] of Object.entries(cases)) {
      // The same neutral answer for every case: nothing says which check failed.
      expect({ name, ...(await problem(res)) }).toEqual({
        name,
        status: 401,
        code: 'unauthenticated',
        detail: 'The request is not signed by the edge',
      });
    }
    expect(calls).toEqual([]);
  });

  test('TRX-639: a timestamp at the window edge (300 s either way) is taken', async () => {
    const { store, calls } = recording();
    const { post } = setup({ secret: SECRET, store });
    expect((await post(batch(), { timestamp: String(NOW - 300) })).status).toBe(204);
    expect((await post(batch(), { timestamp: String(NOW + 300) })).status).toBe(204);
    expect(calls).toHaveLength(2);
  });

  test('TRX-639: with no clock given, the window is measured against the wall clock', async () => {
    const { store, calls } = recording();
    const { post } = setup({ secret: SECRET, store, wallClock: true });
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect((await post(batch(), { timestamp: String(nowSeconds) })).status).toBe(204);
    // Far from the wall clock either way: refused, so the route is not on a fixed clock.
    expect((await post(batch(), { timestamp: String(nowSeconds - 3_600) })).status).toBe(401);
    expect((await post(batch(), { timestamp: String(nowSeconds + 3_600) })).status).toBe(401);
    expect(calls).toHaveLength(1);
  });

  test('MOD-15 rule 21: 422 for an IP or any other extra field, a bad tag, too many rows; nothing stored', async () => {
    const { store, calls } = recording();
    const { post } = setup({ secret: SECRET, store });
    const cases = {
      ip: batch(row({ ip: '192.0.2.1' })),
      'user agent': batch(row({ user_agent: 'x' })),
      'extra top-level key': JSON.stringify({ rows: [row()], ip: '192.0.2.1' }),
      'upper-case tag': batch(row({ src: 'Poster' })),
      'country lower case': batch(row({ country: 'ng' })),
      'zero hits': batch(row({ hits: 0 })),
      'no rows': batch().replace(/\[.*\]/, '[]'),
      'too many rows': JSON.stringify({ rows: Array.from({ length: 501 }, () => row()) }),
    };
    for (const [name, raw] of Object.entries(cases)) {
      expect({ name, ...(await problem(await post(raw))) }).toMatchObject({
        name,
        status: 422,
        code: 'validation',
      });
    }
    expect(calls).toEqual([]);
  });

  test('P-1038 L4: the batch is identified by the SHA-256 of exactly the signed material, timestamp + "." + raw body', async () => {
    const { store, hashes } = recording();
    const { post } = setup({ secret: SECRET, store });
    const raw = batch();
    expect((await post(raw)).status).toBe(204);
    expect((await post(raw, { timestamp: String(NOW + 1) })).status).toBe(204);
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    expect(hashes).toEqual([sha(`${NOW}.${raw}`), sha(`${NOW + 1}.${raw}`)]);
  });

  test('P-1038 L4: a batch already counted gets the same 204 as the first', async () => {
    const { store } = recording('duplicate');
    const res = await setup({ secret: SECRET, store }).post(batch());
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('400 bad_request for a signed body that is not JSON', async () => {
    const { store, calls } = recording();
    const res = await setup({ secret: SECRET, store }).post('{rows:');
    expect(await problem(res)).toMatchObject({ status: 400, code: 'bad_request' });
    expect(calls).toEqual([]);
  });

  test('422 out_of_range when the definer refuses a day outside two days ago to today', async () => {
    const { store } = recording('invalid');
    const res = await setup({ secret: SECRET, store }).post(batch(row({ day: daysAgo(3) })));
    expect(res.status).toBe(422);
    const body = (await res.json()) as { errors: { path: string; code: string }[] };
    expect(body.errors).toEqual([expect.objectContaining({ path: 'rows', code: 'out_of_range' })]);
  });

  test('MOD-15 rule 21: 204 no-store; the log line names the row count only, never an address or agent', async () => {
    const { store, calls } = recording(1);
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    try {
      const { post } = setup({ secret: SECRET, store, level: 'info' });
      const res = await post(batch());
      expect(res.status).toBe(204);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('set-cookie')).toBeNull();
    } finally {
      log.mockRestore();
    }
    expect(calls).toEqual([[row() as RedirectCount]]);
    const recorded = lines.filter((l) => l.includes('redirect counts recorded'));
    expect(recorded).toHaveLength(1);
    expect(JSON.parse(recorded[0]!)).toMatchObject({ rows: 1 });
    for (const line of lines) {
      expect(line).not.toMatch(/192\.0\.2|user.?agent|cookie|"ip"/i);
    }
  });
});

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !ownerUrl)('redirect-events on PostgreSQL', () => {
  let member: Database;
  let owner: postgres.Sql;
  const SRC = `t852-${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(() => {
    member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await owner`DELETE FROM web_redirects_daily WHERE src = ${SRC}`;
    await owner.end();
    await member.close();
  });
  const counted = async () => [
    ...(await owner<{ day: string; event: string; store: string; country: string; hits: number }[]>`
      SELECT day::text AS day, event, store, country, hits FROM web_redirects_daily
       WHERE src = ${SRC} ORDER BY day, event, store`),
  ];

  test('MOD-15 rule 21: counts land with no IP, and a second batch adds to the same day', async () => {
    const { post } = setup({ secret: SECRET, store: postgresRedirectCountStore(member) });
    const first = await post(
      batch(row({ src: SRC }), row({ src: SRC, event: 'store_redirect', store: 'app_store' })),
    );
    expect(first.status).toBe(204);
    const again = await post(batch(row({ src: SRC, hits: 5 }), row({ src: SRC, day: daysAgo(2) })));
    expect(again.status).toBe(204);
    expect(await counted()).toEqual([
      { day: daysAgo(2), event: 'qr_scan', store: 'google_play', country: 'NG', hits: 2 },
      { day: today(), event: 'qr_scan', store: 'google_play', country: 'NG', hits: 7 },
      { day: today(), event: 'store_redirect', store: 'app_store', country: 'NG', hits: 2 },
    ]);
  });

  test('P-1038 L4: a replay inside the window, or the edge retrying, is counted once with the same 204', async () => {
    const { post } = setup({ secret: SECRET, store: postgresRedirectCountStore(member) });
    const src = `${SRC}-r`;
    const raw = batch(row({ src, hits: 3 }));
    const answers = [
      await post(raw),
      await post(raw),
      ...(await Promise.all([post(raw), post(raw)])),
    ];
    expect(answers.map((r) => r.status)).toEqual([204, 204, 204, 204]);
    const hits = async () =>
      [
        ...(await owner<{ hits: number }[]>`
          SELECT hits FROM web_redirects_daily WHERE src = ${src}`),
      ].map((r) => r.hits);
    expect(await hits()).toEqual([3]);
    // The same rows signed at another second are another batch.
    expect((await post(raw, { timestamp: String(NOW + 1) })).status).toBe(204);
    expect(await hits()).toEqual([6]);
    await owner`DELETE FROM web_redirects_daily WHERE src = ${src}`;
  });

  test('P-1038 L4: a batch the definer refuses keeps no hash, so it is not a duplicate later', async () => {
    const { post } = setup({ secret: SECRET, store: postgresRedirectCountStore(member) });
    const raw = batch(row({ src: SRC, day: daysAgo(3) }));
    expect((await post(raw)).status).toBe(422);
    expect((await post(raw)).status).toBe(422);
  });

  test('a day out of range: 422 from the definer, and nothing of the batch lands', async () => {
    const { post } = setup({ secret: SECRET, store: postgresRedirectCountStore(member) });
    const before = await counted();
    const res = await post(batch(row({ src: SRC, hits: 9 }), row({ src: SRC, day: daysAgo(3) })));
    expect(res.status).toBe(422);
    expect(await counted()).toEqual(before);
  });
});
