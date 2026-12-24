import {
  AdminDisputeSubmitSchema,
  AdminRefundCreateSchema,
  type AdminDisputeDetailSchema,
  type AdminDisputeSchema,
  type AdminRefundSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { AdminTransactionDetail } from './billing';

// Admin spec A20 "Refunds, disputes and chargebacks" (MOD-10-ADM-02, P-0890; TRX-665;
// coordinator rulings of 24 Dec 2026): what the console offers from the API's own rules (P-0519,
// P-0524, P-0525). A refund is of a succeeded or partly refunded purchase, renewal, upgrade or
// trial conversion, never more than was paid less the refunds asked for or made (rule 15); every
// admin refund waits for a second admin (rule 14); App Store purchases are refunded by Apple
// (rule 13). The reasons an admin picks are the create body's own (store and not-approved badge
// refunds are the system's). A dispute is Flutterwave's; it can be answered while it needs a
// response and is undecided, and declined with the evidence sections the admin keeps. Pure: the
// pages and their tests share it.

export type AdminRefund = z.infer<typeof AdminRefundSchema>;
export type AdminDispute = z.infer<typeof AdminDisputeSchema>;
export type AdminDisputeDetail = z.infer<typeof AdminDisputeDetailSchema>;
export type EvidenceSection = AdminDisputeDetail['evidence'][number];

/** `refunds.status` as the list filter takes it. */
export const REFUND_STATUSES = [
  'pending_approval',
  'pending',
  'processing',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];
/** The reasons an admin may give: the create body's enum. */
export const REFUND_REASONS = AdminRefundCreateSchema.shape.refund_reason.options;
export type RefundReason = (typeof REFUND_REASONS)[number];
export const DISPUTE_STATUSES = [
  'needs_response',
  'under_review',
  'won',
  'lost',
  'closed',
] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];
export const EVIDENCE_SECTIONS = AdminDisputeSubmitSchema.shape.sections.unwrap().element.options;
/** The decline's comment to Flutterwave: 5 to 500 characters. */
export const COMMENT_MIN = 5;
export const COMMENT_MAX = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  typeof value === 'string' && (values as readonly string[]).includes(value)
    ? (value as T)
    : undefined;

export interface RefundSearch {
  status?: RefundStatus;
  transaction_id?: string;
}
export const refundSearch = (raw: Record<string, unknown>): RefundSearch => {
  const search: RefundSearch = {};
  const status = oneOf(REFUND_STATUSES, raw.status);
  if (status) search.status = status;
  if (typeof raw.transaction_id === 'string' && UUID.test(raw.transaction_id)) {
    search.transaction_id = raw.transaction_id;
  }
  return search;
};

export interface DisputeSearch {
  status?: DisputeStatus;
}
export const disputeSearch = (raw: Record<string, unknown>): DisputeSearch => {
  const status = oneOf(DISPUTE_STATUSES, raw.status);
  return status ? { status } : {};
};

/** The new-refund page's search: the transaction to refund. */
export const newRefundSearch = (raw: Record<string, unknown>): { transaction_id?: string } =>
  typeof raw.transaction_id === 'string' && UUID.test(raw.transaction_id)
    ? { transaction_id: raw.transaction_id }
    : {};

/** Providers the API refunds (TRX-665 rule 13); anything else is answered `store_billed`. */
const REFUNDABLE_PROVIDERS = ['flutterwave', 'google_play'];
const REFUNDABLE_KINDS = ['purchase', 'renewal', 'upgrade', 'trial_conversion'];
const REFUNDABLE_STATUSES = ['succeeded', 'partially_refunded'];
/** A refund that still counts against what is left: anything not failed or cancelled. */
const counts = (status: string) => status !== 'failed' && status !== 'cancelled';

export type Refundability =
  | { ok: true; remainder: number; subscription: boolean }
  | { ok: false; why: 'app_store' | 'provider' | 'kind' | 'status' | 'nothing_left' };

/** Whether a payment can be refunded from the console, and how much is left to refund. */
export const refundability = (detail: AdminTransactionDetail): Refundability => {
  const { transaction, refunds } = detail;
  if (transaction.provider === 'app_store') return { ok: false, why: 'app_store' };
  if (!REFUNDABLE_PROVIDERS.includes(transaction.provider)) return { ok: false, why: 'provider' };
  if (!REFUNDABLE_KINDS.includes(transaction.kind)) return { ok: false, why: 'kind' };
  if (!REFUNDABLE_STATUSES.includes(transaction.status)) return { ok: false, why: 'status' };
  const asked = refunds
    .filter((refund) => counts(refund.status))
    .reduce((sum, refund) => sum + refund.amount_usd_cents, 0);
  const remainder = transaction.amount_usd_cents - asked;
  if (remainder <= 0) return { ok: false, why: 'nothing_left' };
  return { ok: true, remainder, subscription: transaction.subscription_id !== null };
};

const AMOUNT = /^\d{1,7}(\.\d{1,2})?$/;
/** "9.75" or "9" as cents; undefined when it is not a plain amount in dollars and cents. */
export const centsOf = (text: string): number | undefined => {
  const value = text.trim().replace(/^\$/, '');
  if (!AMOUNT.test(value)) return undefined;
  const [dollars = '0', cents = ''] = value.split('.');
  return Number(dollars) * 100 + Number(cents.padEnd(2, '0'));
};

export type AmountError =
  'admin.billing.refund_amount_invalid' | 'admin.billing.refund_amount_over';
/** The amount's error, if any: a plain amount over 0, at most what is left. */
export const amountError = (text: string, remainder: number): AmountError | undefined => {
  const cents = centsOf(text);
  if (cents === undefined || cents <= 0) return 'admin.billing.refund_amount_invalid';
  if (cents > remainder) return 'admin.billing.refund_amount_over';
  return undefined;
};

/** A dispute the admin can still answer: it needs a response and nobody has decided it. */
export const answerable = (dispute: Pick<AdminDispute, 'status' | 'decision'>) =>
  dispute.status === 'needs_response' && dispute.decision === null;

/** The sections a decline sends: those recorded and kept by the admin. */
export const keptSections = (
  sections: readonly EvidenceSection[],
  kept: ReadonlySet<string>,
): EvidenceSection['key'][] =>
  sections.filter((section) => section.recorded && kept.has(section.key)).map((s) => s.key);

/** The comment's length is within Flutterwave's 5 to 500 characters. */
export const commentOk = (comment: string) => {
  const length = comment.trim().length;
  return length >= COMMENT_MIN && length <= COMMENT_MAX;
};

/** A fact's value as text: numbers and words as they are, lists joined, nothing as a dash. */
export const factText = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.length === 0 ? '—' : value.map(factText).join(', ');
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};
