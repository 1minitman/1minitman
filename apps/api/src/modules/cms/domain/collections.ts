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
  if (table === 'stories') return storyIssues(merged);
  if (table === 'careers_jobs') return jobIssues(merged);
  return [];
};

/**
 * A story's photos are shown only when the couple agreed to photos (`ck_story_photos_scope`
 * [SQL]; P-0855).
 */
const storyIssues = (merged: Record<string, unknown>): ContentIssue[] => {
  const photos = Array.isArray(merged.photo_ids) ? merged.photo_ids : [];
  const scopes = Array.isArray(merged.consent_scopes) ? merged.consent_scopes : ['text'];
  return photos.length > 0 && !scopes.includes('photos')
    ? [contentIssue('photo_ids', 'photo_scope', 'The couple did not agree to photos')]
    : [];
};

/** A job's salary and apply method, as the `careers_jobs` CHECKs [SQL] want them (P-0855). */
const jobIssues = (merged: Record<string, unknown>): ContentIssue[] => {
  const out: ContentIssue[] = [];
  const min = merged.salary_min ?? null;
  const max = merged.salary_max ?? null;
  if (min !== null && max !== null && Number(max) < Number(min)) {
    out.push(contentIssue('salary_max', 'salary_range', 'At least the minimum salary'));
  }
  if ((min !== null || max !== null) && (!merged.salary_currency || !merged.salary_period)) {
    out.push(
      contentIssue('salary_currency', 'salary_terms', 'A salary needs its currency and period'),
    );
  }
  if (merged.apply_method === 'external_url' && !merged.external_url) {
    out.push(contentIssue('external_url', 'external_url', 'An external apply method needs a URL'));
  }
  return out;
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

/** The story fields both partners approved the text of (P-0855, Q2). */
const STORY_TEXT_FIELDS = ['title', 'body_md', 'pull_quote'] as const;

const changes = (row: Record<string, unknown>, fields: Record<string, unknown>, key: string) =>
  key in fields && JSON.stringify(fields[key] ?? null) !== JSON.stringify(row[key] ?? null);

/**
 * What an edit (a save or a restore) clears, because it no longer holds for the new version:
 * a press item's link check when its URL changes (rule 16, P-0854); a story's approved text when
 * its title, body or pull quote changes, so the couple approve the new text (Q2, P-0855); an
 * investor document's finance sign-off on any edit (Q5, P-0855).
 */
export const clearedByEdit = (
  table: ContentTable,
  row: Record<string, unknown>,
  fields: Record<string, unknown>,
): Record<string, unknown> => {
  if (table === 'press_items') return linkCheckCleared(table, row, fields);
  if (table === 'stories') {
    return STORY_TEXT_FIELDS.some((key) => changes(row, fields, key))
      ? { approved_text_version: null }
      : {};
  }
  if (table === 'investor_documents') {
    return Object.keys(fields).length > 0 && row.finance_signoff_by
      ? { finance_signoff_by: null }
      : {};
  }
  return {};
};

/** A journal category's `ETag`: the two fields an editor may change (it has no version). */
export const categoryToken = (row: { sort: number; is_active: boolean }): string =>
  `${row.sort}-${row.is_active ? 1 : 0}`;
