import { describe, expect, test } from 'bun:test';
import {
  pingRedis,
  probe,
  probeRedisFromEnv,
  probeTarget,
  type Fetch,
  type ProbeRedis,
} from './vendor-health';

const answering =
  (status: number): Fetch =>
  () =>
    Promise.resolve(new Response(status === 204 || status === 302 ? null : 'body', { status }));

/** A clock that moves 42 ms between the start and the end of a probe. */
const clock = () => {
  let at = 1_000;
  return () => {
    const now = at;
    at += 42;
    return now;
  };
};

describe('probeTarget', () => {
  test('takes an https probe_url', () => {
    expect(probeTarget({ probe_url: 'https://status.example.com/ping' })?.href).toBe(
      'https://status.example.com/ping',
    );
  });

  test('ignores anything else: no setting, not a URL, not https, or carrying credentials', () => {
    for (const settings of [
      null,
      {},
      { plan: 'free' },
      { probe_url: 42 },
      { probe_url: 'not a url' },
      { probe_url: 'http://status.example.com/' },
      { probe_url: 'ftp://status.example.com/' },
      { probe_url: 'https://user:pass@status.example.com/' },
      { probe_url: 'https://token@status.example.com/' },
    ]) {
      expect(probeTarget(settings)).toBeNull();
    }
  });
});

describe('probe', () => {
  const url = new URL('https://status.example.com/ping');

  test('2xx and 3xx are ok; the detail is the status and nothing else', async () => {
    for (const status of [200, 204, 302]) {
      expect(await probe(answering(status), url, { now: clock() })).toEqual({
        ok: true,
        latencyMs: 42,
        detail: `http_${status}`,
      });
    }
    for (const status of [404, 500, 503]) {
      expect(await probe(answering(status), url, { now: clock() })).toEqual({
        ok: false,
        latencyMs: 42,
        detail: `http_${status}`,
      });
    }
  });

  test('a plain GET that does not follow redirects, with a time limit', async () => {
    const seen: RequestInit[] = [];
    const fetcher: Fetch = (input, init) => {
      expect(input).toBe(url.href);
      seen.push(init);
      return answering(200)(input, init);
    };
    await probe(fetcher, url);
    expect(seen[0]).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(seen[0]?.headers).toBeUndefined();
  });

  test('no answer within the time limit is a timeout', async () => {
    const hanging: Fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    expect(await probe(hanging, url, { timeoutMs: 20 })).toMatchObject({
      ok: false,
      detail: 'timeout',
    });
  });

  test('any other failure is network, and the error text is never kept', async () => {
    const refused: Fetch = () =>
      Promise.reject(new TypeError('connect ECONNREFUSED 10.0.0.1:443 token=abc'));
    expect(await probe(refused, url, { now: clock() })).toEqual({
      ok: false,
      latencyMs: 42,
      detail: 'network',
    });
  });
});

describe('pingRedis (P-1096)', () => {
  const redis = (answer: () => Promise<unknown>): ProbeRedis & { sent: string[][] } => {
    const sent: string[][] = [];
    return {
      sent,
      send: (command, args) => {
        sent.push([command, ...args]);
        return answer();
      },
      close: () => undefined,
    };
  };

  test('PONG is ok, detail pong; one PING and nothing else', async () => {
    const client = redis(() => Promise.resolve('PONG'));
    expect(await pingRedis(client, { now: clock() })).toEqual({
      ok: true,
      latencyMs: 42,
      detail: 'pong',
    });
    expect(client.sent).toEqual([['PING']]);
  });

  test('no answer within the time limit is a timeout, not ok', async () => {
    const hanging = redis(() => new Promise(() => undefined));
    const started = performance.now();
    expect(await pingRedis(hanging, { timeoutMs: 20 })).toMatchObject({
      ok: false,
      detail: 'timeout',
    });
    // Positive control for the limit: an answer within it is not a timeout.
    const slow = redis(() => Bun.sleep(5).then(() => 'PONG'));
    expect(await pingRedis(slow, { timeoutMs: 1_000 })).toMatchObject({ ok: true, detail: 'pong' });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('a refusal is error, and its text is never kept; an answer other than PONG is error', async () => {
    const refused = redis(() =>
      Promise.reject(new Error('connect ECONNREFUSED redis://user:secret@10.0.0.9:6379')),
    );
    const result = await pingRedis(refused, { now: clock() });
    expect(result).toEqual({ ok: false, latencyMs: 42, detail: 'error' });
    expect(JSON.stringify(result)).not.toContain('ECONNREFUSED');
    expect(await pingRedis(redis(() => Promise.resolve('LOADING')))).toMatchObject({
      ok: false,
      detail: 'error',
    });
  });
});

describe('probeRedisFromEnv (P-1096)', () => {
  test('a client from REDIS_URL; none without it', () => {
    const urls: string[] = [];
    const connect = (url: string): ProbeRedis => {
      urls.push(url);
      return { send: () => Promise.resolve('PONG'), close: () => undefined };
    };
    expect(probeRedisFromEnv({ REDIS_URL: 'redis://localhost:6379' }, connect)).not.toBeNull();
    expect(probeRedisFromEnv({}, connect)).toBeNull();
    expect(probeRedisFromEnv({ REDIS_URL: '  ' }, connect)).toBeNull();
    expect(urls).toEqual(['redis://localhost:6379']);
  });
});
