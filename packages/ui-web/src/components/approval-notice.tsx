import { Hourglass } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export interface ApprovalNoticeProps {
  /** "Sent for approval", or what is waiting ("Ban waiting for approval"). */
  title: ReactNode;
  /** The short approval id, shown in monospace ("…a91c"). */
  approvalId: string;
  /** Label before the id ("ID"). */
  idLabel: string;
  /** When the request lapses, as a sentence part ("Expires in 72 h"). */
  expires: ReactNode;
  /** The "View request" link. */
  action: ReactNode;
  className?: string;
}

/** The inline banner shown after an approval-gated action (admin spec A01). */
export const ApprovalNotice = ({
  title,
  approvalId,
  idLabel,
  expires,
  action,
  className,
}: ApprovalNoticeProps) => (
  <div
    role="status"
    className={cn(
      'flex flex-wrap items-center gap-x-3 gap-y-1 rounded-sm border border-border-strong px-4 py-3 text-body-sm font-bold',
      className,
    )}
  >
    <Hourglass aria-hidden focusable={false} className="size-5 shrink-0" />
    <p className="min-w-0 flex-1">
      {title} · {idLabel} <span className="font-code font-medium">{approvalId}</span> · {expires}
    </p>
    {action}
  </div>
);
