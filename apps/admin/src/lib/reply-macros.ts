import type { SupportReplyMacroSchema } from '@1minitman/contracts';
import type { z } from 'zod';

// Insert macro in a ticket's reply composer (MOD-14-ADM, P-0761; GAP-MOD14-62): the agent picks an
// active support macro; the console takes its text in the member's locale (English when the member
// has none or the macro lacks that locale) and puts the member's nickname for `{nickname}`. Any
// `{word}` still in the reply (no nickname known, or typed by hand) keeps Send disabled: a member
// never receives a raw placeholder.

export type ReplyMacro = z.infer<typeof SupportReplyMacroSchema>;
export type MacroLocale = 'en' | 'pcm' | 'fr';

/** The macro's text for this member: their locale if the macro has it, else English. */
export const macroText = (macro: ReplyMacro, locale: MacroLocale | null): string => {
  const localised = locale ? macro.body[locale] : undefined;
  return localised && localised.trim() !== '' ? localised : macro.body.en;
};

/** The text with every `{nickname}` filled; left as it is when the nickname is unknown. */
export const fillNickname = (text: string, nickname: string | null): string =>
  nickname ? text.split('{nickname}').join(nickname) : text;

/** The macro as it goes into this member's reply. */
export const filledMacro = (
  macro: ReplyMacro,
  member: { member_nickname: string | null; member_locale: MacroLocale | null },
): string => fillNickname(macroText(macro, member.member_locale), member.member_nickname);

/** The placeholders still in a reply: `{nickname}`, or any other `{word}`. */
export const placeholdersIn = (text: string): string[] => [
  ...new Set([...text.matchAll(/\{[A-Za-z_]\w{0,39}\}/g)].map((match) => match[0])),
];

/**
 * The draft with `insert` put at the selection (replacing only a selected range, never the rest),
 * and where the caret goes after it.
 */
export const insertAt = (
  draft: string,
  insert: string,
  start = draft.length,
  end = start,
): { text: string; caret: number } => {
  const from = Math.max(0, Math.min(start, draft.length));
  const to = Math.max(from, Math.min(end, draft.length));
  const text = draft.slice(0, from) + insert + draft.slice(to);
  return { text, caret: from + insert.length };
};
