import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';
import { useReturnFocus } from '../lib/use-return-focus';

export interface DetailDrawerProps {
  /** Open while the URL carries `?open=<id>`; the caller owns that state. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  /** The record's status badge and other marks, under the title. */
  status?: ReactNode;
  /** An avatar or icon before the title. */
  leading?: ReactNode;
  /** The primary action and links ("Open full page"). */
  actions?: ReactNode;
  /** The overflow menu trigger, next to the close button. */
  menu?: ReactNode;
  /** Accessible name of the close button ("Close panel"). */
  closeLabel: string;
  className?: string;
  'data-testid'?: string;
  children: ReactNode;
}

/**
 * The right-hand detail panel: 480 px on desktop, full screen below 1024 px. `Esc` closes,
 * focus is trapped while it is open and returns to the row that opened it.
 */
export const DetailDrawer = ({
  open,
  onOpenChange,
  title,
  status,
  leading,
  actions,
  menu,
  closeLabel,
  className,
  children,
  ...rest
}: DetailDrawerProps) => {
  const focus = useReturnFocus();
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-scrim" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          {...focus}
          className={cn(
            'fixed inset-0 z-50 flex flex-col bg-raised md:left-auto md:w-[30rem] md:border-l md:border-border-strong md:shadow-sheet',
            className,
          )}
          {...rest}
        >
          <header className="flex flex-col gap-4 border-b p-5">
            <div className="flex items-start gap-3">
              {leading}
              <div className="min-w-0 flex-1">
                <DialogPrimitive.Title className="text-h3 break-words">
                  {title}
                </DialogPrimitive.Title>
                {status ? (
                  <div className="mt-1 flex flex-wrap items-center gap-2">{status}</div>
                ) : null}
              </div>
              {menu}
              <DialogPrimitive.Close
                aria-label={closeLabel}
                className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm text-fg-2 hover:bg-surface hover:text-fg md:size-8"
              >
                <X aria-hidden focusable={false} className="size-5" />
              </DialogPrimitive.Close>
            </div>
            {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto p-5">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
};
