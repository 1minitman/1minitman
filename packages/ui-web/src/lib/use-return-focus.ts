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
 * The element to give focus back to, or null when there is none worth returning to. P-1079
 * (TRX-855): when the control that opened a dialog was removed just before it opened (a menu
 * item that closes its list first), the browser reports `<body>` as focused; that is not an
 * opener, so the fallback below is used instead.
 */
const openerOf = (element: Element | null) =>
  element instanceof HTMLElement &&
  element !== document.body &&
  element !== document.documentElement
    ? element
    : null;

/** How long a returned focus is watched for its element being removed. */
const WATCH_MS = 30_000;

/**
 * P-1079 (TRX-855): the opener can still be there when the dialog closes and be removed just
 * after, when the page reads the changed data again (the row of a method just removed). If it
 * is removed while it still has focus, focus moves to the fallback rather than to `<body>`. The
 * watch ends when focus moves on, the element goes, or after `WATCH_MS`.
 */
const keepFocusOnPage = (target: HTMLElement) => {
  const stop = () => {
    observer.disconnect();
    target.removeEventListener('focusout', moved);
    window.clearTimeout(timer);
  };
  // A browser may report focus leaving while it removes the element, before it is detached:
  // look again once the removal is done, so a removal is not taken for focus moving on.
  const moved = () => {
    window.setTimeout(() => {
      if (target.isConnected) stop();
    }, 0);
  };
  const observer = new MutationObserver(() => {
    if (target.isConnected) return;
    stop();
    if (document.activeElement === null || document.activeElement === document.body) {
      focusFallback();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  target.addEventListener('focusout', moved);
  const timer = window.setTimeout(stop, WATCH_MS);
};

/**
 * Gives focus back to whatever had it when a dialog or drawer opened (admin spec section
 * 1.9). The primitive only does this for its own trigger element; console dialogs are opened
 * from state (a row, a URL parameter), so there is no trigger. When there was no opener, or it
 * is gone by the time the dialog closes or just after (a menu item, a row the action removed),
 * focus goes to the page's `<main>` so it is never dropped on `<body>`. Spread both handlers on the dialog
 * content.
 */
export const useReturnFocus = (onOpenAutoFocus?: (event: Event) => void) => {
  const opener = useRef<HTMLElement | null>(null);
  return {
    // Fires just before the dialog moves focus into itself, so the opener still has it.
    onOpenAutoFocus: (event: Event) => {
      opener.current = openerOf(document.activeElement);
      onOpenAutoFocus?.(event);
    },
    onCloseAutoFocus: (event: Event) => {
      const target = opener.current;
      if (target?.isConnected) {
        event.preventDefault();
        target.focus();
        keepFocusOnPage(target);
      } else if (focusFallback()) {
        event.preventDefault();
      }
    },
  };
};
