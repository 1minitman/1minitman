import {
  VIBE_CATEGORIES,
  type AdminEffectSchema,
  type AdminIndustrySchema,
  type AdminLanguageSchema,
  type AdminOptionSchema,
  type AdminOptionSetSchema,
  type AdminPromptSchema,
  type AdminReportReasonSchema,
  type AdminVibeSchema,
} from '@1minitman/contracts';
import { DEFAULT_LOCALE, translate } from '@1minitman/i18n';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import { LIMITS } from './rbac';

// The A24d list and A24e item of `/engagement/catalogues/*` (MOD-02-ADM-03a, -03b): the kinds of
// rows members pick from. Rows are never deleted, only turned off (rule 18); labels are i18n keys
// (TRX-130 (6)); the API gives no usage counts (GAP-MOD02-96).

export const CATALOGUE_KINDS = [
  'prompts',
  'vibes',
  'effects',
  'options',
  'industries',
  'languages',
  'report-reasons',
] as const;
export type CatalogueKind = (typeof CATALOGUE_KINDS)[number];

export const isCatalogueKind = (value: string): value is CatalogueKind =>
  (CATALOGUE_KINDS as readonly string[]).includes(value);

export type Prompt = z.infer<typeof AdminPromptSchema>;
export type Vibe = z.infer<typeof AdminVibeSchema>;
export type Effect = z.infer<typeof AdminEffectSchema>;
export type Option = z.infer<typeof AdminOptionSchema>;
export type Industry = z.infer<typeof AdminIndustrySchema>;
export type OptionSet = z.infer<typeof AdminOptionSetSchema>;
export type Language = z.infer<typeof AdminLanguageSchema>;
export type ReportReason = z.infer<typeof AdminReportReasonSchema>;
export type VibeCategory = (typeof VIBE_CATEGORIES)[number];

export interface KindRows {
  prompts: Prompt;
  vibes: Vibe;
  effects: Effect;
  options: Option;
  industries: Industry;
  languages: Language;
  'report-reasons': ReportReason;
}

/** Any one row, with its kind, so one table and one form serve every kind. */
export type AnyRow = { [K in CatalogueKind]: { kind: K; row: KindRows[K] } }[CatalogueKind];

export const KIND_TITLE: Record<CatalogueKind, MessageKey> = {
  prompts: 'admin.catalogues.kind_prompts',
  vibes: 'admin.catalogues.kind_vibes',
  effects: 'admin.catalogues.kind_effects',
  options: 'admin.catalogues.kind_options',
  industries: 'admin.catalogues.kind_industries',
  languages: 'admin.catalogues.kind_languages',
  'report-reasons': 'admin.catalogues.kind_report_reasons',
};

export const KIND_ADD: Record<CatalogueKind, MessageKey> = {
  prompts: 'admin.catalogues.add_prompts',
  vibes: 'admin.catalogues.add_vibes',
  effects: 'admin.catalogues.add_effects',
  options: 'admin.catalogues.add_options',
  industries: 'admin.catalogues.add_industries',
  languages: 'admin.catalogues.add_languages',
  'report-reasons': 'admin.catalogues.add_report_reasons',
};

/** The one-row name for headings ("Edit prompt", "Prompt saved"). */
export const KIND_ITEM: Record<CatalogueKind, MessageKey> = {
  prompts: 'admin.catalogues.item_prompts',
  vibes: 'admin.catalogues.item_vibes',
  effects: 'admin.catalogues.item_effects',
  options: 'admin.catalogues.item_options',
  industries: 'admin.catalogues.item_industries',
  languages: 'admin.catalogues.item_languages',
  'report-reasons': 'admin.catalogues.item_report_reasons',
};

/** Where the row shows in the apps (GAP-MOD02-109). */
export const KIND_WHERE: Record<CatalogueKind, MessageKey> = {
  prompts: 'admin.catalogues.where_prompts',
  vibes: 'admin.catalogues.where_vibes',
  effects: 'admin.catalogues.where_effects',
  options: 'admin.catalogues.where_options',
  industries: 'admin.catalogues.where_industries',
  languages: 'admin.catalogues.where_languages',
  'report-reasons': 'admin.catalogues.where_report_reasons',
};

