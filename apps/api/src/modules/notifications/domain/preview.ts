import {
  argumentsOf,
  buildLink,
  chooseEmailCopy,
  emailCopyKeys,
  plainValues,
  renderCopy,
  smsSegments,
  type Copy,
} from '@1minitman/messaging';

// Template preview and the e-mail test send (MOD-11-API-04b; [ADM A25]; TRX-164). Pure: the
// published strings and the sample values come in; what `notifications.deliver` would render comes
// out, through the same renderer (`@1minitman/messaging`), so a preview never promises more than
// delivery sends. Copy that delivery v1 cannot render (plural, select) shows as such
// (GAP-MOD11-19); push is the normal form only (discreet is slice C).

/** The fallback locale of every string (rule 14). */
export const FALLBACK_LOCALE = 'en';

/** One published string of `i18n_strings`. */
export interface CopyRow {
  key: string;
  locale: string;
  value: string;
  isIcu: boolean;
}

export type PartProblem =
  | { code: 'copy_missing' }
  | { code: 'missing_value'; name: string }
  | { code: 'unrenderable' }
  | { code: 'icu_syntax'; message: string; line: number; column: number }
  | { code: 'link_base_missing' };

export interface Part {
  text: string | null;
  copy_locale: string | null;
  problem: PartProblem | null;
}

export interface PreviewItem {
  locale: string;
  channel: string;
  title: Part | null;
  body: Part;
  sms_segments: number | null;
}

export interface PreviewTemplate {
  /** The template's code: its own e-mail keys are derived from it (`emailCopyKeys`). */
  code: string;
  channels: readonly string[];
  title_key: string;
  body_key: string;
  deep_link: string;
}

export interface PreviewInput {
  params: Readonly<Record<string, string | number | boolean>>;
  locales: readonly string[];
  channels: readonly string[];
  /** The link base for `{link}`: the site's or the console's, or undefined when not set. */
  linkBase: string | undefined;
}

/** A syntax check of an ICU string: line and column, or null when it parses. */
export type IcuCheck = (value: string) => { message: string; line: number; column: number } | null;

/** The string in `locale`, else in English (rule 14). */
export const pickCopy = (
  strings: readonly CopyRow[],
  key: string,
  locale: string,
): { copy: Copy; locale: string } | null => {
  const found =
    strings.find((s) => s.key === key && s.locale === locale) ??
    strings.find((s) => s.key === key && s.locale === FALLBACK_LOCALE);
  return found
    ? {
        copy: { value: found.value, isIcu: found.isIcu, locale: found.locale },
        locale: found.locale,
      }
    : null;
};

/**
 * The values the copy is filled from: the samples as delivery reads plain params, and `link`
 * built from the template's path as delivery builds it. The link's own problem is kept for the
 * parts that use `{link}`.
 */
const valuesOf = (template: PreviewTemplate, input: PreviewInput) => {
  const values = plainValues(input.params);
  const link = buildLink(template.deep_link, input.linkBase, values);
  let linkProblem: PartProblem | null = null;
  if (link.kind === 'link') values.link = link.url;
  else if (link.kind === 'no_base') linkProblem = { code: 'link_base_missing' };
  else if (link.kind === 'missing_value') linkProblem = { code: 'missing_value', name: link.name };
  return { values, linkProblem };
};

const renderPart = (
  found: ReturnType<typeof pickCopy>,
  values: Readonly<Record<string, string>>,
  linkProblem: PartProblem | null,
  icuCheck: IcuCheck,
): Part => {
  if (!found) return { text: null, copy_locale: null, problem: { code: 'copy_missing' } };
  const fail = (problem: PartProblem): Part => ({
    text: null,
    copy_locale: found.locale,
    problem,
  });
  // Delivery builds `{link}` only when the copy asks for it, and then over any value of that name;
  // so does the preview.
  if (linkProblem && argumentsOf(found.copy).includes('link')) {
    return fail(linkProblem);
  }
  const rendered = renderCopy(found.copy, values);
  if (rendered.ok) return { text: rendered.text, copy_locale: found.locale, problem: null };
  if (rendered.reason === 'missing_value')
    return fail({ code: 'missing_value', name: rendered.name });
  const syntax = icuCheck(found.copy.value);
  return fail(syntax ? { code: 'icu_syntax', ...syntax } : { code: 'unrenderable' });
};

