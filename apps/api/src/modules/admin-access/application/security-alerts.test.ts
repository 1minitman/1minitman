import { describe, expect, test } from 'bun:test';
import {
  PENDING_MAX,
  PREFIX_TTL_MS,
  RUNS_MAX,
  STRANDED_SLEEP_MS,
  createSecurityAlerts,
  drainQueue,
  networkKey,
  type AlertRow,
  type AlertsRepository,
  type RaisedAlert,
  type RespondOutcome,
} from './security-alerts';

// The use case's own paths, with a fake repository: what happens when a rule or the stream
// fails, and how each refusal of the repository is answered. The database paths are in
// security-alerts.test.ts at the module root.

const caller = { ip: '192.0.2.1', userAgent: null };
const alert: RaisedAlert = { id: 'a1', rule: 'spray', adminId: null, recipients: ['m1'] };
const row = (over: Partial<AlertRow> = {}): AlertRow => ({
  id: 'a1',
  rule: 'new_country',
  adminId: 'x1',
  ip: null,
  ipPrefix: null,
  country: null,
  city: null,
  evidence: {},
  status: 'open',
  respondedBy: null,
  respondedAt: null,
  incidentId: null,
  createdAt: new Date(0),
  ...over,
});

const fakeRepo = (over: Partial<AlertsRepository> = {}): AlertsRepository => ({
  afterFailure: () => Promise.resolve([alert]),
  alertPrefix: () => Promise.resolve({ v4: 24, v6: 48 }),
  afterSignIn: () => Promise.resolve([]),
  find: () => Promise.resolve(row()),
  manages: () => Promise.resolve(false),
  list: (_q, filter) =>
    Promise.resolve({
      items: [row({ adminId: filter.adminId ?? null })],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    }),
  respond: () => Promise.resolve({ ok: true, alert: row(), endedSessionIds: [] }),
  ...over,
});

const noState = { voidPending: () => Promise.resolve() };

