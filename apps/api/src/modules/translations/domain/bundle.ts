import { I18N_KEY_PATTERN } from '@1minitman/contracts';
import type { Strings } from './catalogue';
import { valueProblem } from './messages';

// The bundled catalogues in `packages/i18n` (TRX-036, TRX-129): flat JSON objects of key to text,
// one file per locale. The bundle is the offline floor that clients ship; `i18n_strings` is the
// source of truth. The import seeds the database from the bundle without overwriting it, and the
// export writes the published catalogue back into the bundle.

export interface ImportRow {
  key: string;
  value: string;
  /** TRX-036: English arrives `published`; Naija and French arrive `draft`, for native review. */
  status: 'published' | 'draft';
}

/**
 * The rows a bundle file gives a locale, and every entry it refuses: a malformed key, a value
 * that is not text, an ICU error or a translated brand string (rule 22). An empty Naija or French
 * value means "not translated yet" and is left out. Any refusal stops the whole import.
 */
export const importPlan = (
  locale: 'en' | 'pcm' | 'fr',
  bundle: unknown,
): { rows: ImportRow[]; problems: string[] } => {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return { rows: [], problems: ['the file is not a JSON object of key to text'] };
  }
  const rows: ImportRow[] = [];
  const problems: string[] = [];
  for (const [key, value] of Object.entries(bundle)) {
    if (!I18N_KEY_PATTERN.test(key)) {
      problems.push(`${key}: not a translation key`);
      continue;
    }
    if (typeof value !== 'string') {
      problems.push(`${key}: the value is not text`);
      continue;
    }
    if (value === '' && locale !== 'en') continue;
    const problem = valueProblem({ key, locale, value, isIcu: true, maxLength: null });
    if (problem) {
      problems.push(`${key}: ${problem.message}`);
      continue;
    }
    rows.push({ key, value, status: locale === 'en' ? 'published' : 'draft' });
  }
  return { rows, problems };
};

/**
 * The bundle with the published catalogue written into it: every key already in the bundle keeps
 * its place and takes the catalogue's text when it has one; keys only in the catalogue follow,
 * sorted. Keys only in the bundle stay (the catalogue may not have imported them yet).
 */
export const mergeBundle = (
  bundle: Strings,
  catalogue: Strings,
): { bundle: Strings; changed: number } => {
  const merged: Strings = {};
  let changed = 0;
  for (const [key, value] of Object.entries(bundle)) {
    const next = Object.hasOwn(catalogue, key) ? (catalogue[key] as string) : value;
    if (next !== value) changed += 1;
    merged[key] = next;
  }
  for (const key of Object.keys(catalogue).sort()) {
    if (Object.hasOwn(merged, key)) continue;
    merged[key] = catalogue[key] as string;
    changed += 1;
  }
  return { bundle: merged, changed };
};

/** The bundle file's text: two-space JSON and a final newline, as Prettier leaves it. */
export const bundleText = (bundle: Strings): string => `${JSON.stringify(bundle, null, 2)}\n`;