/** One item per locale and channel, in the order asked. */
export const previewItems = (
  template: PreviewTemplate,
  strings: readonly CopyRow[],
  input: PreviewInput,
  icuCheck: IcuCheck,
): PreviewItem[] => {
  const { values, linkProblem } = valuesOf(template, input);
  return input.locales.flatMap((locale) =>
    input.channels.map((channel): PreviewItem => {
      const part = (key: string) =>
        renderPart(pickCopy(strings, key, locale), values, linkProblem, icuCheck);
      // An e-mail takes the template's own subject and body when both are published, as delivery
      // chooses them (one shared function, P-0285).
      const keys =
        channel === 'email'
          ? chooseEmailCopy(
              { code: template.code, titleKey: template.title_key, bodyKey: template.body_key },
              (key) => pickCopy(strings, key, locale) !== null,
            )
          : { subjectKey: template.title_key, bodyKey: template.body_key };
      // An SMS is its body alone, as delivery sends it.
      const title = channel === 'sms' ? null : part(keys.subjectKey);
      const body = part(keys.bodyKey);
      return {
        locale,
        channel,
        title,
        body,
        sms_segments:
          channel === 'sms' && body.text !== null ? smsSegments(body.text).segments : null,
      };
    }),
  );
};

/** The subject prefix of a test send ([ADM A25]). */
export const TEST_PREFIX = '[TEST] ';

export type TestEmail =
  { ok: true; subject: string; text: string } | { ok: false; path: string; message: string };

const partMessage = (problem: PartProblem): string => {
  switch (problem.code) {
    case 'copy_missing':
      return 'No published copy in this locale or in en';
    case 'missing_value':
      return `No value for ${problem.name}`;
    case 'unrenderable':
      return 'Delivery cannot render this copy (not valid ICU, or a date or time argument)';
    case 'icu_syntax':
      return `The copy is not valid ICU: ${problem.message}`;
    case 'link_base_missing':
      return 'No link base is set for {link} (GAP-MOD11-20)';
  }
};

/**
 * A test send in one locale on one channel (P-1423 adds push and SMS to e-mail), or the first part
 * that does not render. E-mail and push have a title (`subject`) and a body; an SMS is its body
 * alone, as delivery sends it, and its text starts with the prefix instead.
 */
export type TestMessage =
  { ok: true; subject: string; text: string } | { ok: false; path: string; message: string };

export const testMessage = (
  template: PreviewTemplate,
  strings: readonly CopyRow[],
  input: Omit<PreviewInput, 'locales' | 'channels'> & {
    locale: string;
    channel: 'email' | 'push' | 'sms';
  },
  icuCheck: IcuCheck,
): TestMessage => {
  const [item] = previewItems(
    template,
    strings,
    { ...input, locales: [input.locale], channels: [input.channel] },
    icuCheck,
  );
  const parts = [
    ...(item!.title ? ([['title', item!.title]] as const) : []),
    ['body', item!.body] as const,
  ];
  for (const [field, part] of parts) {
    if (part.problem) {
      const path = part.problem.code === 'missing_value' ? `params.${part.problem.name}` : field;
      return { ok: false, path, message: partMessage(part.problem) };
    }
  }
  if (input.channel === 'sms') {
    const text = `${TEST_PREFIX}${item!.body.text!}`;
    return { ok: true, subject: text, text };
  }
  return { ok: true, subject: `${TEST_PREFIX}${item!.title!.text}`, text: item!.body.text! };
};

/** The e-mail of a test send in one locale, or the first part that does not render. */
export const testEmail = (
  template: PreviewTemplate,
  strings: readonly CopyRow[],
  input: Omit<PreviewInput, 'locales' | 'channels'> & { locale: string },
  icuCheck: IcuCheck,
): TestEmail => testMessage(template, strings, { ...input, channel: 'email' }, icuCheck);

/** Every key the copy of a template may be read from: its title and body, and its e-mail pair. */
export const copyKeysOf = (template: Pick<PreviewTemplate, 'code' | 'title_key' | 'body_key'>) => {
  const email = emailCopyKeys(template.code);
  return [template.title_key, template.body_key, email.subject, email.body];
};