/** The key column's header: slugs for vibes and industries, keys for the rest. */
export const keyHeader = (kind: CatalogueKind): MessageKey =>
  kind === 'languages'
    ? 'admin.catalogues.column_code'
    : kind === 'vibes' || kind === 'industries'
      ? 'admin.catalogues.column_slug'
      : kind === 'options'
        ? 'admin.catalogues.column_option'
        : 'admin.catalogues.column_key';

/** The third column's header, or null where the board has none (industries). */
export const detailHeader = (kind: CatalogueKind): MessageKey | null =>
  ({
    prompts: 'admin.catalogues.column_answer_as' as const,
    vibes: 'admin.catalogues.column_category' as const,
    effects: 'admin.catalogues.column_who' as const,
    options: 'admin.catalogues.column_set' as const,
    industries: null,
    languages: 'admin.catalogues.column_used_as' as const,
    'report-reasons': 'admin.catalogues.column_handling' as const,
  })[kind];

/** The row's key, slug or code, which never changes once made. */
export const rowKey = (item: AnyRow): string => {
  switch (item.kind) {
    case 'vibes':
    case 'industries':
      return item.row.slug;
    case 'languages':
      return item.row.code;
    default:
      return item.row.key;
  }
};

/** The path id: a language's code, an effect's or report reason's key, every other row's number. */
export const rowId = (item: AnyRow): string =>
  item.kind === 'effects' || item.kind === 'languages' || item.kind === 'report-reasons'
    ? rowKey(item)
    : String(item.row.id);

/** True when a kind's rows are named by text (`/catalogues/<kind>/<key>`), not by number. */
export const textId = (kind: CatalogueKind) =>
  kind === 'effects' || kind === 'languages' || kind === 'report-reasons';

export const rowLabelKey = (item: AnyRow): string =>
  item.kind === 'prompts'
    ? item.row.text_key
    : item.kind === 'languages'
      ? item.row.name_key
      : item.row.label_key;

// ---- Prompts: "Answer as" ----------------------------------------------------------------------

export const ANSWER_AS = ['text', 'both', 'voice'] as const;
export type AnswerAs = (typeof ANSWER_AS)[number];

export const ANSWER_LABEL: Record<AnswerAs, MessageKey> = {
  text: 'admin.catalogues.answer_text',
  both: 'admin.catalogues.answer_both',
  voice: 'admin.catalogues.answer_voice',
};

/** The three choices of the board map to the two flags (GAP-MOD02-103). */
export const answerAs = (row: Pick<Prompt, 'allows_text' | 'allows_voice'>): AnswerAs =>
  row.allows_voice ? (row.allows_text ? 'both' : 'voice') : 'text';

export const answerFlags = (choice: AnswerAs) => ({
  allows_text: choice !== 'voice',
  allows_voice: choice !== 'text',
});

// ---- Effects: "Who can use it" -----------------------------------------------------------------

/** Premium is `CLASSIC` and Gold is `SUPER` (ADR-0040 §4, STD-04; GAP-MOD02-104). */
export const EFFECT_ROLES = ['CLASSIC', 'SUPER'] as const;
export type EffectRole = (typeof EFFECT_ROLES)[number];

export const ROLE_LABEL: Record<EffectRole, MessageKey> = {
  CLASSIC: 'admin.catalogues.role_premium',
  SUPER: 'admin.catalogues.role_gold',
};

/** A role below `CLASSIC` never reaches a row (rule 18); read as Premium if it ever did. */
export const effectRole = (role: Effect['min_role']): EffectRole =>
  role === 'SUPER' ? 'SUPER' : 'CLASSIC';

export const playsText = (playsOnce: boolean) =>
  t(playsOnce ? 'admin.catalogues.plays_once' : 'admin.catalogues.plays_loop');

// ---- Vibes: categories -------------------------------------------------------------------------

export const categoryText = (category: VibeCategory) =>
  t(`admin.catalogues.category_${category}` as MessageKey);

export { VIBE_CATEGORIES };

// ---- Option sets -------------------------------------------------------------------------------

/** The set's label and where its question is used (GAP-MOD02-107). */
export const setText = (set: OptionSet, label: string) => {
  const uses = [
    set.in_profile ? t('admin.catalogues.set_in_profile') : null,
    set.in_preferences ? t('admin.catalogues.set_in_preferences') : null,
    set.premium_only ? t('admin.catalogues.set_premium_only') : null,
  ].filter((use): use is string => use !== null);
  return [label, ...uses].join(' · ');
};

