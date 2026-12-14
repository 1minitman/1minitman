import {
  TYPE,
  parse,
  type MessageFormatElement,
  type PluralElement,
  type SelectElement,
} from '@formatjs/icu-messageformat-parser';
import type { AppLocale } from '@1minitman/contracts';
import { t, type MessageKey } from './i18n';
import {
  APP_LOCALES,
  TRANSLATED,
  cellState,
  type TranslationEntry,
  type TranslationRow,
} from './translations';

// The A25e page of `/comms/translations/:key` (MOD-02-ADM-04b): one key in one locale, saved as a
// draft and reviewed by someone else (rule 19). The ICU check runs here with the API's own parser
// and options (GAP-MOD02-134), so a broken message is caught before it is sent; the API still
// checks every save (rule 20).

// ---- Which locale (GAP-MOD02-131) --------------------------------------------------------------

export const isLocale = (value: unknown): value is AppLocale =>
  typeof value === 'string' && (APP_LOCALES as readonly string[]).includes(value);

/** The first translated locale that needs work (missing, draft, machine), else Pidgin. */
export const defaultLocale = (entry: TranslationEntry): AppLocale =>
  TRANSLATED.find((locale) => {
    const state = cellState(entry, locale);
    return state === 'missing' || state === 'draft' || state === 'machine';
  }) ?? 'pcm';

/** The pattern of `i18n_strings.key` [SQL], for a key in the address (GAP-MOD02-141). */
export const isTranslationKey = (key: string) => /^[a-zA-Z0-9_.-]{2,160}$/.test(key);

// ---- ICU (GAP-MOD02-134) -----------------------------------------------------------------------

export interface IcuError {
  code: string;
  line: number;
  column: number;
}

/** The parser's first error, as the API reports it, or null. Tags are text, `other` is required. */
export const icuError = (value: string): IcuError | null => {
  try {
    parse(value, { ignoreTag: true, requiresOtherClause: true });
    return null;
  } catch (error) {
    const start = (error as { location?: { start?: { line?: number; column?: number } } }).location
      ?.start;
    return {
      code: error instanceof Error ? error.message : 'INVALID_MESSAGE',
      line: start?.line ?? 1,
      column: start?.column ?? 1,
    };
  }
};

const ICU_WORDS: Record<string, MessageKey> = {
  MISSING_OTHER_CLAUSE: 'admin.translation.icu_missing_other',
  EXPECT_ARGUMENT_CLOSING_BRACE: 'admin.translation.icu_closing_brace',
  EMPTY_ARGUMENT: 'admin.translation.icu_empty_argument',
  MALFORMED_ARGUMENT: 'admin.translation.icu_malformed_argument',
  INVALID_ARGUMENT_TYPE: 'admin.translation.icu_argument_type',
  INVALID_PLURAL_ARGUMENT_SELECTOR: 'admin.translation.icu_plural_selector',
  DUPLICATE_PLURAL_ARGUMENT_SELECTOR: 'admin.translation.icu_duplicate_selector',
  DUPLICATE_SELECT_ARGUMENT_SELECTOR: 'admin.translation.icu_duplicate_selector',
};

/** "ICU error at line 1, column 39: missing “other” form …", in plain words where known. */
export const icuErrorText = (error: IcuError) => {
  const known = ICU_WORDS[error.code];
  return t('admin.translation.icu_error', {
    line: error.line,
    column: error.column,
    what: known ? t(known) : error.code.toLowerCase().replaceAll('_', ' '),
  });
};

// ---- Preview (GAP-MOD02-135) -------------------------------------------------------------------

/** The count shown for each plural form, as A25e shows "count = 3 (other)". */
const SAMPLE: Record<string, number> = { zero: 0, one: 1, two: 2, few: 3, many: 11, other: 3 };

export const sampleFor = (form: string): number => {
  const exact = /^=(\d+)$/.exec(form);
  return exact ? Number(exact[1]) : (SAMPLE[form] ?? 3);
};

export interface PreviewForm {
  /** "count = 1 (one)", "gender = female", or null for a message with no choices. */
  label: string | null;
  text: string;
}

