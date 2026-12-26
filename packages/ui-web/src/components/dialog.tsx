import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '../lib/cn';
import { useReturnFocus } from '../lib/use-return-focus';

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The programmatic and visible title. */
  title: ReactNode;
  /** Read out with the title when the dialog opens. */
  description?: ReactNode;
  /** `alertdialog` for a confirmation that interrupts; `dialog` otherwise. */
  role?: 'dialog' | 'alertdialog';
  /** Accessible name of the close button ("Close"). Omit to leave only the footer actions. */
  closeLabel?: string;
  /** Runs when the dialog opens: call `event.preventDefault()` and focus your own element. */
  onOpenAutoFocus?: ComponentProps<typeof DialogPrimitive.Content>['onOpenAutoFocus'];
  /** A destructive confirmation does not close on an outside click: the choice must be explicit. */
  dismissOnOutsideClick?: boolean;
  /** Keeps the title for screen readers only, for a dialog whose content names itself. */
  hideTitle?: boolean;
  /** The actions row. */
  footer?: ReactNode;
  className?: string;
  'data-testid'?: string;
  children?: ReactNode;
}

/**
 * The modal dialog every console dialog is built on: traps focus, restores it on close,
 * `Esc` closes, and the title is announced (admin spec section 1.9). Below 600 px it fills
 * the width with a 16 px gutter.
 */
export const Dialog = ({
  open,
  onOpenChange,
  title,
  description,
  role = 'dialog',
  closeLabel,
  onOpenAutoFocus,
  dismissOnOutsideClick = true,
  hideTitle = false,
  footer,
  className,
  children,
  ...rest
}: DialogProps) => {
  const focus = useReturnFocus(onOpenAutoFocus);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-scrim" />
        <DialogPrimitive.Content
          role={role}
          {...focus}
          onInteractOutside={dismissOnOutsideClick ? undefined : (event) => event.preventDefault()}
          // Radix warns when no description is given; an undefined value opts out explicitly.
          {...(description ? {} : { 'aria-describedby': undefined })}
          // P-1080 (TRX-856): `border-strong`, as `border` matches `raised` in the dark theme.
          className={cn(
            'fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-sm border border-border-strong bg-raised p-6 shadow-sheet',
            className,
          )}
          {...rest}
        >
          {hideTitle ? (
            <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          ) : (
            <div className="flex items-start gap-3">
              <DialogPrimitive.Title className="min-w-0 flex-1 text-h3">
                {title}
              </DialogPrimitive.Title>
              {closeLabel ? (
                <DialogPrimitive.Close
                  aria-label={closeLabel}
                  className="-mt-1 -mr-2 inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-fg-2 hover:bg-surface hover:text-fg"
                >
                  <X aria-hidden focusable={false} className="size-5" />
                </DialogPrimitive.Close>
              ) : null}
            </div>
          )}
          {description ? (
            <DialogPrimitive.Description className="text-body">
              {description}
            </DialogPrimitive.Description>
          ) : null}
          {children}
          {footer ? <div className="flex flex-wrap justify-end gap-2">{footer}</div> : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
};
