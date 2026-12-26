import { describe, expect, test } from 'bun:test';
import { createIpRuleCheck, scopeOfPath, type IpDenyRule } from './index';
import type { Logger } from '../logger';

interface Line {
  level: string;
  message: string;
  fields?: Record<string, unknown>;
}
/** A logger that keeps its lines, for assertions. */
const recordingLogger = (): Logger & { lines: Line[] } => {
  const lines: Line[] = [];
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push({ level, message, ...(fields ? { fields } : {}) });
  };
  const logger: Logger & { lines: Line[] } = {
    lines,
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => logger,
  };
  return logger;
};

// The IP rule check's snapshot and scopes (MOD-17-API-02, P-0771; plan §4.2, rule 4; rulings of
// 21 Dec 2026), with a fake loader and clock.

const rule = (cidr: string, scope: IpDenyRule['scope'], expiresAt: number | null = null) => ({
  cidr,
  scope,
  expiresAt: expiresAt === null ? null : new Date(expiresAt),
});

const setup = (loads: (() => Promise<IpDenyRule[]>)[], start = 1_000_000) => {
  let at = start;
  let calls = 0;
  const logger = recordingLogger();
  const check = createIpRuleCheck({
    load: () => {
      const next = loads[Math.min(calls, loads.length - 1)]!;
      calls += 1;
      return next();
    },
    logger,
    now: () => at,
    cacheMs: 5_000,
  });
  return {
    check,
    logger,
    calls: () => calls,
    advance: (ms: number) => {
      at += ms;
    },
    at: () => at,
  };
};

describe('the IP rule check', () => {
  test('scopes: /v1, /public/v1 and the WebSocket are api; /webhooks is webhooks; admin and the probes are not checked', () => {
    expect(scopeOfPath('/v1/me')).toBe('api');
    expect(scopeOfPath('/v1/ws')).toBe('api');
    expect(scopeOfPath('/public/v1/contact')).toBe('api');
    expect(scopeOfPath('/webhooks/flutterwave')).toBe('webhooks');
    expect(scopeOfPath('/webhooks')).toBe('webhooks');
    expect(scopeOfPath('/admin/v1/me')).toBeNull();
    expect(scopeOfPath('/admin/v1')).toBeNull();
    expect(scopeOfPath('/health')).toBeNull();
    expect(scopeOfPath('/ready')).toBeNull();
    expect(scopeOfPath('/health/worker')).toBeNull();
  });

  test('a rule refuses its own scope and all, never the other scope', async () => {
    const { check } = setup([
      async () => [
        rule('198.51.100.0/24', 'api'),
        rule('203.0.113.0/24', 'webhooks'),
        rule('192.0.2.0/24', 'all'),
      ],
    ]);
    expect(await check.denied('198.51.100.7', 'api')).toBe(true);
    expect(await check.denied('198.51.100.7', 'webhooks')).toBe(false);
    expect(await check.denied('203.0.113.7', 'webhooks')).toBe(true);
    expect(await check.denied('203.0.113.7', 'api')).toBe(false);
    expect(await check.denied('192.0.2.7', 'api')).toBe(true);
    expect(await check.denied('192.0.2.7', 'webhooks')).toBe(true);
    expect(await check.denied('100.64.0.1', 'api')).toBe(false);
    // No address, or one that is not an address: nothing to place it in.
    expect(await check.denied(undefined, 'api')).toBe(false);
    expect(await check.denied('unknown', 'api')).toBe(false);
  });

  test('rule 4: an expired rule stops refusing at once, inside the cache window; a new rule waits for the window', async () => {
    const start = 1_000_000;
    const { check, advance, calls } = setup(
      [
        async () => [rule('198.51.100.0/24', 'api', start + 2_000)],
        async () => [
          rule('198.51.100.0/24', 'api', start + 2_000),
          rule('203.0.113.0/24', 'api', start + 60_000),
        ],
      ],
      start,
    );
    expect(await check.denied('198.51.100.7', 'api')).toBe(true);
    advance(2_000);
    // Expired at the same instant: no reload needed.
    expect(await check.denied('198.51.100.7', 'api')).toBe(false);
    expect(calls()).toBe(1);
    expect(await check.denied('203.0.113.7', 'api')).toBe(false);
    advance(3_000);
    expect(await check.denied('203.0.113.7', 'api')).toBe(true);
    expect(calls()).toBe(2);
  });

  test('ruling c: a failed reload keeps the last snapshot, logged once per streak with its age; recovery is logged', async () => {
    const down = () => Promise.reject(new Error('connection refused'));
    const { check, advance, logger, calls } = setup([
      async () => [rule('198.51.100.0/24', 'api')],
      down,
      down,
      async () => [],
    ]);
    expect(await check.denied('198.51.100.7', 'api')).toBe(true);
    advance(5_000);
    expect(await check.denied('198.51.100.7', 'api')).toBe(true);
    advance(5_000);
    expect(await check.denied('198.51.100.7', 'api')).toBe(true);
    expect(calls()).toBe(3);
    const errors = logger.lines.filter((line) => line.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.fields).toEqual({ snapshot_age_ms: 5_000, error: 'Error' });
    advance(5_000);
    expect(await check.denied('198.51.100.7', 'api')).toBe(false);
    expect(logger.lines.some((line) => line.message === 'ip rules reloaded after failures')).toBe(
      true,
    );
  });

  test('ruling c: with no snapshot yet and the database down, nothing is refused, and it is not retried before the window', async () => {
    const { check, advance, calls, logger } = setup([
      () => Promise.reject(new Error('down')),
      async () => [rule('198.51.100.0/24', 'api')],
    ]);
    expect(await check.denied('198.51.100.7', 'api')).toBe(false);
    expect(await check.denied('198.51.100.7', 'api')).toBe(false);
    expect(calls()).toBe(1);
    expect(logger.lines.find((line) => line.level === 'error')!.fields).toEqual({
      snapshot_age_ms: null,
      error: 'Error',
    });
    advance(5_000);
    expect(await check.denied('198.51.100.7', 'api')).toBe(true);
  });

  test('concurrent requests share one reload; an unparsable rule is skipped', async () => {
    let resolve!: (rules: IpDenyRule[]) => void;
    const { check, calls } = setup([
      () =>
        new Promise<IpDenyRule[]>((r) => {
          resolve = r;
        }),
    ]);
    const asked = [check.denied('198.51.100.7', 'api'), check.denied('198.51.100.8', 'api')];
    resolve([rule('nonsense', 'api'), rule('198.51.100.0/24', 'api')]);
    expect(await Promise.all(asked)).toEqual([true, true]);
    expect(calls()).toBe(1);
  });
});
