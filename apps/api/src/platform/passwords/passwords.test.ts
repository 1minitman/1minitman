import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ProblemError } from '../errors';
import { OutboundTimeoutError } from '../outbound';
import {
  createRangeBreachCheck,
  dummyPasswordHash,
  hashPassword,
  needsRehash,
  verifyPassword,
} from './index';
import type * as HashModule from './hash';

describe('Argon2id password hashing (rule 17)', () => {
  test('a hash verifies its own password only, and carries the current cost', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(hash).toContain('$m=65536,t=3,');
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(await verifyPassword('correct horse battery stapler', hash)).toBe(false);
    expect(needsRehash(hash)).toBe(false);
  });

  test('a stored value that is not Argon2id never verifies', async () => {
    const bcrypt = await Bun.password.hash('pw', { algorithm: 'bcrypt', cost: 4 });
    expect(await verifyPassword('pw', bcrypt)).toBe(false);
    expect(await verifyPassword('pw', 'synthetic-hash')).toBe(false);
  });

  test('a hash with other parameters asks for a re-hash', async () => {
    const old = await Bun.password.hash('pw', {
      algorithm: 'argon2id',
      memoryCost: 19_456,
      timeCost: 2,
    });
    expect(await verifyPassword('pw', old)).toBe(true);
    expect(needsRehash(old)).toBe(true);
  });

  test('the dummy hash is computed once and matches nothing guessable', async () => {
    const a = await dummyPasswordHash();
    expect(a).toBe(await dummyPasswordHash());
    expect(await verifyPassword('', a)).toBe(false);
  });

  test('the dummy hash is made by its first call and never again, and says when it is ready (P-0296)', async () => {
    // A fresh copy of the module, so the hash is not made yet whatever ran before in this file.
    const fresh = (await import(`./hash.ts?fresh=${crypto.randomUUID()}`)) as typeof HashModule;
    const hashing = spyOn(Bun.password, 'hash');
    try {
      expect(fresh.dummyPasswordHashReady()).toBe(false);
      const first = fresh.dummyPasswordHash();
      expect(fresh.dummyPasswordHashReady()).toBe(false);
      const made = await first;
      expect(fresh.dummyPasswordHashReady()).toBe(true);
      expect(made).toStartWith('$argon2id$');
      // Later calls reuse it: checking an unknown e-mail costs the check, not a new hash.
      expect(await fresh.dummyPasswordHash()).toBe(made);
      expect(hashing).toHaveBeenCalledTimes(1);
    } finally {
      hashing.mockRestore();
    }
  });

  test('the API makes the dummy hash before it listens (rule 8, P-0296)', async () => {
    // Made on the first unknown e-mail instead, that one request would also pay for an Argon2id
    // hash: a timing difference after every start. main.ts runs no tests itself, so this reads it.
    const main = await Bun.file(new URL('../../main.ts', import.meta.url).pathname).text();
    const warm = main.indexOf('\nawait dummyPasswordHash();\n');
    const listen = main.indexOf('Bun.serve(');
    expect(warm).toBeGreaterThan(0);
    expect(listen).toBeGreaterThan(warm);
    expect(main.split('dummyPasswordHash()').length - 1).toBe(1);
  });
});

describe('breached-password range check (THR-02)', () => {
  const sha1 = (s: string) => createHash('sha1').update(s).digest('hex').toUpperCase();
  const range = (answer: (prefix: string) => Response) => {
    const asked: { url: string; padding: string | null }[] = [];
    const doFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      asked.push({ url, padding: new Headers(init?.headers).get('add-padding') });
      return answer(url.slice(-5));
    }) as typeof fetch;
    return { doFetch, asked };
  };

  test('only the five-character prefix leaves; a listed suffix with a count is breached', async () => {
    const digest = sha1('password1');
    const api = range(
      () => new Response(`0000000000000000000000000000000000A:3\r\n${digest.slice(5)}:2413945\r\n`),
    );
    const check = createRangeBreachCheck({ fetch: api.doFetch, baseUrl: 'https://range.test/' });
    expect(await check.isBreached('password1')).toBe(true);
    expect(api.asked).toEqual([
      { url: `https://range.test/${digest.slice(0, 5)}`, padding: 'true' },
    ]);
  });

  test('a suffix absent, or present only as padding (count 0), is not breached', async () => {
    const digest = sha1('a long unusual passphrase');
    const api = range(
      () => new Response(`${digest.slice(5)}:0\nFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:1\n`),
    );
    const check = createRangeBreachCheck({ fetch: api.doFetch });
    expect(await check.isBreached('a long unusual passphrase')).toBe(false);
  });

  test('a 200 that is not a range (a portal page) refuses instead of passing', async () => {
    const portal = createRangeBreachCheck({
      fetch: range(() => new Response('<html>Sign in to the Wi-Fi</html>')).doFetch,
    });
    await expect(portal.isBreached('x')).rejects.toBeInstanceOf(ProblemError);
    const empty = createRangeBreachCheck({ fetch: range(() => new Response('')).doFetch });
    await expect(empty.isBreached('x')).rejects.toBeInstanceOf(ProblemError);
  });

  test('composed and decomposed accents are one password (NFC)', async () => {
    const composed = 'caf\u00e9 au lait 2026';
    const decomposed = 'cafe\u0301 au lait 2026';
    const hash = await hashPassword(composed);
    expect(await verifyPassword(decomposed, hash)).toBe(true);
    const digest = sha1(composed);
    const api = range(() => new Response(`${digest.slice(5)}:4\n`));
    expect(await createRangeBreachCheck({ fetch: api.doFetch }).isBreached(decomposed)).toBe(true);
  });

  test('an error answer or a timeout refuses instead of passing the password', async () => {
    const down = createRangeBreachCheck({
      fetch: range(() => new Response('', { status: 503 })).doFetch,
    });
    const error = await down.isBreached('x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemError);
    expect((error as ProblemError).code).toBe('dependency_unavailable');
    const slow = createRangeBreachCheck({
      timeoutMs: 20,
      fetch: (() => new Promise(() => {})) as unknown as typeof fetch,
    });
    await expect(slow.isBreached('x')).rejects.toBeInstanceOf(OutboundTimeoutError);
  });

  test('vendors.pwned.timeout_ms is read on every check (P-1005)', async () => {
    // A range answered after 60 ms: 1000 ms lets it through, 20 ms does not.
    const slow = (() =>
      new Promise((resolve) => {
        setTimeout(() => resolve(new Response('FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF:1\n')), 60);
      })) as unknown as typeof fetch;
    let current = 1000;
    let reads = 0;
    const check = createRangeBreachCheck({
      fetch: slow,
      timeoutMs: () => {
        reads += 1;
        return Promise.resolve(current);
      },
    });
    expect(await check.isBreached('x')).toBe(false);
    current = 20;
    await expect(check.isBreached('x')).rejects.toBeInstanceOf(OutboundTimeoutError);
    expect(reads).toBe(2);
  });
});
