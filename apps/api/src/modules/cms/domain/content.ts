import {
  checkBlockContent,
  type CmsBlockRefusal,
  type CmsWorkflowStep,
} from '@1minitman/contracts';

/*
 * A28 content rules (MOD-15-API-02, P-0571; TRX-356; plan §4.3 rules 2, 4, 5). Pure: the store
 * reads the rows, these decide.
 */

export type ContentStatus =
  'draft' | 'in_review' | 'approved' | 'scheduled' | 'published' | 'archived';

export type ContentTable = 'site_pages' | 'site_blocks';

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
  code: string;
  message: string;
}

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
    return [{ path: 'kind', code: result.reason, message: refusalMessage[result.reason] }];
  }
  return (result.issues ?? []).map((issue) => ({
    path: [prefix, ...issue.path.map(String)].join('.'),
    code: 'invalid',
    message: issue.message,
  }));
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
      issues.push({ path: `sections.${i}.block_id`, code: 'not_found', message: 'No such block' });
    } else if (section.inline !== undefined) {
      issues.push(
        ...blockIssues(section.kind, section.inline, `sections.${i}.inline_content.content`),
      );
    }
  });
  const inkBands = sections.filter((section) => section.surface === 'ink_band').length;
  if (inkBands > MAX_INK_BANDS) {
    issues.push({
      path: 'sections',
      code: 'too_many_ink_bands',
      message: `At most ${MAX_INK_BANDS} ink_band sections`,
    });
  }
  const h1 = sections.filter(
    (section) => section.kind !== null && (H1_KINDS as readonly string[]).includes(section.kind),
  ).length;
  if (h1 !== 1) {
    issues.push({
      path: 'sections',
      code: 'h1_source',
      message: 'Exactly one page_header or hero_promise section',
    });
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
 * is 422; a transition or schedule the guard refuses is 409; a slug or key in use is 409
 * `duplicate`. Anything else is not mapped (it propagates as a 500).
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
  if (code === '23505') return { code: 'duplicate', detail: 'Already in use for this locale.' };
  return null;
};
