/**
 * The console's keyboard shortcuts (admin spec A04). A shortcut is one key ("?"), a key with
 * Ctrl or Cmd ("mod+k"), or two keys in a row ("g m"). Single-key shortcuts can be turned off
 * (WCAG 2.1.4) and never fire while the admin is typing.
 */
export interface Shortcut {
  /** "?", "mod+k", "Escape" or a sequence such as "g m". */
  keys: string;
  run: () => void;
  /**
   * Still fires while typing, inside a dialog or menu, and when single-key shortcuts are off.
   * Shortcuts with Ctrl or Cmd fire while typing, but not inside a dialog or menu.
   */
  always?: boolean;
}

/** How long the second key of a sequence may take. */
export const SEQUENCE_TIMEOUT_MS = 1000;

const isTyping = (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
};

/** Inside a dialog, drawer, menu or list box the keys belong to that surface, not the shell. */
const OVERLAY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"]';
const inOverlay = (target: EventTarget | null) =>
  target instanceof Element && target.closest(OVERLAY) !== null;

const keyOf = (event: KeyboardEvent) => {
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  return (event.metaKey || event.ctrlKey ? 'mod+' : '') + key;
};

export interface ShortcutHandlerOptions {
  shortcuts: () => readonly Shortcut[];
  singleKeyEnabled: () => boolean;
  now?: () => number;
}

/** Builds the one `keydown` listener the shell attaches to the window. */
export const createShortcutHandler = ({
  shortcuts,
  singleKeyEnabled,
  now = () => Date.now(),
}: ShortcutHandlerOptions) => {
  let pending: { key: string; at: number } | undefined;

  return (event: KeyboardEvent) => {
    // A key another handler used, or one held down, is never a shortcut.
    if (event.altKey || event.isComposing || event.defaultPrevented || event.repeat) return;
    const key = keyOf(event);
    const modified = key.startsWith('mod+');
    const typing = isTyping(event.target);
    const overlay = inOverlay(event.target);
    const list = shortcuts();

    const fire = (shortcut: Shortcut) => {
      pending = undefined;
      event.preventDefault();
      shortcut.run();
    };

    const allowed = (shortcut: Shortcut) =>
      shortcut.always === true || (!overlay && (modified || (!typing && singleKeyEnabled())));

    if (pending && now() - pending.at <= SEQUENCE_TIMEOUT_MS && !modified) {
      const sequence = list.find((shortcut) => shortcut.keys === `${pending?.key} ${key}`);
      pending = undefined;
      if (sequence && allowed(sequence)) {
        fire(sequence);
        return;
      }
    }

    const single = list.find((shortcut) => shortcut.keys === key);
    if (single && allowed(single)) {
      fire(single);
      return;
    }

    // The first key of a sequence: remember it and wait for the second.
    const startsSequence = list.some(
      (shortcut) => shortcut.keys.startsWith(`${key} `) && allowed(shortcut),
    );
    pending = startsSequence && !modified ? { key, at: now() } : undefined;
  };
};
