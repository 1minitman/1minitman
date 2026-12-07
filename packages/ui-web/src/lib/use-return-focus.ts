import { useRef } from 'react';

const focusFallback = () => {
  const main = document.querySelector<HTMLElement>('main');
  if (!main) return false;
  // The page's main region takes focus without joining the tab order.
  if (!main.hasAttribute('tabindex')) main.tabIndex = -1;
  main.focus();
  return true;
};

/**
 * Gives focus back to whatever had it when a dialog or drawer opened (admin spec section
 * 1.9). The primitive only does this for its own trigger element; console dialogs are opened
 * from state (a row, a URL parameter), so there is no trigger. When the opener is gone by the
 * time the dialog closes (a menu item, a row the action removed), focus goes to the page's
 * `<main>` so it is never dropped on `<body>`. Spread both handlers on the dialog content.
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
      } else if (focusFallback()) {
        event.preventDefault();
      }
    },
  };
};