/** Options in their set's order, then their own (GAP-MOD02-107). */
export const sortOptions = (options: readonly Option[], sets: readonly OptionSet[]): Option[] => {
  const place = new Map(sets.map((set) => [set.key, set.sort]));
  const at = (option: Option) => place.get(option.set_key) ?? Number.MAX_SAFE_INTEGER;
  return [...options].sort(
    (a, b) =>
      at(a) - at(b) ||
      a.set_key.localeCompare(b.set_key) ||
      a.sort - b.sort ||
      a.key.localeCompare(b.key),
  );
};

// ---- Labels ------------------------------------------------------------------------------------

/** English bundled with the console (MOD-02-I18N-01), or undefined for a key it lacks. */
export const bundledText = (key: string): string | undefined =>
  (translate as (locale: typeof DEFAULT_LOCALE, key: string) => string | undefined)(
    DEFAULT_LOCALE,
    key,
  );

/**
 * The English shown for a row (GAP-MOD02-98): the API's text when the admin may read
 * translations, else the console's bundled English, else nothing (the key alone shows).
 */
export const englishLabel = (key: string, fromApi: ReadonlyMap<string, string> | undefined) =>
  fromApi?.get(key) ?? bundledText(key);

/**
 * The name a row is shown by: its English, or for a language with none, its own name
 * (`native_name`; `lang.*` has no console English, GAP-MOD02-121).
 */
export const displayLabel = (
  item: AnyRow,
  fromApi: ReadonlyMap<string, string> | undefined,
): string | undefined =>
  englishLabel(rowLabelKey(item), fromApi) ??
  (item.kind === 'languages' ? item.row.native_name : undefined);

/** The label-key prefix a kind's rows use, for reading their English in one go. */
export const LABEL_PREFIX: Record<CatalogueKind, string> = {
  prompts: 'prompt.',
  vibes: 'vibe.',
  effects: 'fx.',
  options: 'opt.',
  industries: 'ind.',
  languages: 'lang.',
  'report-reasons': 'report.',
};

/** A new row's label key, as the seeded rows name theirs (GAP-MOD02-100). */
export const defaultLabelKey = (kind: CatalogueKind, key: string, setKey = ''): string => {
  const part = key.toLowerCase().replace(/-/g, '_');
  return kind === 'options' ? `opt.${setKey}.${part}` : `${LABEL_PREFIX[kind]}${part}`;
};

// ---- The row's third column --------------------------------------------------------------------

export const detailText = (item: AnyRow, setLabel: (key: string) => string): string => {
  switch (item.kind) {
    case 'prompts':
      return t(ANSWER_LABEL[answerAs(item.row)]);
    case 'vibes':
      return `${categoryText(item.row.category)} · ${item.row.popularity}`;
    case 'effects':
      return `${t(ROLE_LABEL[effectRole(item.row.min_role)])} · ${playsText(item.row.plays_once)}`;
    case 'options':
      return item.row.is_prefer_not_to_say
        ? `${setLabel(item.row.set_key)} · ${t('admin.catalogues.prefer_not')}`
        : setLabel(item.row.set_key);
    case 'industries':
      return item.row.aliases.join(', ');
    case 'languages':
      return t(
        item.row.is_app_locale ? 'admin.catalogues.app_language' : 'admin.catalogues.profile_only',
      );
    case 'report-reasons':
      return handlingText(item.row);
  }
};

// ---- Report reasons: handling (GAP-MOD02-115, -116) --------------------------------------------

/** "24 h", or minutes when the time is not whole hours. */
export const responseText = (minutes: number) =>
  minutes % 60 === 0
    ? t('admin.catalogues.hours', { hours: minutes / 60 })
    : t('admin.catalogues.minutes', { minutes });

/** "3 · 24 h", or "5 · human within 1 h" when the row says a person looks within the hour. */
export const handlingText = (
  row: Pick<ReportReason, 'severity' | 'sla_minutes' | 'human_within_1h'>,
) =>
  `${row.severity} · ${row.human_within_1h ? t('admin.catalogues.human_within_hour') : responseText(row.sla_minutes)}`;

/** The fields a report reason changes only through approval (`abuse_rules.manage`). */
export const HANDLING_PERMISSION = 'abuse_rules.manage';

// ---- Paging (GAP-MOD02-114) --------------------------------------------------------------------

export const PAGE_SIZE = 50;

