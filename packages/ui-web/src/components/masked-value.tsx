import { Eye, Lock } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';
import { Button } from './button';
import { StatusBadge } from './status-badge';

export interface MaskedValueProps {
  /** The masked form from the API ("+234 ••• ••• 4471"). */
  masked: string;
  /** The full value, present only while a reveal is live. */
  revealed?: string;
  /** Whether this admin holds the permission to reveal. The API decides; this only hides the button. */
  canReveal: boolean;
  /** Starts the reveal flow (reason, then step-up). The flow itself is the caller's. */
  onReveal?: () => void;
  labels: {
    /** "Reveal" */
    reveal: string;
    /** Accessible name of the button in context ("Reveal phone number"). */
    revealInContext: string;
    /** Shown while revealed: "Revealed · reason logged", with the time left if known. */
    revealedNote: ReactNode;
    /** Shown instead of the button when the admin lacks the permission. */
    noPermission: string;
  };
  className?: string;
}

/**
 * A private value shown masked. This is the frame only (MOD-00): the reveal itself (reason,
 * step-up, the audit event and the five-minute window) arrives with MOD-05.
 */
export const MaskedValue = ({
  masked,
  revealed,
  canReveal,
  onReveal,
  labels,
  className,
}: MaskedValueProps) => (
  <span className={cn('inline-flex flex-wrap items-center gap-2', className)}>
    <span className="font-code text-body-sm font-medium" data-revealed={revealed !== undefined}>
      {revealed ?? masked}
    </span>
    {revealed !== undefined ? (
      <StatusBadge form="soft">{labels.revealedNote}</StatusBadge>
    ) : canReveal ? (
      <Button
        variant="secondary"
        size="compact"
        onClick={onReveal}
        aria-label={labels.revealInContext}
      >
        <Eye aria-hidden focusable={false} className="size-4" />
        {labels.reveal}
      </Button>
    ) : (
      <span className="inline-flex items-center gap-1 text-body-sm text-fg-2">
        <Lock aria-hidden focusable={false} className="size-4" />
        {labels.noPermission}
      </span>
    )}
  </span>
);
