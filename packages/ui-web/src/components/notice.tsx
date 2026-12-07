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
 * once (`alert`); every other tone politely (`status`). The colour sits on the border and
 * icon only; the words stay in the text colour.
 */
export const Notice = ({
  tone = 'neutral',
  title,
  children,
  action,
  icon,
  className,
}: NoticeProps) => {
  const { border, icon: iconClass, Icon } = TONE[tone];
  const Mark = icon ?? Icon;
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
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