describe('security alerts use case (MOD-01-API-09 (a))', () => {
  test('a rule that throws is logged and the sign-in goes on', async () => {
    const warnings: string[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo({ afterSignIn: () => Promise.reject(new Error('db down')) }),
      state: noState,
      logger: { warn: (message) => warnings.push(message) },
    });
    await alerts.signInAlerts.afterSignIn({
      caller,
      adminId: 'x1',
      sessionId: 's1',
      at: new Date(),
    });
    expect(warnings).toEqual(['security alert rule failed']);
  });

  test('a stream that fails is logged; the alert stands', async () => {
    const warnings: string[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo(),
      state: noState,
      alertRaised: () => Promise.reject(new Error('relay down')),
      logger: { warn: (message) => warnings.push(message) },
    });
    await alerts.signInAlerts.afterFailure({ caller, adminId: null });
    expect(await alerts.drain(1_000)).toBe(0);
    expect(warnings).toEqual(['security alert not announced']);
  });

  test('a failure answers before its rules run, and they finish in the background (rule 8, P-0914)', async () => {
    let release!: () => void;
    let ran = 0;
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        afterFailure: async () => {
          ran += 1;
          await new Promise<void>((resolve) => (release = resolve));
          return [];
        },
      }),
      state: noState,
    });
    // The answer's wait ends with the rules still running.
    await alerts.signInAlerts.afterFailure({ caller, adminId: 'x1' });
    expect(ran).toBe(1);
    expect(await alerts.drain(20)).toBe(1);
    release();
    expect(await alerts.drain(1_000)).toBe(0);
  });

  test('drain answers at its deadline while a run hangs, and a running one is not stranded (P-0927)', async () => {
    let release!: () => void;
    const warnings: string[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        afterFailure: async () => {
          await new Promise<void>((resolve) => (release = resolve));
          return [];
        },
      }),
      state: noState,
      logger: { warn: (message) => warnings.push(message) },
    });
    await alerts.signInAlerts.afterFailure({ caller, adminId: 'x1' });
    // A second failure for the same key waits behind the running one.
    await alerts.signInAlerts.afterFailure({ caller, adminId: 'x1' });
    const started = performance.now();
    expect(await alerts.drain(50)).toBe(2);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(warnings).toEqual([]);
    release();
    // The queued one runs next (the trailing run), and ends when released too.
    expect(await alerts.drain(50)).toBe(1);
    release();
    expect(await alerts.drain(1_000)).toBe(0);
    expect(warnings).toEqual([]);
  });

  test('20 failures at once for one admin run at most one alert transaction at a time, none lost', async () => {
    let running = 0;
    let most = 0;
    let calls = 0;
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        afterFailure: async () => {
          calls += 1;
          running += 1;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 20));
          running -= 1;
          return [];
        },
      }),
      state: noState,
    });
    await Promise.all(
      Array.from({ length: 20 }, () => alerts.signInAlerts.afterFailure({ caller, adminId: 'x1' })),
    );
    expect(await alerts.drain(1_000)).toBe(0);
    // The first, then one more for the 19 that came while it ran, with the latest of them.
    expect(most).toBe(1);
    expect(calls).toBe(2);
    // Once they end, the next failure runs the rules again (they re-read the counts).
    await alerts.signInAlerts.afterFailure({ caller, adminId: 'x1' });
    expect(await alerts.drain(1_000)).toBe(0);
    expect(calls).toBe(3);
  });

  test('another admin, or the unknown e-mails, run beside it; unknown e-mails share one run', async () => {
    let running = 0;
    let most = 0;
    let calls = 0;
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        afterFailure: async () => {
          calls += 1;
          running += 1;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 20));
          running -= 1;
          return [];
        },
      }),
      state: noState,
    });
    await Promise.all([
      alerts.signInAlerts.afterFailure({ caller, adminId: 'x1' }),
      alerts.signInAlerts.afterFailure({ caller, adminId: 'x2' }),
      alerts.signInAlerts.afterFailure({ caller, adminId: null }),
      alerts.signInAlerts.afterFailure({ caller, adminId: null }),
    ]);
    expect(await alerts.drain(1_000)).toBe(0);
    // x1, x2 and the unknown e-mails' first run side by side; the second unknown one after it.
    expect([calls, most]).toEqual([4, 3]);
  });

  test('two networks queued behind a run for one admin are both checked (#886 review)', async () => {
    let release!: () => void;
    const seen: (string | null)[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        afterFailure: async (input) => {
          seen.push(input.caller.ip);
          if (seen.length === 1) await new Promise<void>((resolve) => (release = resolve));
          return [];
        },
      }),
      state: noState,
    });
    const from = (ip: string) => ({ caller: { ...caller, ip }, adminId: 'x1' });
    await alerts.signInAlerts.afterFailure(from('198.51.100.7'));
    // While A's runs: A, then B, then A again (A's latest replaces only A's waiting one).
    await alerts.signInAlerts.afterFailure(from('198.51.100.7'));
    await alerts.signInAlerts.afterFailure(from('203.0.113.9'));
    await alerts.signInAlerts.afterFailure(from('198.51.100.7'));
    release();
    expect(await alerts.drain(1_000)).toBe(0);
    // B is another key, so it runs at once beside A; A's latest waits for A's run to end.
    expect(seen).toEqual(['198.51.100.7', '203.0.113.9', '198.51.100.7']);
  });

  test(`at most ${RUNS_MAX} runs at once across 200 keys, and every key checked`, async () => {
    let running = 0;
    let most = 0;
    const seen = new Set<string>();
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        afterFailure: async (input) => {
          running += 1;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 2));
          seen.add(`${input.adminId}|${input.caller.ip}`);
          running -= 1;
          return [];
        },
      }),
      state: noState,
    });
    await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        alerts.signInAlerts.afterFailure({
          caller: { ...caller, ip: `10.${Math.floor(i / 100)}.${i % 100}.1` },
          adminId: i % 2 === 0 ? 'x1' : null,
        }),
      ),
    );
    expect(await alerts.drain(2_000)).toBe(0);
    expect(most).toBe(RUNS_MAX);
    expect(seen.size).toBe(200);
  });

  test(`past ${PENDING_MAX} waiting keys a failure's rules are dropped, counted, no ids or addresses`, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const warnings: { message: string; fields: Record<string, unknown> | undefined }[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        afterFailure: async () => {
          calls += 1;
          await held;
          return [];
        },
      }),
      state: noState,
      logger: { warn: (message, fields) => warnings.push({ message, fields }) },
    });
    const total = RUNS_MAX + PENDING_MAX + 5;
    for (let i = 0; i < total; i++) {
      await alerts.signInAlerts.afterFailure({
        caller: { ...caller, ip: `10.${Math.floor(i / 250)}.${i % 250}.1` },
        adminId: 'x1',
      });
    }
    // The first drop is said at once.
    expect(warnings).toEqual([
      { message: 'security alert rules dropped', fields: { rule: 'after_failure', count: 1 } },
    ]);
    release();
    expect(await alerts.drain(2_000)).toBe(0);
    expect(calls).toBe(RUNS_MAX + PENDING_MAX);
    // The burst's total once the work is done.
    expect(warnings.at(-1)).toEqual({
      message: 'security alert rules dropped',
      fields: { rule: 'after_failure', count: 5 },
    });
    expect(JSON.stringify(warnings)).not.toContain('10.');
    expect(JSON.stringify(warnings)).not.toContain('x1');
  });

  test('the key is the network as the spray rule cuts it', () => {
    const cut = { v4: 24, v6: 48 };
    expect(networkKey('198.51.100.7', cut)).toBe(networkKey('198.51.100.200', cut));
    expect(networkKey('198.51.100.7', cut)).not.toBe(networkKey('198.51.101.7', cut));
    expect(networkKey('2001:db8:1::1', cut)).toBe(networkKey('2001:db8:1:ffff::abcd', cut));
    expect(networkKey('2001:db8:1::1', cut)).not.toBe(networkKey('2001:db8:2::1', cut));
    // An IPv4-mapped address is its IPv4 address.
    expect(networkKey('::ffff:198.51.100.9', cut)).toBe(networkKey('198.51.100.7', cut));
    expect(networkKey('198.51.100.7', { v4: 32, v6: 128 })).not.toBe(
      networkKey('198.51.100.8', { v4: 32, v6: 128 }),
    );
    expect(networkKey(null, cut)).toBe('');
  });

  test('50 addresses in one /48 are one key: one run, then one for the latest (coordinator)', async () => {
    let release!: () => void;
    const seen: (string | null)[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        afterFailure: async (input) => {
          seen.push(input.caller.ip);
          if (seen.length === 1) await new Promise<void>((resolve) => (release = resolve));
          return [];
        },
      }),
      state: noState,
    });
    // The prefix is read off the clock; let it land before the spray.
    await alerts.signInAlerts.afterFailure({
      caller: { ...caller, ip: '192.0.2.1' },
      adminId: null,
    });
    release();
    expect(await alerts.drain(1_000)).toBe(0);
    seen.length = 0;
    for (let i = 1; i <= 50; i++) {
      await alerts.signInAlerts.afterFailure({
        caller: { ...caller, ip: `2001:db8:7:${i.toString(16)}::1` },
        adminId: null,
      });
    }
    release();
    expect(await alerts.drain(1_000)).toBe(0);
    expect(seen).toEqual(['2001:db8:7:1::1', '2001:db8:7:32::1']);
  });

  test('the prefix is read off the clock, once per PREFIX_TTL_MS', async () => {
    let clock = 0;
    let reads = 0;
    let cut = { v4: 24, v6: 48 };
    const keys: string[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo({
        alertPrefix: () => {
          reads += 1;
          return Promise.resolve(cut);
        },
        afterFailure: (input) => {
          keys.push(input.caller.ip ?? '');
          return Promise.resolve([]);
        },
      }),
      state: noState,
      now: () => new Date(clock),
    });
    const fail = async (ip: string) => {
      await alerts.signInAlerts.afterFailure({ caller: { ...caller, ip }, adminId: null });
      expect(await alerts.drain(1_000)).toBe(0);
    };
    await fail('198.51.100.1');
    await fail('198.51.100.2');
    expect(reads).toBe(1);
    cut = { v4: 32, v6: 128 };
    clock += PREFIX_TTL_MS;
    await fail('198.51.100.3');
    expect(reads).toBe(2);
  });

  test('a viewer without admins.manage sees only their own alerts', async () => {
    const alerts = createSecurityAlerts({ repository: fakeRepo(), state: noState });
    const query = { limit: 25, sort: 'created_at:desc' } as const;
    expect((await alerts.list('me', query, {})).items[0]!.adminId).toBe('me');
    expect((await alerts.list('me', query, { adminId: 'other' })).items).toEqual([]);
  });

  test('each refusal of the repository has its answer', async () => {
    const answer = async (reason: Extract<RespondOutcome, { ok: false }>['reason']) =>
      createSecurityAlerts({
        repository: fakeRepo({ respond: () => Promise.resolve({ ok: false, reason }) }),
        state: noState,
      }).respond({ caller, adminId: 'x1', sessionId: 's1' }, 'a1', 'not_me');
    expect(await answer('not_found')).toEqual({ ok: false, code: 'not_found' });
    expect(await answer('answered')).toEqual({ ok: false, code: 'illegal_state' });
    expect(await answer('no_admin')).toEqual({ ok: false, code: 'illegal_state' });
    expect(await answer('lock_setting_missing')).toEqual({
      ok: false,
      code: 'dependency_unavailable',
    });
    const gone = createSecurityAlerts({
      repository: fakeRepo({ find: () => Promise.resolve(null) }),
      state: noState,
    });
    expect(await gone.respond({ caller, adminId: 'x1', sessionId: 's1' }, 'a1', 'not_me')).toEqual({
      ok: false,
      code: 'not_found',
    });
    expect(await gone.access('x1', 'a1')).toEqual({ ok: false, code: 'not_found' });
  });

  describe('drainQueue (P-0927; the review of PR 899)', () => {
    /** A queue whose work never starts; it throws if polled like a spin, so a spin fails fast. */
    const strandedQueue = (queued: number) => {
      let polls = 0;
      return {
        queue: {
          running: () => {
            polls += 1;
            if (polls > 1_000) throw new Error('drainQueue spun without yielding');
            return [];
          },
          queued: () => queued,
        },
        polls: () => polls,
      };
    };

    test('stranded work: the count by the deadline, said once as a count, not spun', async () => {
      const { queue, polls } = strandedQueue(3);
      const said: number[] = [];
      const started = performance.now();
      expect(await drainQueue(queue, 60, (count) => said.push(count))).toBe(3);
      const took = performance.now() - started;
      expect(took).toBeGreaterThanOrEqual(55);
      expect(took).toBeLessThan(1_000);
      expect(said).toEqual([3]);
      // It slept between looks: about one per STRANDED_SLEEP_MS, never a busy loop.
      expect(polls()).toBeLessThanOrEqual(60 / STRANDED_SLEEP_MS + 3);
    });

    test('running work that ends: 0 at once, nothing said', async () => {
      let release!: () => void;
      const run = new Promise<void>((resolve) => (release = resolve));
      let done = false;
      void run.then(() => (done = true));
      const said: number[] = [];
      const waiting = drainQueue(
        { running: () => (done ? [] : [run]), queued: () => 0 },
        5_000,
        (count) => said.push(count),
      );
      release();
      expect(await waiting).toBe(0);
      expect(said).toEqual([]);
    });

    test('nothing to wait for: 0, nothing said', async () => {
      const said: number[] = [];
      expect(
        await drainQueue({ running: () => [], queued: () => 0 }, 50, (c) => said.push(c)),
      ).toBe(0);
      expect(said).toEqual([]);
    });
  });
});
