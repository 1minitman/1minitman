import { ProblemError } from '../../../platform/errors';

// The rules of a website contact submission and safety report (MOD-14-API-07, P-0565; TRX-350;
// MOD-14 plan rules 15–20; rulings of api-coordinator, 15 Dec 2026): the limits of migration 0163,
// which uploads a form may attach, and where a stored row is routed.

/** The two forms: a contact submission, or a safety report (`kind = 'safety'`). */
export type ContactForm = 'contact' | 'safety';

/** The config keys of migration 0163 and their seeded values. */
export const CONTACT_KEYS = {
  retentionMonths: ['contact.retention_months', 24],
  maxAttachments: ['contact.max_attachments', 3],
  safetyMaxAttachments: ['contact.safety_max_attachments', 5],
} as const;

/** Rule 20's caps and the retention's seeded bounds: no config edit goes past them. */
const BOUNDS = {
  retentionMonths: { min: 1, max: 120 },
  maxAttachments: { min: 0, max: 3 },
  safetyMaxAttachments: { min: 0, max: 5 },
} as const;

export interface ContactLimits {
  retentionMonths: number;
  maxAttachments: number;
  safetyMaxAttachments: number;
}

const bounded = (value: unknown, key: keyof typeof BOUNDS): number => {
  const { min, max } = BOUNDS[key];
  return typeof value === 'number' && Number.isInteger(value)
    ? Math.min(max, Math.max(min, value))
    : CONTACT_KEYS[key][1];
};

/** The limits from the config values; a value that is not a whole number takes the seeded one. */
export const parseContactLimits = (
  values: Record<keyof ContactLimits, unknown>,
): ContactLimits => ({
  retentionMonths: bounded(values.retentionMonths, 'retentionMonths'),
  maxAttachments: bounded(values.maxAttachments, 'maxAttachments'),
  safetyMaxAttachments: bounded(values.safetyMaxAttachments, 'safetyMaxAttachments'),
});

/** Every refusal of the list is `not_allowed` on `upload_ids` (coordinator, 15 Dec 2026). */
const uploadsRefused = (message: string) =>
  new ProblemError('validation', {
    errors: [{ path: 'upload_ids', code: 'not_allowed', message }],
  });

/** The count against the form's cap and no id twice (422), before anything is read. */
export const checkUploadList = (
  form: ContactForm,
  ids: readonly string[],
  limits: ContactLimits,
) => {
  const cap = form === 'safety' ? limits.safetyMaxAttachments : limits.maxAttachments;
  if (ids.length > cap) throw uploadsRefused(`At most ${cap} files`);
  if (new Set(ids).size !== ids.length) throw uploadsRefused('A file is listed twice');
};

/** A `web_uploads` row as the form sees it. */
export type UploadRow = {
  id: string;
  purpose: string;
  scanStatus: 'pending' | 'clean' | 'infected' | 'rejected_type';
  attached: boolean;
};

export interface UploadPlan {
  /** Rows to mark attached to the submission, so no other form can take them. */
  attach: string[];
  /** Ids for `attachment_ids`: the clean files, the only ones staff may open (rule 20). */
  record: string[];
}

/**
 * Which uploads a form takes. Every id must be an unattached upload for this form (422). A contact
 * form takes only clean files (409 `media_not_ready` otherwise, STD-13). A safety report is never
 * refused for a file: clean ones are attached and recorded, pending ones attached (kept from reuse)
 * and opened only once the scan clears them (GAP-MOD14-33), infected or wrong-type ones left out.
 */
export const planUploads = (
  form: ContactForm,
  ids: readonly string[],
  rows: readonly UploadRow[],
): UploadPlan => {
  const purpose = form === 'safety' ? 'safety_evidence' : 'contact_attachment';
  const byId = new Map(rows.map((row) => [row.id, row]));
  const plan: UploadPlan = { attach: [], record: [] };
  for (const id of ids) {
    const row = byId.get(id);
    if (!row || row.purpose !== purpose) throw uploadsRefused('A file was not found');
    if (row.attached) throw uploadsRefused('A file is already used');
    if (form === 'contact' && row.scanStatus !== 'clean') throw new ProblemError('media_not_ready');
    if (row.scanStatus === 'clean') plan.record.push(id);
    if (row.scanStatus === 'clean' || row.scanStatus === 'pending') plan.attach.push(id);
  }
  return plan;
};

/** Where a stored row goes (rule 17); `held` rows go nowhere until staff review them. */
export interface RoutingPlan {
  ticket: 'web_form' | 'safety' | null;
  safetyCase: boolean;
  ack: 'W04' | 'W05' | null;
}

export const planRouting = (input: {
  form: ContactForm;
  kind: string;
  hasEmail: boolean;
  urgent: boolean;
  held: boolean;
}): RoutingPlan => {
  if (input.form === 'contact') {
    return { ticket: input.kind === 'support' ? 'web_form' : null, safetyCase: false, ack: 'W04' };
  }
  // Held over `public.forms`: no ticket and no W05, but an urgent report still opens its case, so
  // the urgent path is never silent in a flood (coordinator, 15 Dec 2026; GAP-MOD14-36).
  if (input.held) return { ticket: null, safetyCase: input.urgent, ack: null };
  return {
    // A ticket needs a member or an address (support_tickets CHECK): none for an anonymous report
    // (GAP-MOD14-32).
    ticket: input.hasEmail ? 'safety' : null,
    safetyCase: input.urgent,
    ack: input.hasEmail ? 'W05' : null,
  };
};
