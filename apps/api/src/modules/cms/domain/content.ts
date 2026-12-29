import {
  checkBlockContent,
  type CmsBlockRefusal,
  type CmsWorkflowStep,
  type FieldCode,
} from '@1minitman/contracts';

/*
 * A28 content rules (MOD-15-API-02, P-0571; TRX-356; plan §4.3 rules 2, 4, 5). Pure: the store
 * reads the rows, these decide.
 */

export type ContentStatus =
  'draft' | 'in_review' | 'approved' | 'scheduled' | 'published' | 'archived';

export type ContentTable =
  | 'site_pages'
  | 'site_blocks'
  // A29 collections (MOD-15-API-06a, P-0854).
  | 'faqs'
  | 'press_items'
  | 'journal_articles'
  // Stories, careers and investors (MOD-15-API-06b, P-0855).
  | 'stories'
  | 'careers_jobs'
  | 'investor_documents';

/**
 * The tables kept one row per locale; `press_items`, `careers_jobs` and `investor_documents` have
 * no locale (GAP-MOD15-06).
 */
export const LOCALISED_TABLES: ReadonlySet<ContentTable> = new Set([
  'site_pages',
  'site_blocks',
  'faqs',
  'journal_articles',
  'stories',
]);

/** A step's target status and the statuses it starts from (`content_workflow_guard()` [SQL]). */
export const STEPS: Record<
  CmsWorkflowStep,
  {
    from: readonly ContentStatus[];
    to: ContentStatus;
    revision: 'submit' | 'approve' | 'unpublish' | null;
  }
> = {
  submit: { from: ['draft'], to: 'in_review', revision: 'submit' },
  approve: { from: ['in_review'], to: 'approved', revision: 'approve' },
  return: { from: ['in_review', 'approved', 'scheduled'], to: 'draft', revision: null },
  // A due scheduled item publishes too; the guard refuses one not yet due (rule 2).
  publish: { from: ['approved', 'scheduled'], to: 'published', revision: null },
  schedule: { from: ['approved'], to: 'scheduled', revision: null },
  unpublish: { from: ['published'], to: 'archived', revision: 'unpublish' },
  archive: { from: ['draft', 'in_review', 'approved'], to: 'archived', revision: null },
};

/** An edit of an approved, scheduled or published item starts a new draft (B2). */
export const statusAfterEdit = (status: ContentStatus): ContentStatus =>
  status === 'approved' || status === 'scheduled' || status === 'published' ? 'draft' : status;

/** The `ETag` token of a content row: its version and status, so a workflow step stales it. */
export const contentToken = (row: { version: number; status: string }): string =>
  `${row.version}-${row.status}`;

/** One problem of a block or a set of sections, as a field error. */
export interface ContentIssue {
  path: string;
  /** A registry field code (`FieldErrorSchema`), never an ad-hoc one (P-0631). */
  code: FieldCode;
  /** The check's own name for what failed, kept in `message` too; tests assert on it. */
  reason: string;
  message: string;
}

/**
 * The registry field code for each content reason (P-0631, `api-coordinator` 16 Dec 2026): a
 * missing value is `required`, a malformed one `invalid_format`, a count out of bounds
 * `out_of_range`; every other content rule refuses a value as `not_allowed`.
 */
const CODE_OF_REASON: Readonly<Record<string, FieldCode>> = {
  invalid: 'invalid_format',
  raw_html: 'invalid_format',
  fallback_missing: 'required',
  media_alt: 'required',
  media_consent: 'required',
  story_consent: 'required',
  job_closes_at: 'required',
  too_many_ink_bands: 'out_of_range',
  h1_source: 'out_of_range',
  // Site settings and redirects (MOD-15-API-04, P-0579): a missing value or verification.
  required: 'required',
  unverified_number: 'required',
  // P-1187 (GAP-MOD15-39): a story photo is promoted only with the third-parties check ticked.
  third_parties_unchecked: 'required',
};

/** An issue with its registry code; the reason stays in the message. */
export const contentIssue = (path: string, reason: string, message: string): ContentIssue => ({
  path,
  code: CODE_OF_REASON[reason] ?? 'not_allowed',
  reason,
  message: `${message} [${reason}]`,
});

/** Issues as the API sends them: `FieldErrorSchema`'s path, code and message only. */
export const fieldErrorsOf = (issues: readonly ContentIssue[]) =>
  issues.map(({ path, code, message }) => ({ path, code, message }));