type Choice = Map<string, string>;

const pick = (options: Record<string, unknown>, chosen: string | undefined) =>
  chosen !== undefined && chosen in options
    ? chosen
    : 'other' in options
      ? 'other'
      : Object.keys(options)[0];

const render = (nodes: MessageFormatElement[], choice: Choice, pound?: number): string =>
  nodes
    .map((node) => {
      switch (node.type) {
        case TYPE.literal:
          return node.value;
        case TYPE.pound:
          return pound === undefined ? '#' : String(pound);
        case TYPE.plural:
        case TYPE.select: {
          const form = pick(node.options, choice.get(node.value)) as string;
          const option = (node.options as Record<string, { value: MessageFormatElement[] }>)[form];
          const count = node.type === TYPE.plural ? sampleFor(form) - node.offset : pound;
          return option ? render(option.value, choice, count) : '';
        }
        case TYPE.tag:
          return render(node.children, choice, pound);
        default:
          // Arguments, numbers, dates and times show as their placeholder.
          return `{${node.value}}`;
      }
    })
    .join('');

/** Every plural and select in the message, each once by its variable, in order. */
type ChoiceElement = PluralElement | SelectElement;

const choices = (nodes: MessageFormatElement[], found = new Map<string, ChoiceElement>()) => {
  for (const node of nodes) {
    if (node.type === TYPE.plural || node.type === TYPE.select) {
      if (!found.has(node.value)) found.set(node.value, node);
      for (const option of Object.values(
        node.options as Record<string, { value: MessageFormatElement[] }>,
      )) {
        choices(option.value, found);
      }
    } else if (node.type === TYPE.tag) {
      choices(node.children, found);
    }
  }
  return found;
};

/**
 * Each form of an ICU message, so a reviewer reads every one; a plain message is itself. Null
 * when the message does not parse (the error shows instead).
 */
export const previewForms = (value: string, isIcu: boolean): PreviewForm[] | null => {
  if (!isIcu) return [{ label: null, text: value }];
  let nodes: MessageFormatElement[];
  try {
    nodes = parse(value, { ignoreTag: true, requiresOtherClause: true });
  } catch {
    return null;
  }
  const found = [...choices(nodes).values()];
  if (found.length === 0) return [{ label: null, text: render(nodes, new Map()) }];
  return found.flatMap((node) =>
    Object.keys(node.options).map((form) => ({
      label:
        node.type === TYPE.plural
          ? t('admin.translation.preview_plural', {
              name: node.value,
              count: sampleFor(form),
              form,
            })
          : t('admin.translation.preview_select', { name: node.value, form }),
      text: render(nodes, new Map([[node.value, form]])),
    })),
  );
};

// ---- Length (GAP-MOD02-136) --------------------------------------------------------------------

/** Characters as the API counts them: code points, so an emoji counts once. */
export const characterCount = (value: string) => [...value].length;

export const tooLong = (value: string, maxLength: number | null) =>
  maxLength !== null && characterCount(value) > maxLength;

// ---- What the buttons may do (GAP-MOD02-137) ---------------------------------------------------

export type ReviewBlock = 'missing' | 'own' | 'reviewed' | 'published' | 'changed' | null;

/**
 * Why "Mark reviewed" can't be used, or null when it can: the row must exist, be a draft or a
 * machine translation, not be the admin's own edit (rule 19), and not have unsaved changes.
 */
export const reviewBlock = (
  row: TranslationRow | undefined,
  me: string | undefined,
  changed: boolean,
): ReviewBlock => {
  if (!row) return 'missing';
  if (row.status === 'reviewed') return 'reviewed';
  if (row.status === 'published') return 'published';
  if (changed) return 'changed';
  if (me !== undefined && row.updated_by === me) return 'own';
  return null;
};

export const REVIEW_BLOCK_TEXT: Record<Exclude<ReviewBlock, null>, MessageKey> = {
  missing: 'admin.translation.review_missing',
  own: 'admin.translation.own_edit',
  reviewed: 'admin.translation.already_reviewed',
  published: 'admin.translation.already_published',
  changed: 'admin.translation.review_changed',
};