export const pageRows = <T>(rows: readonly T[], page: number): T[] =>
  rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

export const lastPage = (count: number) => Math.max(0, Math.ceil(count / PAGE_SIZE) - 1);

export const pagerText = (count: number, page: number) => {
  const from = count === 0 ? 0 : page * PAGE_SIZE + 1;
  const to = Math.min(count, (page + 1) * PAGE_SIZE);
  return t(count > PAGE_SIZE ? 'admin.catalogues.pager' : 'admin.catalogues.pager_one', {
    from,
    to,
    count,
  });
};

// ---- The form ----------------------------------------------------------------------------------

export interface CatalogueForm {
  key: string;
  labelKey: string;
  answer: AnswerAs;
  category: VibeCategory;
  aliases: string;
  popularity: string;
  role: EffectRole;
  animationRef: string;
  setKey: string;
  preferNot: boolean;
  nativeName: string;
  severity: string;
  hours: string;
  human: boolean;
  isActive: boolean;
  reason: string;
}

export type FormField =
  | 'key'
  | 'labelKey'
  | 'aliases'
  | 'popularity'
  | 'animationRef'
  | 'setKey'
  | 'nativeName'
  | 'severity'
  | 'hours'
  | 'reason'
  | 'form';

export interface FormError {
  field: FormField;
  message: MessageKey;
}

export const emptyForm = (kind: CatalogueKind, setKey = ''): CatalogueForm => ({
  key: '',
  labelKey: kind === 'options' && setKey ? `opt.${setKey}.` : LABEL_PREFIX[kind],
  answer: 'both',
  category: 'interest',
  aliases: '',
  popularity: '0',
  role: 'CLASSIC',
  animationRef: '',
  setKey,
  preferNot: false,
  nativeName: '',
  severity: '3',
  hours: '24',
  human: false,
  isActive: true,
  reason: '',
});

export const formFromRow = (item: AnyRow): CatalogueForm => {
  const base = { ...emptyForm(item.kind), key: rowKey(item), labelKey: rowLabelKey(item) };
  const active = { isActive: item.row.is_active };
  switch (item.kind) {
    case 'prompts':
      return { ...base, ...active, answer: answerAs(item.row) };
    case 'vibes':
      return {
        ...base,
        ...active,
        category: item.row.category,
        aliases: aliasesText(item.row.aliases),
        popularity: String(item.row.popularity),
      };
    case 'effects':
      return {
        ...base,
        ...active,
        role: effectRole(item.row.min_role),
        animationRef: item.row.animation_ref,
      };
    case 'options':
      return {
        ...base,
        ...active,
        setKey: item.row.set_key,
        preferNot: item.row.is_prefer_not_to_say,
      };
    case 'industries':
      return { ...base, ...active, aliases: aliasesText(item.row.aliases) };
    case 'languages':
      return {
        ...base,
        ...active,
        nativeName: item.row.native_name,
        aliases: aliasesText(item.row.aliases),
        popularity: String(item.row.popularity),
      };
    case 'report-reasons':
      return {
        ...base,
        ...active,
        severity: String(item.row.severity),
        hours: String(item.row.sla_minutes / 60),
        human: item.row.human_within_1h,
      };
  }
};

export const MAX_ALIASES = 30;
const MAX_SORT = 32767;
const LABEL_KEY = /^[a-z0-9_.]+$/;
const LABEL_KEY_MAX = 120;
const KEY_PATTERN: Record<CatalogueKind, RegExp> = {
  prompts: /^[a-z0-9_]{2,40}$/,
  effects: /^[a-z0-9_]{2,40}$/,
  options: /^[a-z0-9_]{1,40}$/,
  vibes: /^[a-z0-9-]{2,40}$/,
  industries: /^[a-z0-9-]{2,40}$/,
  languages: /^[a-z]{2,3}(-[A-Z]{2})?$/,
  'report-reasons': /^[a-z0-9_]{2,40}$/,
};
const MAX_HOURS = 168;

/** "a, b ,, a" → ["a", "b"]: trimmed, no blanks, each once. */
export const parseAliases = (text: string): string[] => [
  ...new Set(
    text
      .split(',')
      .map((alias) => alias.trim())
      .filter((alias) => alias.length > 0),
  ),
];

export const aliasesText = (aliases: readonly string[]) => aliases.join(', ');