const refusalMessage: Record<Exclude<CmsBlockRefusal, 'invalid'>, string> = {
  unknown_kind: 'Not a block kind',
  kind_not_defined: 'This kind has no defined fields yet (GAP-MOD15-20)',
  kind_read_only: 'A legacy kind: read-only',
};

/** Checks one block's content (rule 4): the issues, under `prefix`. */
export const blockIssues = (kind: string, content: unknown, prefix = 'content'): ContentIssue[] => {
  const result = checkBlockContent(kind, content);
  if (result.ok) return [];
  if (result.reason !== 'invalid') {
    return [contentIssue('kind', result.reason, refusalMessage[result.reason])];
  }
  return (result.issues ?? []).map((issue) =>
    contentIssue([prefix, ...issue.path.map(String)].join('.'), 'invalid', issue.message),
  );
};

/** The block kinds that give a page its h1 ([WEB §6.4] rule 3). */
export const H1_KINDS = ['page_header', 'hero_promise'] as const;
/** At most this many `ink_band` sections on a page (rule 5). */
export const MAX_INK_BANDS = 2;

/** A section as checked: its surface, and the kind and content it shows. */
export interface SectionForCheck {
  surface: string;
  kind: string | null;
  /** Inline content only; a referenced block was checked when it was saved. */
  inline?: unknown;
}

/**
 * Rule 5 and rule 4 for a page's sections: inline content is valid for its kind, at most two
 * `ink_band` surfaces, and exactly one h1 source.
 */
export const sectionIssues = (sections: readonly SectionForCheck[]): ContentIssue[] => {
  const issues: ContentIssue[] = [];
  sections.forEach((section, i) => {
    if (section.kind === null) {
      issues.push(contentIssue(`sections.${i}.block_id`, 'not_found', 'No such block'));
    } else if (section.inline !== undefined) {
      issues.push(
        ...blockIssues(section.kind, section.inline, `sections.${i}.inline_content.content`),
      );
    }
  });
  const inkBands = sections.filter((section) => section.surface === 'ink_band').length;
  if (inkBands > MAX_INK_BANDS) {
    issues.push(
      contentIssue('sections', 'too_many_ink_bands', `At most ${MAX_INK_BANDS} ink_band sections`),
    );
  }
  const h1 = sections.filter(
    (section) => section.kind !== null && (H1_KINDS as readonly string[]).includes(section.kind),
  ).length;
  if (h1 !== 1) {
    issues.push(
      contentIssue('sections', 'h1_source', 'Exactly one page_header or hero_promise section'),
    );
  }
  return issues;
};

/** How a refusal by the database maps to a problem (plan §4.1 errors). */
export type DatabaseRefusal =
  | { code: 'illegal_state'; detail: string }
  | { code: 'permission'; detail: string }
  | { code: 'validation'; detail: string }
  | { code: 'duplicate'; detail: string };

/**
 * The content workflow's refusals [SQL]: a two-person rule breach is 403; a native review missing
 * is 422; a transition or schedule the guard refuses is 409; a slug or key in use, or a second
 * featured article, is 409 `duplicate`; a reference to a missing row is 422. Anything else is not
 * mapped (it propagates as a 500).
 */
export const mapDatabaseRefusal = (error: unknown): DatabaseRefusal | null => {
  // The driver's error is the `cause` of the query builder's; take the first that has a SQLSTATE.
  let found = error as { code?: unknown; message?: string; cause?: unknown } | undefined;
  while (found && typeof found.code !== 'string') {
    found = found.cause as typeof found;
  }
  const { code, message = '' } = (found ?? {}) as { code?: string; message?: string };
  if (code === '42501' && message.includes('two-person rule')) {
    return { code: 'permission', detail: 'The approver cannot be the last editor.' };
  }
  if (code === '23514' && message.includes('native-speaker review')) {
    return { code: 'validation', detail: 'A pcm or fr row needs a native-speaker review first.' };
  }
  if (code === '23514' && message.startsWith('content workflow:')) {
    return { code: 'illegal_state', detail: message.slice('content workflow: '.length) };
  }
  // One featured journal article at a time (`uq_journal_featured`; P-0854, Q6).
  if (code === '23505' && message.includes('uq_journal_featured')) {
    return { code: 'duplicate', detail: 'Another journal article is featured.' };
  }
  if (code === '23505') return { code: 'duplicate', detail: 'Already in use for this locale.' };
  // A reference to a row that does not exist (a category, an author, a media item; P-0854).
  if (code === '23503') {
    return { code: 'validation', detail: 'A referenced item does not exist.' };
  }
  return null;
};
