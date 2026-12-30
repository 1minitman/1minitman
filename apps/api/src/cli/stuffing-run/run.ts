import {
  planSends,
  startAt,
  windowAt,
  type LimiterPolicy,
  type SendPlan,
  type StuffingThresholds,
} from './plan';

// The credential-stuffing run (P-1268, TRX-1042; MOD-19 J17's first leg): failed password sign-ins
// for synthetic addresses (`@example.invalid`, never an account) from the owner's machine, then
// what `security.detect` made of them, per rule. Everything it touches is passed in, so the tests
// drive it with a fake clock and a local API.

export interface Detection {
  rule: string;
  window_start: string;
  window_end: string;
  /** The rule's counts (attempts, accounts, …); a detection's evidence holds counts only. */
  evidence: Record<string, unknown>;
}

export interface RunDeps {
  /** One sign-in attempt; answers the HTTP status. */
  send(body: { email: string; password: string; device_id: string }): Promise<number>;
  /** `security.detect.credential_stuffing` (null: off) and the `login.ip` policy (null: none). */
  readSettings(): Promise<{ thresholds: StuffingThresholds | null; limiter: LimiterPolicy | null }>;
  /** Detections of every rule written since `since`, counts only. */
  readDetections(since: Date): Promise<Detection[]>;
  now(): Date;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  /** The run's id, in its synthetic addresses; random by default. */
  runId?: string;
}

export type Outcome = 'detected' | 'not_detected' | 'not_expected' | 'not_waited';

export interface RunReport {
  run: string;
  window: { start: string; end: string; minutes: number };
  threshold: number;
  plan: SendPlan;
  sent: number;
  /** Answers by status: 401 is a wrong credential recorded as the rule counts it. */
  statuses: Record<string, number>;
  recorded: number;
  /** Refused by the `login.ip` limiter (429): never recorded, so never counted. */
  refused_by_limiter: number;
  /** Per rule, the detections written during the run. */
  detections: Record<string, Detection[]>;
  outcome: Outcome;
}

export class RunRefused extends Error {}

/** Polling for the detection: the job runs every minute. */
export const POLL_MS = 30_000;
/** How long after the window's end the run still looks: the job's last run inside it. */
export const AFTER_WINDOW_MS = 90_000;

export const runStuffing = async (
  deps: RunDeps,
  options: { pastLimiter: boolean; rate: number; count?: number; wait: boolean },
): Promise<RunReport> => {
  const { thresholds, limiter } = await deps.readSettings();
  if (!thresholds) {
    throw new RunRefused(
      'security.detect.credential_stuffing is off (null or not of its shape) here: set it in the console (A30) first',
    );
  }
  const plan = planSends(thresholds, limiter, options);
  for (const warning of plan.warnings) deps.log(`warning: ${warning}`);

  const begin = startAt(deps.now(), thresholds.window_minutes, plan, options.rate);
  const wait = begin.getTime() - deps.now().getTime();
  if (wait > 0) {
    deps.log(
      `waiting ${Math.ceil(wait / 1000)} s for the next detection window, so every try lands in one`,
    );
    await deps.sleep(wait);
  }
  const started = deps.now();
  const window = windowAt(started, thresholds.window_minutes);
  const run = deps.runId ?? crypto.randomUUID().slice(0, 8);
  deps.log(
    `run ${run}: ${plan.sends} failed sign-ins in batches of ${plan.batchSize}, window ${window.start.toISOString()} to ${window.end.toISOString()}`,
  );

  const statuses: Record<string, number> = {};
  const gap = Math.ceil(1000 / options.rate);
  let sent = 0;
  for (let batch = 0; sent < plan.sends; batch += 1) {
    if (batch > 0) {
      deps.log(`batch ${batch} sent; next in ${plan.spacingSeconds} s (login.ip span)`);
      await deps.sleep(plan.spacingSeconds * 1000);
    }
    for (let i = 0; i < plan.batchSize && sent < plan.sends; i += 1) {
      if (sent > 0 || batch > 0) await deps.sleep(gap);
      const status = await deps.send({
        email: `stuffing-${run}-${sent}@example.invalid`,
        password: crypto.randomUUID(),
        device_id: `stuffing-${run}`,
      });
      statuses[String(status)] = (statuses[String(status)] ?? 0) + 1;
      sent += 1;
    }
  }
  const recorded = statuses['401'] ?? 0;
  const refused = statuses['429'] ?? 0;
  deps.log(`sent ${sent}: ${recorded} recorded (401), ${refused} refused by the limiter (429)`);

  const detections = async () => {
    const byRule: Record<string, Detection[]> = {};
    for (const one of await deps.readDetections(started)) (byRule[one.rule] ??= []).push(one);
    return byRule;
  };
  const expected = recorded >= thresholds.threshold;
  let found: Record<string, Detection[]> = {};
  let outcome: Outcome = 'not_waited';
  if (options.wait) {
    const deadline = window.end.getTime() + AFTER_WINDOW_MS;
    for (;;) {
      found = await detections();
      if (found.credential_stuffing?.length) break;
      if (deps.now().getTime() >= deadline) break;
      deps.log('no credential_stuffing detection yet; looking again in 30 s');
      await deps.sleep(POLL_MS);
    }
    outcome = found.credential_stuffing?.length
      ? 'detected'
      : expected
        ? 'not_detected'
        : 'not_expected';
  }
  return {
    run,
    window: {
      start: window.start.toISOString(),
      end: window.end.toISOString(),
      minutes: thresholds.window_minutes,
    },
    threshold: thresholds.threshold,
    plan,
    sent,
    statuses,
    recorded,
    refused_by_limiter: refused,
    detections: found,
    outcome,
  };
};

/** The report as text: the counts, then each rule's detections (counts only). */
export const formatReport = (report: RunReport): string => {
  const lines = [
    `credential-stuffing run ${report.run}: ${report.outcome}`,
    `window ${report.window.start} to ${report.window.end} (${report.window.minutes} min), threshold ${report.threshold}`,
    `sent ${report.sent}; answers ${Object.entries(report.statuses)
      .map(([status, n]) => `${status}: ${n}`)
      .join(', ')}`,
    `recorded (counted by the rules): ${report.recorded}; refused by login.ip (not counted): ${report.refused_by_limiter}`,
    'detections during the run, per rule:',
  ];
  const rules = Object.keys(report.detections);
  if (rules.length === 0) lines.push('  none');
  for (const rule of rules) {
    for (const one of report.detections[rule]!) {
      lines.push(
        `  ${rule}  ${one.window_start} to ${one.window_end}  ${JSON.stringify(one.evidence)}`,
      );
    }
  }
  return lines.join('\n');
};
