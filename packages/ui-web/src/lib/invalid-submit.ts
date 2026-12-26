import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';

// P-1079 (TRX-855): what a refused send does for keyboard and screen-reader users. The shared
// `ConfirmDialog` moves focus to its reason when the reason is wrong; hand-built forms and reason
// dialogs use these helpers to do the same, so a refused send is never silent (1MM-STD-21
// section 7, 1MM-STD-20 section 5.1; WCAG 3.3.1, 4.1.3, 2.4.3).

/** Marks an error summary that takes focus on a refused send (it is then not a live region). */
export const ERROR_SUMMARY_ATTRIBUTE = 'data-error-summary';

const SUMMARY = `[${ERROR_SUMMARY_ATTRIBUTE}]`;
const INVALID = '[aria-invalid="true"]';
const CONTROL =
  'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])';
const SCOPE = 'form, [role="dialog"], [role="alertdialog"]';

const focusable = (element: HTMLElement) =>
  element.matches(SUMMARY) || (element.matches(CONTROL) && element.tabIndex >= 0);

/**
 * Focuses what a refused send should point at, inside `scope`: the error summary when the form
 * has one, otherwise the first invalid field, in document order. A group (a fieldset or
 * `role="group"`) is not focusable itself, so its chosen radio or its first control takes focus.
 * Returns the element focused, or null when nothing in the scope is marked invalid.
 */
export const focusFirstInvalid = (scope: ParentNode): HTMLElement | null => {
  const marked = scope.querySelector<HTMLElement>(`${SUMMARY}, ${INVALID}`);
  if (!marked) return null;
  const target = focusable(marked)
    ? marked
    : (marked.querySelector<HTMLElement>('input[type="radio"]:checked:not([disabled])') ??
      marked.querySelector<HTMLElement>(CONTROL));
  if (!target) return null;
  target.focus();
  return target;
};

/**
 * The form or open dialog an element sits in, else its `<section>` (a panel of the page); the
 * last open dialog, or the whole document, when focus is elsewhere.
 */
const scopeOf = (element: Element | null): ParentNode => {
  const inside = element?.closest(SCOPE) ?? element?.closest('section');
  if (inside) return inside;
  const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
  return dialogs.item(dialogs.length - 1) ?? document;
};

/**
 * For a form that shows its errors only after a send is tried. Call `focusInvalid()` where the
 * send is refused, in the same handler that turns the errors on: once React has drawn them, focus
 * goes to the summary or the first invalid field (see `focusFirstInvalid`). The field's error is
 * read with it through `aria-describedby`, so nothing else is announced. Put `scopeRef` on the
 * form's container when the send button is not inside a `<form>`, a dialog or the form's own
 * `<section>`; otherwise the scope is found from the element that has focus.
 */
export const useInvalidSubmit = <T extends HTMLElement = HTMLElement>() => {
  const scopeRef = useRef<T>(null);
  const pending = useRef<ParentNode | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const scope = pending.current;
    pending.current = null;
    if (scope) focusFirstInvalid(scope);
  }, [attempt]);
  const focusInvalid = useCallback(() => {
    pending.current = scopeRef.current ?? scopeOf(document.activeElement);
    setAttempt((count) => count + 1);
  }, []);
  return { scopeRef, focusInvalid };
};

/**
 * Ties a group's error (radios, checkboxes, a segmented control) to the group, as `Field` does
 * for a single control: spread `group` on the fieldset or `role="group"` element and give the
 * message the `errorId`. A user who reaches the group then hears what is wrong with it.
 */
export const useGroupError = (error: ReactNode) => {
  const errorId = useId();
  const invalid = error !== undefined && error !== null && error !== false && error !== '';
  return {
    errorId,
    group: {
      'aria-invalid': invalid ? (true as const) : undefined,
      'aria-describedby': invalid ? errorId : undefined,
    },
  };
};
