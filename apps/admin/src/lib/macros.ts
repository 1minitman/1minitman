import type { SupportMacroSchema } from '@1minitman/contracts';
import type { z } from 'zod';

// A27's support macros (MOD-14-ADM, P-0742; MOD-14-API-04): saved reply texts per locale, `en`
// required, whose only placeholder is `{nickname}` (the API checks the ICU text and answers 422 on
// `body.<locale>`). Support macros only; the safety ones are MOD-09's. Inserting one into a reply
// waits for GAP-MOD14-62 (P-0761).

export type SupportMacro = z.infer<typeof SupportMacroSchema>;

export const MACRO_LOCALES = ['en', 'pcm', 'fr'] as const;
export type MacroLocale = (typeof MACRO_LOCALES)[number];

/** The page's URL: the active filter and the macro open in the editor (`new` for a new one). */
export interface MacroSearch {
  active?: boolean;
  edit?: string;
}

/** The router parses `?active=true` as a boolean; a hand-typed string is taken too. */
export const macroSearch = (raw: Record<string, unknown>): MacroSearch => {
  const search: MacroSearch = {};
  if (raw.active === true || raw.active === 'true') search.active = true;
  else if (raw.active === false || raw.active === 'false') search.active = false;
  if (typeof raw.edit === 'string' && raw.edit.length > 0 && raw.edit.length <= 64) {
    search.edit = raw.edit;
  }
  return search;
};

/**
 * The macro's `ETag`: its `updated_at` in microseconds since the epoch, quoted, as the API sets it
 * after a write. The list carries `updated_at` to the microsecond, so the console can send
 * `If-Match` for a macro it has only listed. Exact: the arithmetic is on integers.
 */
export const macroEtag = (updatedAt: string): string => {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(
    updatedAt,
  );
  if (!match) return '';
  const seconds = Date.parse(`${match[1]}${match[3]}`);
  if (Number.isNaN(seconds)) return '';
  const fraction = BigInt((match[2] ?? '').padEnd(6, '0'));
  return `"${(BigInt(seconds) * 1000n + fraction).toString()}"`;
};

/** The editor's fields, as typed. */
export interface MacroForm {
  name: string;
  topic: string;
  active: boolean;
  text: Record<MacroLocale, string>;
  reason: string;
}

export const emptyMacroForm = (): MacroForm => ({
  name: '',
  topic: '',
  active: true,
  text: { en: '', pcm: '', fr: '' },
  reason: '',
});

export const macroForm = (macro: SupportMacro): MacroForm => ({
  name: macro.name,
  topic: macro.topic_key ?? '',
  active: macro.is_active,
  text: { en: macro.body.en, pcm: macro.body.pcm ?? '', fr: macro.body.fr ?? '' },
  reason: '',
});

/** The body as the API takes it: `en`, and each other locale only when it has text. */
export const macroBody = (form: MacroForm): Partial<Record<MacroLocale, string>> => {
  const body: Partial<Record<MacroLocale, string>> = { en: form.text.en.trim() };
  for (const locale of ['pcm', 'fr'] as const) {
    const text = form.text[locale].trim();
    if (text !== '') body[locale] = text;
  }
  return body;
};

export type MacroField = 'name' | 'topic' | 'en' | 'reason';

/** What the console checks before sending (the API checks again, and the placeholders). */
export const macroFormErrors = (form: MacroForm): MacroField[] => {
  const errors: MacroField[] = [];
  const name = form.name.trim();
  if (name.length < 2 || name.length > 80) errors.push('name');
  if (form.topic.trim().length > 60) errors.push('topic');
  if (form.text.en.trim() === '') errors.push('en');
  if (form.reason.trim().length < 5) errors.push('reason');
  return errors;
};

export const macroCreate = (form: MacroForm) => {
  const topic = form.topic.trim();
  return {
    name: form.name.trim(),
    body: macroBody(form),
    ...(topic ? { topic_key: topic } : {}),
    is_active: form.active,
    reason: form.reason.trim(),
  };
};

const sameBody = (a: Partial<Record<MacroLocale, string>>, b: SupportMacro['body']) =>
  MACRO_LOCALES.every((locale) => (a[locale] ?? '') === (b[locale] ?? ''));

/** Only what changed, with the reason; null when nothing did (the API refuses an empty change). */
export const macroPatch = (macro: SupportMacro, form: MacroForm) => {
  const patch: Record<string, unknown> = {};
  const name = form.name.trim();
  if (name !== macro.name) patch.name = name;
  const topic = form.topic.trim() || null;
  if (topic !== macro.topic_key) patch.topic_key = topic;
  if (form.active !== macro.is_active) patch.is_active = form.active;
  const body = macroBody(form);
  if (!sameBody(body, macro.body)) patch.body = body;
  if (Object.keys(patch).length === 0) return null;
  return { ...patch, reason: form.reason.trim() };
};

/** The locales a macro has text in, `en` first. */
export const macroLocales = (macro: SupportMacro): MacroLocale[] =>
  MACRO_LOCALES.filter((locale) => (macro.body[locale] ?? '') !== '');

/** The locales a 422 refused (`body.<locale>`: a placeholder other than `{nickname}`, or bad ICU). */
export const refusedLocales = (errors: readonly { path: string }[]): MacroLocale[] =>
  MACRO_LOCALES.filter((locale) => errors.some((error) => error.path === `body.${locale}`));
