import {
  APP_LOCALES,
  LEGAL_COUNSEL_KINDS,
  LEGAL_DIFF_FIELDS,
  LEGAL_DIFF_SETTINGS,
  LEGAL_REACCEPT_MIN_DAYS,
  type FieldCode,
  type ProblemCode,
} from '@1minitman/contracts';

// The rules of A30 legal authoring that need no database (MOD-16-API-01; MOD-16 plan §4.3 rules
// 3–7; [ADM A30]; TRX-360): what a publish request must satisfy, the source diff of two versions,
// and the consent kind a document is accepted under.

const DAY_MS = 86_400_000;

/** What the publish rules read of the row asked to be published. */
export interface PublishCandidate {
  kind: string;
  locale: string;
  status: string;
  fallbackToEn: boolean;
  nativeReviewedAt: Date | null;
  counselReviewRef: string | null;
  isMaterialChange: boolean;
  reacceptFrom: Date | null;
}

/** Another locale's row of the same kind and version. */
export interface PublishSibling {
  locale: string;
}

export interface PublishRefusal {
  code: ProblemCode;
  details?: Record<string, unknown>;
}

interface FieldError {
  path: string;
  code: FieldCode;
  message: string;
}

/**
 * Rules 1, 4, 6 and 7 and the `offer_terms` flag, on the row as it is now; null when it may be
 * published. Asked when the request is made and again when it is approved, so `now` is the time
 * of either: the publish happens at approval, and `reaccept_from` must still be 14 days ahead then.
 * State refusals come first; the field errors are answered together in one 422.
 */
export const publishRefusal = (
  doc: PublishCandidate,
  siblings: readonly PublishSibling[],
  context: { now: Date; offersEnabled: boolean },
): PublishRefusal | null => {
  if (doc.status === 'published') {
    return {
      code: 'already_published',
      details: { detail: 'This version is published; a change is a new version.' },
    };
  }
  if (doc.status !== 'draft') {
    return { code: 'illegal_state', details: { detail: `A ${doc.status} row is not published.` } };
  }
  if (doc.kind === 'offer_terms' && !context.offersEnabled) {
    return {
      code: 'illegal_state',
      details: { detail: 'Offer terms are not published while offers.enabled is off (OD-01).' },
    };
  }
  const errors: FieldError[] = [];
  if (doc.fallbackToEn) {
    errors.push({
      path: 'fallback_to_en',
      code: 'not_allowed',
      message: 'This locale is marked to show English; it is not published itself',
    });
  }
  if (doc.locale !== 'en' && doc.nativeReviewedAt === null) {
    errors.push({
      path: 'native_reviewed_at',
      code: 'required',
      message: 'A pcm or fr version needs a native-speaker review before it is published',
    });
  }
  if ((LEGAL_COUNSEL_KINDS as readonly string[]).includes(doc.kind) && !doc.counselReviewRef) {
    errors.push({
      path: 'counsel_review_ref',
      code: 'required',
      message: 'This kind needs the counsel review reference before it is published (OD-10)',
    });
  }
  const present = new Set([doc.locale, ...siblings.map((s) => s.locale)]);
  const missing = APP_LOCALES.filter((locale) => !present.has(locale));
  if (missing.length > 0) {
    errors.push({
      path: 'locale',
      code: 'required',
      message: `No ${missing.join(', ')} row of this version: add one, or one marked fallback_to_en`,
    });
  }
  if (doc.isMaterialChange) {
    if (doc.reacceptFrom === null) {
      errors.push({
        path: 'reaccept_from',
        code: 'required',
        message: 'A material change needs the date members are asked to accept it from',
      });
    } else if (
      doc.reacceptFrom.getTime() <
      context.now.getTime() + LEGAL_REACCEPT_MIN_DAYS * DAY_MS
    ) {
      errors.push({
        path: 'reaccept_from',
        code: 'out_of_range',
        message: `Must be at least ${LEGAL_REACCEPT_MIN_DAYS} days after publishing`,
      });
    }
  }
  return errors.length > 0 ? { code: 'validation', details: { errors } } : null;
};

