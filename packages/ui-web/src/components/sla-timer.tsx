import { CircleAlert, Clock, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cn } from '../lib/cn';

export type SlaState = 'on-track' | 'due-soon' | 'overdue';

/** The default "due soon" window of admin spec A01: two hours. */
export const SLA_DUE_SOON_MS = 2 * 60 * 60 * 1000;
const TICK_MS = 30_000;

export interface SlaTimerProps {
  /** `sla_due_at` from the API. */
  dueAt: Date;
  /**
   * Builds the words from the catalogue: "Due in 1 h 40 m", "Overdue by 25 m". `minutes` is
   * the whole minutes to (or past) the due time, never negative.
   */
  formatLabel: (state: SlaState, minutes: number) => string;
  /** At or under this much time left, the timer warns. */
  dueSoonMs?: number;
  /** The clock, injectable for tests. */
  now?: () => Date;
  className?: string;
}

/** Pure: which state a due time is in, and how many whole minutes away. */
export const slaStatus = (dueAt: Date, now: Date, dueSoonMs = SLA_DUE_SOON_MS) => {
  const remaining = dueAt.getTime() - now.getTime();
  const state: SlaState =
    remaining < 0 ? 'overdue' : remaining <= dueSoonMs ? 'due-soon' : 'on-track';
  return { state, minutes: Math.floor(Math.abs(remaining) / 60_000) };
};

const LOOK = {
  'on-track': { Icon: Clock, icon: 'text-fg-2' },
  'due-soon': { Icon: TriangleAlert, icon: 'text-warning' },
  overdue: { Icon: CircleAlert, icon: 'text-error' },
} as const;

/**
 * Countdown to an SLA due time. The text is always present and the state has its own icon,
 * so nothing depends on colour. It re-reads the clock every 30 s, not every second, and is
 * not a live region: a ticking announcement would drown out everything else.
 */
export const SlaTimer = ({
  dueAt,
  formatLabel,
  dueSoonMs = SLA_DUE_SOON_MS,
  now = () => new Date(),
  className,
}: SlaTimerProps) => {
  const [current, setCurrent] = useState(now);
  useEffect(() => {
    const timer = setInterval(() => setCurrent(now()), TICK_MS);
    return () => clearInterval(timer);
    // The clock function is stable for the life of the timer; re-subscribing each render
    // would restart the interval.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { state, minutes } = slaStatus(dueAt, current, dueSoonMs);
  const { Icon, icon } = LOOK[state];
  return (
    <span
      data-state={state}
      className={cn(
        'inline-flex items-center gap-2 text-body-sm font-bold tabular-nums',
        className,
      )}
    >
      <Icon aria-hidden focusable={false} className={cn('size-4 shrink-0', icon)} />
      <time dateTime={dueAt.toISOString()}>{formatLabel(state, minutes)}</time>
    </span>
  );
};
