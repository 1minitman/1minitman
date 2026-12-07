import { useRef } from 'react';

/**
 * Gives focus back to whatever had it when a dialog or drawer opened (admin spec section
 * 1.9). The primitive only does this for its own trigger element; console dialogs are opened
 * from state (a row, a URL parameter), so there is no trigger. Spread `onOpenAutoFocus` and
 * `onCloseAutoFocus` on the dialog content.
 */
export const useReturnFocus = (onOpenAutoFocus?: (event: Event) => void) => {
  const opener = useRef<HTMLElement | null>(null);
  return {
    // Fires just before the dialog moves focus into itself, so the opener still has it.
    onOpenAutoFocus: (event: Event) => {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      onOpenAutoFocus?.(event);
    },
    onCloseAutoFocus: (event: Event) => {
      const target = opener.current;
      if (target?.isConnected) {
        event.preventDefault();
        target.focus();
      }
    },
  };
};
