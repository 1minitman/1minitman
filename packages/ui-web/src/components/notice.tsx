import { CircleAlert, CircleCheck, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export type NoticeTone = 'neutral' | 'info' | 'success' | 'warning' | 'error';

export interface NoticeProps {
  tone?: NoticeTone;
  /** The short statement of what happened. */
  title: ReactNode;
  /** What it means and what to do. */
  children?: ReactNode;
  /** A link or button on the right. */
  action?: ReactNode;
  /** Replace the default icon for the tone. */
  icon?: LucideIcon;
  /**
   * Set when the notice appears or changes as a status message (a result, a conflict, going
   * offline), so it is announced politely. Off by default: fixed page text is not a live
   * region. An error is always announced.
   */
  live?: boolean;
  className?: string;
}

const TONE: Record<NoticeTone, { border: string; icon: string; Icon: LucideIcon }> = {
  neutral: { border: 'border-border-strong', icon: 'text-fg', Icon: Info },
  info: { border: 'border-info', icon: 'text-info', Icon: Info },
  success: { border: 'border-success', icon: 'text-success', Icon: CircleCheck },
  warning: { border: 'border-warning', icon: 'text-warning', Icon: TriangleAlert },
  error: { border: 'border-error', icon: 'text-error', Icon: CircleAlert },
};

/**
 * An inline message: offline, no access, failed load, and the like. An error is announced at
 * once (`alert`). Another tone is announced politely (`status`) only when `live` is set
 * (P-1080 (TRX-856)): a notice that is part of the page is read with the page, not on top of
 * the heading the route change has focused. The colour sits on the border and icon only; the
 * words stay in the text colour.
 */
export const Notice = ({
  tone = 'neutral',
  title,
  children,
  action,
  icon,
  live = false,
  className,
}: NoticeProps) => {
  const { border, icon: iconClass, Icon } = TONE[tone];
  const Mark = icon ?? Icon;
  return (
    <div
      role={tone === 'error' ? 'alert' : live ? 'status' : undefined}
      className={cn('flex items-start gap-3 rounded-sm border p-3 text-body-sm', border, className)}
    >
      <Mark aria-hidden focusable={false} className={cn('mt-0.5 size-5 shrink-0', iconClass)} />
      <div className="min-w-0 flex-1">
        <p className="font-bold">{title}</p>
        {children ? <div className="text-fg-2">{children}</div> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
};