/** A new row goes after the last (GAP-MOD02-102): sort isn't edited here (Q8). */
export const nextSort = (sorts: readonly number[]): number =>
  sorts.length === 0 ? 10 : Math.min(MAX_SORT, Math.max(...sorts) + 10);

/** A whole number within the bounds, or null. */
const wholeValue = (text: string, min: number, max: number): number | null => {
  const value = Number(text.trim());
  return text.trim() !== '' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : null;
};
const popularityValue = (text: string) => wholeValue(text, 0, MAX_SORT);
const severityValue = (text: string) => wholeValue(text, 1, 5);
/** Hours in the form, minutes to the API (GAP-MOD02-115). */
const minutesValue = (text: string) => {
  const hours = wholeValue(text, 1, MAX_HOURS);
  return hours === null ? null : hours * 60;
};

/**
 * The form's errors. `original` is the row's own form when changing one: a handling value left
 * as the row has it is not checked again (a time that isn't whole hours stays as it is).
 */
export const formErrors = (
  kind: CatalogueKind,
  form: CatalogueForm,
  mode: 'create' | 'edit',
  original?: CatalogueForm,
): FormError[] => {
  const errors: FormError[] = [];
  if (mode === 'create' && !KEY_PATTERN[kind].test(form.key)) {
    errors.push({
      field: 'key',
      message:
        kind === 'languages'
          ? 'admin.catalogues.error_code'
          : kind === 'vibes' || kind === 'industries'
            ? 'admin.catalogues.error_slug'
            : 'admin.catalogues.error_key',
    });
  }
  if (mode === 'create' && kind === 'languages' && form.nativeName.trim() === '') {
    errors.push({ field: 'nativeName', message: 'admin.catalogues.error_native' });
  }
  if (kind === 'report-reasons') {
    if (form.severity !== original?.severity && severityValue(form.severity) === null) {
      errors.push({ field: 'severity', message: 'admin.catalogues.error_severity' });
    }
    if (form.hours !== original?.hours && minutesValue(form.hours) === null) {
      errors.push({ field: 'hours', message: 'admin.catalogues.error_hours' });
    }
  }
  if (mode === 'create' && kind === 'options' && form.setKey === '') {
    errors.push({ field: 'setKey', message: 'admin.catalogues.error_set' });
  }
  if (!LABEL_KEY.test(form.labelKey) || form.labelKey.length > LABEL_KEY_MAX) {
    errors.push({ field: 'labelKey', message: 'admin.catalogues.error_label_key' });
  }
  if (
    (kind === 'vibes' || kind === 'industries' || kind === 'languages') &&
    parseAliases(form.aliases).length > MAX_ALIASES
  ) {
    errors.push({ field: 'aliases', message: 'admin.catalogues.error_aliases' });
  }
  if ((kind === 'vibes' || kind === 'languages') && popularityValue(form.popularity) === null) {
    errors.push({ field: 'popularity', message: 'admin.catalogues.error_popularity' });
  }
  if (kind === 'effects' && form.animationRef.trim() === '') {
    errors.push({ field: 'animationRef', message: 'admin.catalogues.error_animation' });
  }
  const reason = [...form.reason.trim()].length;
  if (reason < LIMITS.reason.min || reason > LIMITS.reason.max) {
    errors.push({ field: 'reason', message: 'admin.catalogues.error_reason' });
  }
  return errors;
};

/** The POST body for a new row of the kind. */
export const createBody = (kind: CatalogueKind, form: CatalogueForm, sort: number) => {
  const reason = form.reason.trim();
  switch (kind) {
    case 'prompts':
      return { key: form.key, text_key: form.labelKey, ...answerFlags(form.answer), sort, reason };
    case 'vibes':
      return {
        slug: form.key,
        category: form.category,
        label_key: form.labelKey,
        aliases: parseAliases(form.aliases),
        popularity: popularityValue(form.popularity) ?? 0,
        reason,
      };
    case 'effects':
      // Every effect plays once (the brand rule on A24e; GAP-MOD02-105).
      return {
        key: form.key,
        label_key: form.labelKey,
        animation_ref: form.animationRef.trim(),
        min_role: form.role,
        plays_once: true,
        reason,
      };
    case 'options':
      return {
        set_key: form.setKey,
        key: form.key,
        label_key: form.labelKey,
        sort,
        is_prefer_not_to_say: form.preferNot,
        reason,
      };
    case 'industries':
      return {
        slug: form.key,
        label_key: form.labelKey,
        aliases: parseAliases(form.aliases),
        reason,
      };
    case 'languages':
      return {
        code: form.key,
        name_key: form.labelKey,
        native_name: form.nativeName.trim(),
        aliases: parseAliases(form.aliases),
        popularity: popularityValue(form.popularity) ?? 0,
        reason,
      };
    case 'report-reasons':
      // A new reason sets how reports are handled, so it is a request (GAP-MOD02-119).
      return {
        key: form.key,
        label_key: form.labelKey,
        severity: severityValue(form.severity) ?? 3,
        sla_minutes: minutesValue(form.hours) ?? 1440,
        human_within_1h: form.human,
        sort,
        reason,
      };
  }
};

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/** What a change sends: a direct change (200), or a request a second admin approves (202). */
export type ChangePlan =
  { body: Record<string, unknown>; approval: boolean } | { mixed: true } | null;

