import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';
import { useReturnFocus } from '../lib/use-return-focus';

export interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Names the sheet for screen readers ("Main menu"). */
  title: string;
  /** Shown beside the close button (a brand mark, a heading). */
  header?: ReactNode;
  closeLabel: string;
  className?: string;
  'data-testid'?: string;
  children: ReactNode;
}

/**
 * A modal panel from the left edge (the console's navigation below 1024 px, admin spec
 * section 1.7). Traps focus, closes on Esc and on a press outside, and gives focus back.
 */
export const Sheet = ({
  open,
  onOpenChange,
  title,
  header,
  closeLabel,
  className,
  children,
  ...rest
}: SheetProps) => {
  const focus = useReturnFocus();
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-scrim" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          {...focus}
          className={cn(
            'fixed inset-y-0 left-0 z-50 flex w-79 max-w-[calc(100vw-3rem)] flex-col border-r border-border-strong bg-raised shadow-sheet',
            className,
          )}
          {...rest}
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          <div className="flex h-14 shrink-0 items-center gap-2 border-b pr-1 pl-4">
            <div className="min-w-0 flex-1">{header}</div>
            <DialogPrimitive.Close
              aria-label={closeLabel}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-fg-2 hover:bg-surface hover:text-fg"
            >
              <X aria-hidden focusable={false} className="size-5" />
            </DialogPrimitive.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
};
