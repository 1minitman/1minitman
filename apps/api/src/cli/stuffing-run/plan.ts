// How the credential-stuffing run sends (P-1268, TRX-1042). `security.detect` counts failed
// password sign-ins per network within one window aligned to the rule's length; the `login.ip`
// limiter refuses past its allowance before the attempt is recorded, so a refused try is never
// counted. By default the run stays under the limiter: batches of the allowance less a margin,
// one per limiter span, all inside one detection window, and it says so when the threshold
// cannot be reached that way. With `--past-limiter` it sends the whole count at once and the
// limiter's refusals are reported apart: they are not detections.

export interface StuffingThresholds {
  window_minutes: number;
  threshold: number;
}

export interface LimiterPolicy {
  max: number;
  windowSeconds: number;
}

export interface SendPlan {
  /** How many sign-ins to send. */
  sends: number;
  /** Sends per batch; batches are `spacingSeconds` apart. */
  batchSize: number;
  spacingSeconds: number;
  /** The seconds the sending takes from its first request to its last batch's start. */
  durationSeconds: number;
  /** Whether the sends can reach the threshold within one window. */
  reachable: boolean;
  warnings: string[];
}

/** The tries a run sends past the threshold, so traffic lost on the way does not leave it short. */
export const THRESHOLD_MARGIN = 2;
/** The limiter allowance a batch leaves for the owner's other traffic from the same address. */
export const LIMITER_MARGIN = 2;
/** Seconds between batches beyond the limiter span, and kept free at the window's end. */
export const SLACK_SECONDS = 5;
export const WINDOW_END_SLACK_SECONDS = 30;

/** The plan for a threshold and a limiter (null: no `login.ip` policy, nothing to stay under). */
export const planSends = (
  thresholds: StuffingThresholds,
  limiter: LimiterPolicy | null,
  options: { pastLimiter: boolean; count?: number },
): SendPlan => {
  const wanted = options.count ?? thresholds.threshold + THRESHOLD_MARGIN;
  const warnings: string[] = [];
  if (wanted < thresholds.threshold) {
    warnings.push(
      `--count ${wanted} is below the threshold ${thresholds.threshold}: no detection is expected`,
    );
  }
  const windowSeconds = thresholds.window_minutes * 60;
  if (!limiter || options.pastLimiter) {
    return {
      sends: wanted,
      batchSize: wanted,
      spacingSeconds: 0,
      durationSeconds: 0,
      reachable: wanted >= thresholds.threshold,
      warnings: [
        ...warnings,
        ...(limiter
          ? [
              `--past-limiter: login.ip allows ${limiter.max} per ${limiter.windowSeconds} s; tries past it are refused (429) and not counted`,
            ]
          : []),
      ],
    };
  }
  const batchSize = Math.max(1, limiter.max - LIMITER_MARGIN);
  const spacingSeconds = limiter.windowSeconds + SLACK_SECONDS;
  const batches = Math.max(
    1,
    Math.floor((windowSeconds - WINDOW_END_SLACK_SECONDS) / spacingSeconds) + 1,
  );
  const capacity = batches * batchSize;
  const sends = Math.min(wanted, capacity);
  const reachable = sends >= thresholds.threshold;
  if (!reachable) {
    warnings.push(
      `the threshold ${thresholds.threshold} cannot be reached under login.ip (${limiter.max} per ${limiter.windowSeconds} s) ` +
        `within a ${thresholds.window_minutes}-minute window: at most ${capacity}. Sending ${sends}; ` +
        'no detection is expected. Lower the threshold for the run, or pass --past-limiter to see the limiter refuse',
    );
  }
  const used = Math.ceil(sends / batchSize);
  return {
    sends,
    batchSize,
    spacingSeconds,
    durationSeconds: (used - 1) * spacingSeconds,
    reachable,
    warnings,
  };
};

/** The detection window holding `now`, aligned as the job aligns it. */
export const windowAt = (now: Date, minutes: number) => {
  const length = minutes * 60_000;
  const start = Math.floor(now.getTime() / length) * length;
  return { start: new Date(start), end: new Date(start + length) };
};

/**
 * When to start sending: now, if the plan fits in what is left of the current window (with
 * slack); else at the next window's start. Sends straddling two windows would be split in two.
 */
export const startAt = (now: Date, minutes: number, plan: SendPlan, rate: number): Date => {
  const window = windowAt(now, minutes);
  const sendingSeconds =
    plan.durationSeconds + Math.ceil(Math.min(plan.batchSize, plan.sends) / rate);
  const left = (window.end.getTime() - now.getTime()) / 1000;
  return left >= sendingSeconds + WINDOW_END_SLACK_SECONDS ? now : window.end;
};
