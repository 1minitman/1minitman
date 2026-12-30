import { describe, expect, test } from 'bun:test';
import { formatReport, runStuffing, RunRefused, type Detection, type RunDeps } from './run';

// The credential-stuffing run's flow (P-1268, TRX-1042) on a fake clock: what it sends, what it
// counts as recorded or refused, and what it reports per rule.

const harness = (options: {
  thresholds?: { window_minutes: number; threshold: number } | null;
  answer?: (n: number) => number;
  detectAfter?: number;
  startAt?: string;
}) => {
  let clock = new Date(options.startAt ?? '2026-12-30T10:01:00Z').getTime();
  const bodies: { email: string; password: string; device_id: string }[] = [];
  const lines: string[] = [];
  let polls = 0;
  const detection: Detection = {
    rule: 'credential_stuffing',
    window_start: '2026-12-30T10:00:00.000Z',
    window_end: '2026-12-30T10:15:00.000Z',
    evidence: { attempts: 22, accounts: 22 },
  };
  const deps: RunDeps = {
    send: (body) => {
      bodies.push(body);
      return Promise.resolve(options.answer?.(bodies.length) ?? 401);
    },
    readSettings: () =>
      Promise.resolve({
        thresholds:
          options.thresholds === undefined
            ? { window_minutes: 15, threshold: 20 }
            : options.thresholds,
        limiter: { max: 50, windowSeconds: 900 },
      }),
    readDetections: () => {
      polls += 1;
      return Promise.resolve(
        options.detectAfter !== undefined && polls > options.detectAfter ? [detection] : [],
      );
    },
    now: () => new Date(clock),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    log: (line) => lines.push(line),
    runId: 'abc123',
  };
  return { deps, bodies, lines, polls: () => polls };
};

const defaults = { pastLimiter: false, rate: 2, wait: true };

describe('stuffing run', () => {
  test('with the rule off, it refuses before sending', async () => {
    const h = harness({ thresholds: null });
    await expect(runStuffing(h.deps, defaults)).rejects.toBeInstanceOf(RunRefused);
    expect(h.bodies).toHaveLength(0);
  });

  test('sends synthetic addresses only, then reports the detection once the job writes it', async () => {
    const h = harness({ detectAfter: 1 });
    const report = await runStuffing(h.deps, defaults);
    expect(h.bodies).toHaveLength(22);
    for (const body of h.bodies) {
      expect(body.email).toMatch(/^stuffing-abc123-\d+@example\.invalid$/);
      expect(body.device_id).toBe('stuffing-abc123');
    }
    expect(new Set(h.bodies.map((b) => b.password)).size).toBe(22);
    expect(report).toMatchObject({
      run: 'abc123',
      window: { start: '2026-12-30T10:00:00.000Z', end: '2026-12-30T10:15:00.000Z', minutes: 15 },
      sent: 22,
      statuses: { '401': 22 },
      recorded: 22,
      refused_by_limiter: 0,
      outcome: 'detected',
    });
    expect(report.detections.credential_stuffing).toHaveLength(1);
    expect(h.polls()).toBe(2);
    expect(formatReport(report)).toContain('credential_stuffing  2026-12-30T10:00:00.000Z');
  });

  test('late in a window, it waits for the next one so every try lands in one', async () => {
    const h = harness({ startAt: '2026-12-30T10:14:30Z', detectAfter: 0 });
    const report = await runStuffing(h.deps, defaults);
    expect(report.window.start).toBe('2026-12-30T10:15:00.000Z');
    expect(h.lines[0]).toMatch(/^waiting 30 s/);
  });

  test('past the limiter: the 429s are reported apart, and only the recorded count can fire', async () => {
    const h = harness({
      thresholds: { window_minutes: 15, threshold: 60 },
      answer: (n) => (n > 50 ? 429 : 401),
    });
    const report = await runStuffing(h.deps, { ...defaults, pastLimiter: true });
    expect(report).toMatchObject({
      sent: 62,
      statuses: { '401': 50, '429': 12 },
      recorded: 50,
      refused_by_limiter: 12,
      outcome: 'not_expected',
    });
    expect(formatReport(report)).toContain('refused by login.ip (not counted): 12');
  });

  test('expected and never detected is not_detected, after the window and its last job runs', async () => {
    const h = harness({});
    const report = await runStuffing(h.deps, defaults);
    expect(report.outcome).toBe('not_detected');
    expect(h.deps.now().getTime()).toBeGreaterThanOrEqual(
      new Date('2026-12-30T10:16:30Z').getTime(),
    );
  });

  test('an unreachable threshold warns and is not_expected; --no-wait does not look', async () => {
    const h = harness({ thresholds: { window_minutes: 15, threshold: 100 } });
    const report = await runStuffing(h.deps, defaults);
    expect(report).toMatchObject({ sent: 48, outcome: 'not_expected' });
    expect(h.lines[0]).toContain('warning: the threshold 100 cannot be reached');
    const quick = harness({});
    expect((await runStuffing(quick.deps, { ...defaults, wait: false })).outcome).toBe(
      'not_waited',
    );
    expect(quick.polls()).toBe(0);
  });
});
