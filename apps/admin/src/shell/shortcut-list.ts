import type { MessageKey } from '../lib/i18n';

/** Stands for Ctrl or Cmd in the help list; shown with `modKeyLabel`. */
export const MOD_KEY = 'mod';

/** The "g then <key>" shortcuts of admin spec A04 and the pages they open. */
export const GO_TO: readonly { keys: string; to: string; label: MessageKey }[] = [
  { keys: 'g o', to: '/overview', label: 'admin.shortcuts.go_overview' },
  { keys: 'g m', to: '/members', label: 'admin.shortcuts.go_members' },
  { keys: 'g b', to: '/safety/badges', label: 'admin.shortcuts.go_badges' },
  { keys: 'g r', to: '/safety/cases', label: 'admin.shortcuts.go_cases' },
  { keys: 'g s', to: '/support/inbox', label: 'admin.shortcuts.go_support' },
  { keys: 'g a', to: '/access/approvals', label: 'admin.shortcuts.go_approvals' },
];

/**
 * The list shown by "?". `modifier` rows work even when single-key shortcuts are off. The
 * keys of later stages (claim "c", queue "[" "]", edit "e") join this list with
 * the screens that use them.
 */
export const SHORTCUT_HELP: readonly {
  keys: readonly string[];
  label: MessageKey;
  modifier?: true;
}[] = [
  { keys: [MOD_KEY, 'K'], label: 'admin.shortcuts.palette', modifier: true },
  ...GO_TO.map((entry) => ({ keys: entry.keys.split(' '), label: entry.label })),
  { keys: ['j'], label: 'admin.shortcuts.next_row' },
  { keys: ['k'], label: 'admin.shortcuts.previous_row' },
  { keys: ['Enter'], label: 'admin.shortcuts.open_row', modifier: true },
  { keys: ['/'], label: 'admin.shortcuts.search' },
  { keys: ['?'], label: 'admin.shortcuts.help' },
  { keys: ['Esc'], label: 'admin.shortcuts.close', modifier: true },
];
