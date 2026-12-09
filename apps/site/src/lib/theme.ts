// W05 theme toggle [WEB W05]: System → Light → Dark. System is the absence of a choice: no
// `data-theme` attribute and no stored value, so the device setting applies. The inline head
// script (src/inline/theme-init.js) reads the same `mm-theme` key before first paint.

export type Theme = 'system' | 'light' | 'dark';

export const THEME_KEY = 'mm-theme';

const ORDER: readonly Theme[] = ['system', 'light', 'dark'];

/** The theme the page shows now, read from the attribute the head script set. */
export function currentTheme(root: Element): Theme {
  const value = root.getAttribute('data-theme');
  return value === 'light' || value === 'dark' ? value : 'system';
}

/** One press moves to the next setting and wraps from Dark back to System. */
export function nextTheme(theme: Theme): Theme {
  return ORDER[(ORDER.indexOf(theme) + 1) % ORDER.length]!;
}

/**
 * Shows `theme` at once and keeps it for the next visit. Storage may be missing or may throw
 * (blocked, full, private mode): the theme still applies, for this visit only.
 */
export function applyTheme(root: Element, theme: Theme, storage: Storage | undefined): void {
  if (theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
  try {
    if (theme === 'system') storage?.removeItem(THEME_KEY);
    else storage?.setItem(THEME_KEY, theme);
  } catch {
    // Applied for this visit only.
  }
}
