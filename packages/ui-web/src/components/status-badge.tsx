import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export type StatusTone = 'neutral' | 'success' | 'warning' | 'error' | 'info';
/** The shape of a neutral state: one per state family, so states differ without colour. */
export type StatusForm = 'solid' | 'outline' | 'dashed' | 'soft';

export interface StatusBadgeProps {
  /** Signal colour, only for states that need attention; always with an icon and the text. */
  tone?: StatusTone;
  /** Shape for neutral states: solid (open), outline (in hand), dashed (pending), soft (closed). */
  form?: StatusForm;
  className?: string;
  children: ReactNode;
}

const FORM: Record<StatusForm, string> = {
  solid: 'border-fg bg-inverse-bg text-inverse-fg',
  outline: 'border-fg text-fg',
  dashed: 'border-dashed border-border-strong text-fg',
  soft: 'border-border bg-sunken text-fg',
};

const TONE = {
  success: { className: 'border-success text-success', Icon: CircleCheck },
  warning: { className: 'border-warning text-warning', Icon: TriangleAlert },
  error: { className: 'border-error text-error', Icon: CircleAlert },
  info: { className: 'border-info text-info', Icon: Info },
} as const;

/**
 * A state label. Colour is never the only signal: the text always says the state, neutral
 * states differ by shape, and a signal colour always comes with an icon (admin spec A01).
 */
export const StatusBadge = ({
  tone = 'neutral',
  form = 'outline',
  className,
  children,
}: StatusBadgeProps) => {
  const signal = tone === 'neutral' ? undefined : TONE[tone];
  return (
    <span
      className={cn(
        'inline-flex min-h-6 items-center gap-1 rounded-sm border px-2 text-caption font-bold whitespace-nowrap',
        signal ? signal.className : FORM[form],
        className,
      )}
    >
      {signal ? <signal.Icon aria-hidden focusable={false} className="size-4" /> : null}
      <span className={signal ? 'text-fg' : undefined}>{children}</span>
    </span>
  );
};
