import { ArrowDown, ArrowUp, Minus } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export interface StatTileProps {
  label: string;
  /** The value, already formatted ("40,880", "$1,946"). */
  value: string;
  /** Change against the previous period, in words as well as an arrow. */
  comparison?: {
    direction: 'up' | 'down' | 'flat';
    /** Signed value ("+6.2%"). */
    value: string;
    /** "vs previous 7 days" */
    period: string;
  };
  /** Recent values, oldest first, drawn as a small line. Decorative: the numbers are in the records. */
  sparkline?: number[];
  /** When the value was computed ("As of 21:00 WAT"). */
  asOf: string;
  /**
   * Wraps the tile in the link to the records behind the number. Required: a tile never
   * shows a value without its source (admin spec A01).
   */
  renderLink: (props: { className: string; children: ReactNode }) => ReactNode;
  /** "View records" */
  linkLabel: string;
  className?: string;
}

const ARROW = { up: ArrowUp, down: ArrowDown, flat: Minus } as const;

const sparklinePoints = (values: number[], width: number, height: number) => {
  const min = Math.min(...values);
  const span = Math.max(...values) - min || 1;
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  return values
    .map(
      (value, index) =>
        `${(index * step).toFixed(1)},${(height - ((value - min) / span) * height).toFixed(1)}`,
    )
    .join(' ');
};

export const StatTile = ({
  label,
  value,
  comparison,
  sparkline,
  asOf,
  renderLink,
  linkLabel,
  className,
}: StatTileProps) => {
  const Arrow = comparison ? ARROW[comparison.direction] : undefined;
  return renderLink({
    className: cn(
      'flex flex-col gap-1 rounded-sm border border-border-strong p-4 text-fg no-underline hover:bg-surface',
      className,
    ),
    children: (
      <>
        {/* The link is named by its own text, read in this order: label, value, change, time. */}
        <span className="text-label text-fg-2 uppercase">{label}</span>{' '}
        <span className="text-h1 tabular-nums">{value}</span>{' '}
        {comparison && Arrow ? (
          <span className="flex items-center gap-1 text-body-sm font-bold">
            <Arrow aria-hidden focusable={false} className="size-4" />
            {comparison.value} <span className="font-semibold text-fg-2">{comparison.period}</span>
          </span>
        ) : null}{' '}
        {sparkline && sparkline.length > 1 ? (
          <svg
            aria-hidden
            focusable={false}
            viewBox="0 0 140 28"
            className="h-7 w-full text-fg"
            preserveAspectRatio="none"
          >
            <polyline
              points={sparklinePoints(sparkline, 140, 26)}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
              transform="translate(0 1)"
            />
          </svg>
        ) : null}
        <span className="text-body-sm text-fg-2">
          {asOf} · {linkLabel}
        </span>
      </>
    ),
  });
};