/** The consent kind members accept a document under (`consent_kind_t`), or null for none. */
export const consentKindOf = (kind: string): 'terms' | 'privacy' | 'guidelines' | null =>
  kind === 'terms' || kind === 'privacy' || kind === 'guidelines' ? kind : null;

// ------------------------------------------------------------------------------------- diff

export interface DiffLine {
  op: 'equal' | 'add' | 'remove';
  text: string;
}

/**
 * Above this many cells (lines left × lines right, after the common start and end are taken off)
 * the middle is shown as removed then added, not aligned: still a true diff, not a minimal one.
 */
export const DIFF_CELL_LIMIT = 4_000_000;

const splitLines = (text: string): string[] => (text === '' ? [] : text.split('\n'));

/** A line diff: the common start and end, and a longest-common-subsequence alignment between. */
export const lineDiff = (before: string, after: string): DiffLine[] => {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const head = a.slice(0, start).map((text): DiffLine => ({ op: 'equal', text }));
  const tail = a.slice(endA).map((text): DiffLine => ({ op: 'equal', text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  return [...head, ...alignMiddle(midA, midB), ...tail];
};

const alignMiddle = (a: string[], b: string[]): DiffLine[] => {
  const removed = a.map((text): DiffLine => ({ op: 'remove', text }));
  const added = b.map((text): DiffLine => ({ op: 'add', text }));
  if (a.length === 0 || b.length === 0 || a.length * b.length > DIFF_CELL_LIMIT) {
    return [...removed, ...added];
  }
  const width = b.length + 1;
  // lcs[i * width + j]: the longest common subsequence of a[i..] and b[j..].
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: 'equal', text: a[i]! });
      i += 1;
      j += 1;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      out.push({ op: 'remove', text: a[i]! });
      i += 1;
    } else {
      out.push({ op: 'add', text: b[j]! });
      j += 1;
    }
  }
  for (; i < a.length; i += 1) out.push({ op: 'remove', text: a[i]! });
  for (; j < b.length; j += 1) out.push({ op: 'add', text: b[j]! });
  return out;
};

/** The fields of a version the diff compares. */
export interface DiffSide {
  title: string;
  short_version_md: string;
  body_md: string;
  version: string | null;
  is_material_change: boolean;
  effective_at: string | null;
  reaccept_from: string | null;
  change_summary: string | null;
  counsel_review_ref: string | null;
  fallback_to_en: boolean;
}

const EMPTY_SIDE: DiffSide = {
  title: '',
  short_version_md: '',
  body_md: '',
  version: null,
  is_material_change: false,
  effective_at: null,
  reaccept_from: null,
  change_summary: null,
  counsel_review_ref: null,
  fallback_to_en: false,
};

/** `GET /legal/{id}/diff`: `against` (or nothing) on the left, `current` on the right. */
export const diffVersions = (against: DiffSide | null, current: DiffSide) => {
  const left = against ?? EMPTY_SIDE;
  const fields = LEGAL_DIFF_FIELDS.map((field) => {
    const lines = lineDiff(left[field], current[field]);
    const added = lines.filter((line) => line.op === 'add').length;
    const removed = lines.filter((line) => line.op === 'remove').length;
    return { field, changed: added + removed > 0, added, removed, lines };
  });
  const settings = LEGAL_DIFF_SETTINGS.filter((field) => left[field] !== current[field]).map(
    (field) => ({ field, before: left[field] ?? null, after: current[field] ?? null }),
  );
  const parts = [
    ...fields
      .filter((f) => f.changed)
      .map((f) =>
        f.field === 'title' ? 'title changed' : `${f.field}: +${f.added} −${f.removed} lines`,
      ),
    ...settings.map((s) => `${s.field} changed`),
  ];
  return { fields, settings, summary: parts.length > 0 ? parts.join('; ') : 'No change' };
};
