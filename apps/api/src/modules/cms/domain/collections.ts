import { CMS_JOURNAL_BODY_KINDS } from '@1minitman/contracts';
import { blockIssues, contentIssue, type ContentIssue, type ContentTable } from './content';

/*
 * The A29 collections' save rules (MOD-15-API-06a, P-0854; TRX-628). Pure: the store reads the
 * rows, these decide. What the database already refuses as a CHECK is checked here first, so the
 * caller gets a 422 with the field instead of a failed statement.
 */

/**
 * A journal article's body (Q2): each part is a kind of `CMS_JOURNAL_BODY_KINDS` (the catalogue's
 * text and image kinds) with content valid for that kind (rule 4).
 */
export const journalBodyIssues = (body: unknown): ContentIssue[] => {
  if (!Array.isArray(body)) return [contentIssue('body', 'invalid', 'A list of parts')];
  return body.flatMap((part, i) => {
    const { kind, content } = (part ?? {}) as { kind?: unknown; content?: unknown };
    if (typeof kind !== 'string' || !(CMS_JOURNAL_BODY_KINDS as readonly string[]).includes(kind)) {
      return [
        contentIssue(
          `body.${i}.kind`,
          'not_article_kind',
          `An article body holds ${CMS_JOURNAL_BODY_KINDS.join(' or ')} parts only`,
        ),
      ];
    }
    return blockIssues(kind, content, `body.${i}.content`);
  });
};

/**
 * A collection row as it would be after a save (the stored row with the new fields over it): the
 * issues the save must refuse. A press logo needs its permission (`CHECK (logo_id IS NULL OR
 * logo_permission)`; rule 16's second half); an article body is checked part by part.
 */
export const collectionIssues = (
  table: ContentTable,
  merged: Record<string, unknown>,
  changed: Record<string, unknown>,
): ContentIssue[] => {
  if (table === 'press_items') {
    return merged.logo_id && merged.logo_permission !== true
      ? [contentIssue('logo_permission', 'logo_permission', 'A logo shows only with permission')]
      : [];
  }
  if (table === 'journal_articles' && changed.body !== undefined) {
    return journalBodyIssues(changed.body);
  }
  return [];
};

/**
 * A press edit that changes the URL clears the last link check (Q1): the new link has not been
 * checked, so a coverage item cannot publish on the old one's answer.
 */
export const linkCheckCleared = (
  table: ContentTable,
  row: Record<string, unknown>,
  fields: Record<string, unknown>,
): Record<string, unknown> =>
  table === 'press_items' && 'url' in fields && (fields.url ?? null) !== (row.url ?? null)
    ? { link_status: null, link_checked_at: null }
    : {};

/** A journal category's `ETag`: the two fields an editor may change (it has no version). */
export const categoryToken = (row: { sort: number; is_active: boolean }): string =>
  `${row.sort}-${row.is_active ? 1 : 0}`;
