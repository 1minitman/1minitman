import type { ProblemCode } from '@1minitman/contracts';
import { parseAddress } from '../../../platform/ip-rules/match';
import { errorLabel, type Logger } from '../../../platform/logger';
import type { Caller, SignInAlerts, SignInState } from './sign-in-ports';
import type { SessionsEnded } from './sessions';

// Admin sign-in alerts and the answer to them (MOD-01-API-09 (a), [ADM A03] "Login anomaly
// alerts", rules 22 and 23, TRX-121).

export const ALERT_RULES = [
  'new_network',
  'new_country',
  'impossible_travel',
  'repeated_failures',
  'spray',
  'offhours_super_admin',
  'passkey_anomaly',
  'new_trusted_device',
] as const;
export type AlertRule = (typeof ALERT_RULES)[number];

export const ALERT_STATUSES = ['open', 'expected', 'not_me', 'network_blocked'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

/** The two answers built here; `network_blocked` is MOD-17's (an IP-list change by approval). */
export type AlertAnswer = 'expected' | 'not_me';

/** The bell and stream type of a raised alert [SQL `admin_notifications` comment]. */
export const SECURITY_ALERT_EVENT = 'security.alert';

/** An alert as written: who was told, so they can hear it on the stream after the commit. */
export interface RaisedAlert {
  id: string;
  rule: AlertRule;
  adminId: string | null;
  /** The admin concerned (except for spray) and every active holder of `admins.manage`. */
  recipients: string[];
}

/** Tells the recipients' open tabs (`security.alert`); after the commit, never inside it. */
export type AlertRaised = (alert: RaisedAlert) => Promise<void>;

export interface AlertRow {
  id: string;
  rule: AlertRule;
  adminId: string | null;
  ip: string | null;
  ipPrefix: string | null;
  country: string | null;
  city: string | null;
  evidence: Record<string, unknown>;
  status: AlertStatus;
  respondedBy: string | null;
  respondedAt: Date | null;
  incidentId: string | null;
  createdAt: Date;
}

export interface AlertListQuery {
  limit: 25 | 50 | 100;
  cursor?: string;
  sort: 'created_at:desc';
}

export interface AlertListFilter {
  adminId?: string;
  status?: AlertStatus;
  rule?: AlertRule;
}

/** The admin who answers, and under what authority when the alert is another admin's. */
export interface Responder {
  caller: Caller;
  adminId: string;
  sessionId: string;
  /** `admins.manage` when the alert is another admin's; absent for one's own. */
  permissionKey?: string;
  /** Required for "This wasn't me" on another admin's alert (rule 5). */
  reason?: string;
}

export type RespondOutcome =
  | { ok: true; alert: AlertRow; endedSessionIds: string[] }
  | { ok: false; reason: 'not_found' | 'answered' | 'no_admin' | 'lock_setting_missing' };

export interface AlertsRepository {
  /** Raises `repeated_failures` and `spray` as their thresholds say, once per window each. */
  afterFailure(input: { caller: Caller; adminId: string | null }): Promise<RaisedAlert[]>;
  /** `admin.alerts.prefix`: the prefix lengths that make one network for the alerts. */
  alertPrefix(): Promise<{ v4: number; v6: number } | null>;
  /** Raises `new_network`, `new_country` and `offhours_super_admin` for a new session. */
  afterSignIn(input: {
    caller: Caller;
    adminId: string;
    sessionId: string;
    at: Date;
  }): Promise<RaisedAlert[]>;
  find(alertId: string): Promise<AlertRow | null>;
  /** Holds `admins.manage` in global scope now: may read and answer every alert. */
  manages(adminId: string): Promise<boolean>;
  list(
    query: AlertListQuery,
    filter: AlertListFilter,
  ): Promise<{
    items: AlertRow[];
    next_cursor: string | null;
    prev_cursor: string | null;
    has_more: boolean;
  }>;
  respond(input: {
    responder: Responder;
    alertId: string;
    answer: AlertAnswer;
    at: Date;
  }): Promise<RespondOutcome>;
}

export interface SecurityAlertsDeps {
  repository: AlertsRepository;
  state: Pick<SignInState, 'voidPending'>;
  alertRaised?: AlertRaised;
  sessionsEnded?: SessionsEnded;
  logger?: Pick<Logger, 'warn'>;
  now?: () => Date;
}

type Refusal = { ok: false; code: ProblemCode; details?: Record<string, unknown> };

/** `admin.alerts.prefix` as seeded (migration 0014): one network is a /24 or a /48. */
export const DEFAULT_ALERT_PREFIX = { v4: 24, v6: 48 } as const;
/** How long a read of `admin.alerts.prefix` is kept for the alert rules' keys. */
export const PREFIX_TTL_MS = 60_000;

/**
 * The network an address is in, cut to the alerts' prefix as the spray rule cuts it: an
 * IPv4-mapped IPv6 address is its IPv4 address. Not an address: the text itself (or "").
 */
export const networkKey = (ip: string | null, cut: { v4: number; v6: number }): string => {
  const parsed = ip ? parseAddress(ip) : null;
  if (!parsed) return ip ?? '';
  const bits = parsed.family === 4 ? 32 : 128;
  const length = Math.min(Math.max(parsed.family === 4 ? cut.v4 : cut.v6, 0), bits);
  const network = length === 0 ? 0n : parsed.value >> BigInt(bits - length);
  return `${parsed.family}:${network.toString(16)}/${length}`;
};

/**
 * Failed steps' alert rules running at once, across the server (P-0914; the coordinator's ruling
 * on the #886 review, 23 Dec 2026).
 */
export const RUNS_MAX = 8;
/** Keys (admin and address) whose failure waits for its alert rules; past it they are dropped. */
export const PENDING_MAX = 1000;
/** How long drain sleeps between looks when work is queued with nothing running (P-0927). */
export const STRANDED_SLEEP_MS = 10;

/** A queue of work as `drainQueue` sees it: what is running now, and how much waits. */
export interface DrainableQueue {
  running: () => Promise<unknown>[];
  queued: () => number;
}

/**
 * Waits for a queue's work, running or queued, up to `timeoutMs`; returns how much was left when
 * it gave up (0 when it all ended). The deadline is read off the clock on every pass. With nothing
 * running it waits in short sleeps, never on an empty set: queued work with nothing running would
 * never start, and an empty set resolves at once, so the loop would spin and its timer never fire
 * (P-0927). That state is said once, as a count (`onStranded`), so it is seen, not only survived.
 */
export const drainQueue = async (
  queue: DrainableQueue,
  timeoutMs: number,
  onStranded: (count: number) => void,
): Promise<number> => {
  const deadline = Date.now() + timeoutMs;
  let stranded = false;
  for (;;) {
    const running = queue.running();
    const left = running.length + queue.queued();
    if (left === 0) return 0;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return left;
    if (running.length === 0 && !stranded) {
      stranded = true;
      onStranded(queue.queued());
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = new Promise<void>((resolve) => {
      timer = setTimeout(
        resolve,
        running.length > 0 ? remaining : Math.min(remaining, STRANDED_SLEEP_MS),
      );
    });
    try {
      await (running.length > 0 ? Promise.race([Promise.all(running), tick]) : tick);
    } finally {
      clearTimeout(timer);
    }
  }
};

export const createSecurityAlerts = (deps: SecurityAlertsDeps) => {
  const now = deps.now ?? (() => new Date());
  const repo = deps.repository;

  /** The stream is told after the commit; a failure there never undoes the alert. */
  const tell = async (alerts: RaisedAlert[]) => {
    for (const alert of alerts) {
      await deps.alertRaised?.(alert).catch((error: unknown) =>
        deps.logger?.warn('security alert not announced', {
          alert_id: alert.id,
          error: errorLabel(error),
        }),
      );
    }
  };

  /**
   * The rules never stop a sign-in: an alert that cannot be written is logged and the sign-in
   * goes on, since refusing staff over an alert table would lock everyone out.
   */
  const guarded = async (rule: string, work: () => Promise<RaisedAlert[]>) => {
    try {
      await tell(await work());
    } catch (error) {
      deps.logger?.warn('security alert rule failed', { rule, error: errorLabel(error) });
    }
  };

  /**
   * A failed step's rules run off the answer's clock (rule 8; P-0914): awaiting them made a known
   * e-mail answer later than an unknown one, since only an admin's failures are counted and, past
   * the threshold, take an audited transaction with an advisory lock. The answer now waits for
   * neither path's rules.
   *
   * They run keyed by the admin (or "no admin") and the caller's address, one run per key at a
   * time, at most RUNS_MAX keys at once across the server. A failure arriving while its key waits
   * or runs leaves the latest input for that key: the repeated-failure count is re-read by each
   * run, and a failure from one network never replaces another's, so the spray rule sees every
   * network (#886 review). The network is the caller's address cut to `admin.alerts.prefix`, as
   * the spray rule cuts it, so a spray from one network is one key however many addresses it
   * uses (coordinator's ruling, 23 Dec 2026). At most PENDING_MAX keys wait; past that a
   * failure's rules are dropped and counted in a warning that names no admin or address.
   */
  type FailureInput = Parameters<SignInAlerts['afterFailure']>[0];
  /**
   * The prefix, read off the answer's clock and kept PREFIX_TTL_MS: `config.changed` reaches only
   * the replica that made the change, so the time is what reaches every replica. Until the first
   * read, and when the setting is unusable, the seeded default (/24, /48).
   */
  let prefix: { v4: number; v6: number } = DEFAULT_ALERT_PREFIX;
  let prefixReadAt = -Infinity;
  let prefixReading = false;
  const refreshPrefix = () => {
    if (prefixReading || now().getTime() - prefixReadAt < PREFIX_TTL_MS) return;
    prefixReading = true;
    repo
      .alertPrefix()
      .then((value) => {
        prefix = value ?? DEFAULT_ALERT_PREFIX;
        prefixReadAt = now().getTime();
      })
      .catch((error: unknown) =>
        deps.logger?.warn('security alert rule failed', {
          rule: 'alert_prefix',
          error: errorLabel(error),
        }),
      )
      .finally(() => {
        prefixReading = false;
      });
  };
  const pending = new Map<string, FailureInput>();
  const active = new Map<string, Promise<void>>();
  let dropped = 0;
  const reportDropped = () => {
    if (dropped === 0) return;
    deps.logger?.warn('security alert rules dropped', { rule: 'after_failure', count: dropped });
    dropped = 0;
  };
  const pump = () => {
    for (const [key, input] of pending) {
      if (active.size >= RUNS_MAX) return;
      if (active.has(key)) continue;
      pending.delete(key);
      const run = guarded('after_failure', () => repo.afterFailure(input)).finally(() => {
        active.delete(key);
        if (active.size === 0 && pending.size === 0) reportDropped();
        pump();
      });
      active.set(key, run);
    }
  };
  const afterFailure: SignInAlerts['afterFailure'] = (input) => {
    refreshPrefix();
    const key = `${input.adminId ?? 'no_admin'}|${networkKey(input.caller.ip, prefix)}`;
    if (pending.has(key) || pending.size < PENDING_MAX) {
      pending.set(key, input);
      pump();
    } else {
      // The first drop of a burst is said at once; the burst's total once the work is done.
      if (dropped === 0) {
        deps.logger?.warn('security alert rules dropped', { rule: 'after_failure', count: 1 });
      }
      dropped += 1;
    }
    return Promise.resolve();
  };

  /** Waits for the rules still running or queued, for a graceful shutdown (see `drainQueue`). */
  const drain = (timeoutMs: number): Promise<number> =>
    drainQueue(
      { running: () => [...active.values()], queued: () => pending.size },
      timeoutMs,
      (count) => deps.logger?.warn('stranded alert work', { rule: 'after_failure', count }),
    );

  const signInAlerts: SignInAlerts = {
    afterFailure,
    afterSignIn: (input) => guarded('after_sign_in', () => repo.afterSignIn(input)),
  };

  /** Own alerts for everyone; every admin's for a holder of `admins.manage`. */
  const list = async (viewerId: string, query: AlertListQuery, filter: AlertListFilter) => {
    if (await repo.manages(viewerId)) return repo.list(query, filter);
    // Another admin's id from someone who may not see it: an empty page, not a refusal.
    if (filter.adminId && filter.adminId !== viewerId) {
      return { items: [], next_cursor: null, prev_cursor: null, has_more: false };
    }
    return repo.list(query, { ...filter, adminId: viewerId });
  };

  /**
   * Whose alert it is, for the route: its own admin may answer it; anyone else needs
   * `admins.manage`, and the alert is `not_found` to an admin who may not see it.
   */
  const access = async (
    viewerId: string,
    alertId: string,
  ): Promise<{ ok: true; own: boolean } | Refusal> => {
    const alert = await repo.find(alertId);
    if (!alert) return { ok: false, code: 'not_found' };
    if (alert.adminId === viewerId) return { ok: true, own: true };
    if (!(await repo.manages(viewerId))) return { ok: false, code: 'not_found' };
    return { ok: true, own: false };
  };

  /**
   * Rule 23. "Expected" closes the alert. "This wasn't me" locks the admin at once (no
   * approval), requires a new password, ends every session, the answering one included, and
   * opens an incident, all in one transaction; the sign-ins half-way through are voided first.
   */
  const respond = async (
    responder: Responder,
    alertId: string,
    answer: AlertAnswer,
  ): Promise<{ ok: true; alert: AlertRow; endedOwnSession: boolean } | Refusal> => {
    if (answer === 'not_me') {
      const alert = await repo.find(alertId);
      if (!alert) return { ok: false, code: 'not_found' };
      if (alert.adminId) await deps.state.voidPending(alert.adminId);
    }
    const outcome = await repo.respond({ responder, alertId, answer, at: now() });
    if (!outcome.ok) {
      if (outcome.reason === 'not_found') return { ok: false, code: 'not_found' };
      if (outcome.reason === 'lock_setting_missing') {
        return { ok: false, code: 'dependency_unavailable' };
      }
      // Already answered, or a spray alert (no admin to lock) answered "This wasn't me".
      return { ok: false, code: 'illegal_state' };
    }
    if (outcome.endedSessionIds.length > 0 && outcome.alert.adminId) {
      await deps.sessionsEnded?.(outcome.alert.adminId).catch(() => undefined);
    }
    return {
      ok: true,
      alert: outcome.alert,
      endedOwnSession: outcome.endedSessionIds.includes(responder.sessionId),
    };
  };

  return { signInAlerts, drain, list, access, respond };
};

export type SecurityAlerts = ReturnType<typeof createSecurityAlerts>;
