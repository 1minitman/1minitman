import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export interface TimelineEvent {
  id: string;
  icon?: LucideIcon;
  /** What happened. Pass a link when the event has a record to open. */
  title: ReactNode;
  /** Who did it. */
  actor?: ReactNode;
  /** When, already formatted for the console time zone. */
  time: ReactNode;
  /** Machine-readable time for `<time dateTime>`. */
  dateTime?: string;
}

export interface TimelineProps {
  events: TimelineEvent[];
  /** Accessible name of the list ("Account history"). */
  label: string;
  className?: string;
}

/** Events in time order, newest first as given by the caller. */
export const Timeline = ({ events, label, className }: TimelineProps) => (
  <ol aria-label={label} className={cn('flex flex-col', className)}>
    {events.map((event, index) => (
      <li key={event.id} className="relative flex gap-3 pb-4 last:pb-0">
        {index < events.length - 1 ? (
          <span
            aria-hidden
            className="absolute top-8 bottom-0 left-4 w-px -translate-x-1/2 bg-border"
          />
        ) : null}
        <span
          aria-hidden
          className="flex size-8 shrink-0 items-center justify-center rounded-full border bg-bg text-fg-2"
        >
          {event.icon ? <event.icon focusable={false} className="size-4" /> : null}
        </span>
        <div className="min-w-0 pt-1">
          <p className="text-body-sm font-bold">{event.title}</p>
          <p className="text-body-sm text-fg-2">
            {event.actor ? <>{event.actor} · </> : null}
            <time dateTime={event.dateTime}>{event.time}</time>
          </p>
        </div>
      </li>
    ))}
  </ol>
);