/** The handling fields a report reason's change asks to alter, if any (GAP-MOD02-117). */
const handlingChange = (row: ReportReason, form: CatalogueForm) => {
  const change: Record<string, unknown> = {};
  const severity = severityValue(form.severity);
  if (severity !== null && severity !== row.severity) change.severity = severity;
  const minutes = minutesValue(form.hours);
  if (minutes !== null && minutes !== row.sla_minutes) change.sla_minutes = minutes;
  if (form.human !== row.human_within_1h) change.human_within_1h = form.human;
  return change;
};

/** True once the form asks to change how a report reason is handled. */
export const changesHandling = (item: AnyRow, form: CatalogueForm) =>
  item.kind === 'report-reasons' && Object.keys(handlingChange(item.row, form)).length > 0;

/**
 * The PATCH body: only what changed, with the reason; null when nothing did. The key, the set,
 * the sort and "plays once" are never sent (GAP-MOD02-100, -102, -105), nor a language's name
 * or app-language switch (GAP-MOD02-122, -123). A report reason's handling goes on its own as a
 * request; with other changes it is refused here, as the API would (GAP-MOD02-117).
 */
export const changePlan = (item: AnyRow, form: CatalogueForm): ChangePlan => {
  const change: Record<string, unknown> = {};
  const labelField = item.kind === 'prompts' ? 'text_key' : 'label_key';
  if (item.kind !== 'languages' && form.labelKey !== rowLabelKey(item)) {
    change[labelField] = form.labelKey;
  }
  if (form.isActive !== item.row.is_active) change.is_active = form.isActive;
  const reason = form.reason.trim();
  switch (item.kind) {
    case 'prompts': {
      const flags = answerFlags(form.answer);
      if (flags.allows_text !== item.row.allows_text) change.allows_text = flags.allows_text;
      if (flags.allows_voice !== item.row.allows_voice) change.allows_voice = flags.allows_voice;
      break;
    }
    case 'vibes': {
      if (form.category !== item.row.category) change.category = form.category;
      const aliases = parseAliases(form.aliases);
      if (!sameList(aliases, item.row.aliases)) change.aliases = aliases;
      const popularity = popularityValue(form.popularity);
      if (popularity !== null && popularity !== item.row.popularity) change.popularity = popularity;
      break;
    }
    case 'effects':
      if (form.role !== effectRole(item.row.min_role)) change.min_role = form.role;
      if (form.animationRef.trim() !== item.row.animation_ref) {
        change.animation_ref = form.animationRef.trim();
      }
      break;
    case 'options':
      if (form.preferNot !== item.row.is_prefer_not_to_say) {
        change.is_prefer_not_to_say = form.preferNot;
      }
      break;
    case 'industries':
    case 'languages': {
      const aliases = parseAliases(form.aliases);
      if (!sameList(aliases, item.row.aliases)) change.aliases = aliases;
      if (item.kind === 'languages') {
        const popularity = popularityValue(form.popularity);
        if (popularity !== null && popularity !== item.row.popularity) {
          change.popularity = popularity;
        }
      }
      break;
    }
    case 'report-reasons': {
      const handling = handlingChange(item.row, form);
      if (Object.keys(handling).length > 0) {
        return Object.keys(change).length > 0
          ? { mixed: true }
          : { body: { ...handling, reason }, approval: true };
      }
      break;
    }
  }
  return Object.keys(change).length === 0 ? null : { body: { ...change, reason }, approval: false };
};
