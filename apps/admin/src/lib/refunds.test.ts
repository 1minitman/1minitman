import { describe, expect, it } from 'vitest';
import type { AdminTransactionDetail } from './billing';
import {
  amountError,
  answerable,
  centsOf,
  commentOk,
  disputeSearch,
  EVIDENCE_SECTIONS,
  factText,
  keptSections,
  newRefundSearch,
  REFUND_REASONS,
  refundability,
  refundSearch,
  type EvidenceSection,
} from './refunds';

// P-0890: what A20 offers, as the API's own rules would let it through.

const TX = '0191a2b3-c4d5-7e6f-8a9b-820000000001';
const detail = (
  over: Partial<AdminTransactionDetail['transaction']> = {},
  refunds: AdminTransactionDetail['refunds'] = [],
): AdminTransactionDetail =>
  ({
    transaction: {
      id: TX,
      user_id: '0191a2b3-c4d5-7e6f-8a9b-8d00000abcd1',
      subscription_id: '0191a2b3-c4d5-7e6f-8a9b-810000000001',
      product: 'gold_monthly',
      provider: 'flutterwave',
      provider_transaction_id: 'flw-1',
      environment: 'production',
      kind: 'renewal',
      status: 'succeeded',
      amount_usd_cents: 975,
      proration_credit_usd_cents: 0,
      charged_amount_minor: null,
      charged_currency: null,
      charged_display: null,
      payment_method: 'card',
      three_ds_required: null,
      failure_code: null,
      fulfilment_pending_at: null,
      occurred_at: '2026-12-20T09:00:00.000Z',
      ...over,
    },
    invoice: null,
    refunds,
  }) as AdminTransactionDetail;
const refund = (amount: number, status: string) => ({
  id: '0191a2b3-c4d5-7e6f-8a9b-860000000001',
  amount_usd_cents: amount,
  status,
  reason: 'goodwill',
  created_at: '2026-12-21T09:00:00.000Z',
});

describe('refundability (rules 13 and 15)', () => {
  it('a succeeded renewal on a plan: all of it, with the plan choice', () => {
    expect(refundability(detail())).toEqual({ ok: true, remainder: 975, subscription: true });
  });

  it('less the refunds asked for or made; failed and cancelled ones do not count', () => {
    expect(
      refundability(
        detail({ status: 'partially_refunded' }, [
          refund(300, 'succeeded'),
          refund(100, 'pending_approval'),
          refund(500, 'failed'),
          refund(500, 'cancelled'),
        ]),
      ),
    ).toEqual({ ok: true, remainder: 575, subscription: true });
    expect(refundability(detail({}, [refund(975, 'processing')]))).toEqual({
      ok: false,
      why: 'nothing_left',
    });
  });

  it('a Black Badge is not a plan', () => {
    expect(
      refundability(detail({ product: 'black_badge', kind: 'purchase', subscription_id: null })),
    ).toEqual({ ok: true, remainder: 975, subscription: false });
  });

  it('Apple refunds App Store purchases; refunds, chargebacks and failed payments are not refundable', () => {
    expect(refundability(detail({ provider: 'app_store' }))).toEqual({
      ok: false,
      why: 'app_store',
    });
    expect(refundability(detail({ kind: 'refund' }))).toEqual({ ok: false, why: 'kind' });
    expect(refundability(detail({ kind: 'chargeback' }))).toEqual({ ok: false, why: 'kind' });
    expect(refundability(detail({ status: 'failed' }))).toEqual({ ok: false, why: 'status' });
    expect(refundability(detail({ status: 'refunded' }))).toEqual({ ok: false, why: 'status' });
    expect(refundability(detail({ provider: 'google_play' }))).toMatchObject({ ok: true });
    expect(refundability(detail({ provider: 'stripe' }))).toEqual({ ok: false, why: 'provider' });
    expect(refundability(detail({ provider: 'crypto' }))).toEqual({ ok: false, why: 'provider' });
  });
});

describe('the amount', () => {
  it('dollars and cents as cents', () => {
    expect(['9.75', '$9.75', ' 9 ', '0.5', '1234567.89'].map(centsOf)).toEqual([
      975, 975, 900, 50, 123456789,
    ]);
    expect(['', '9.755', '-1', '1e3', '9,75', 'ten'].map(centsOf)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('over 0 and at most what is left', () => {
    expect(amountError('9.75', 975)).toBeUndefined();
    expect(amountError('0.01', 975)).toBeUndefined();
    expect(amountError('9.76', 975)).toBe('admin.billing.refund_amount_over');
    expect(amountError('0', 975)).toBe('admin.billing.refund_amount_invalid');
    expect(amountError('nine', 975)).toBe('admin.billing.refund_amount_invalid');
  });

  it('the reasons are the create body’s, never the system’s', () => {
    expect(REFUND_REASONS).toEqual(['customer_request', 'duplicate', 'service_issue', 'goodwill']);
  });
});

describe('searches', () => {
  it('keeps a known status and a transaction id; drops the rest', () => {
    expect(refundSearch({ status: 'pending_approval', transaction_id: TX, x: 1 })).toEqual({
      status: 'pending_approval',
      transaction_id: TX,
    });
    expect(refundSearch({ status: 'lost', transaction_id: 'abc' })).toEqual({});
    expect(disputeSearch({ status: 'lost' })).toEqual({ status: 'lost' });
    expect(disputeSearch({ status: 'pending' })).toEqual({});
    expect(newRefundSearch({ transaction_id: TX })).toEqual({ transaction_id: TX });
    expect(newRefundSearch({ transaction_id: 'x' })).toEqual({});
  });
});

describe('disputes', () => {
  it('answerable while it needs a response and nobody decided', () => {
    expect(answerable({ status: 'needs_response', decision: null })).toBe(true);
    expect(answerable({ status: 'needs_response', decision: 'accepted' })).toBe(false);
    expect(answerable({ status: 'under_review', decision: null })).toBe(false);
    expect(answerable({ status: 'lost', decision: null })).toBe(false);
  });

  it('a decline sends the recorded sections the admin kept, in the pack’s order', () => {
    const sections = EVIDENCE_SECTIONS.map((key): EvidenceSection => ({
      key,
      recorded: key !== 'communications',
      included: true,
      facts: {},
    }));
    expect(keptSections(sections, new Set(['three_ds', 'receipt', 'communications']))).toEqual([
      'receipt',
      'three_ds',
    ]);
    expect(keptSections(sections, new Set())).toEqual([]);
  });

  it('the comment is 5 to 500 characters, trimmed', () => {
    expect(commentOk('Service was used')).toBe(true);
    expect(commentOk('  no ')).toBe(false);
    expect(commentOk('abcd')).toBe(false);
    expect(commentOk(' abcde ')).toBe(true);
    expect(commentOk('x'.repeat(500))).toBe(true);
    expect(commentOk('x'.repeat(501))).toBe(false);
  });

  it('facts as text', () => {
    expect([3, 'NG', true, false, null, '', ['a', 'b'], [], { a: 1 }].map(factText)).toEqual([
      '3',
      'NG',
      'yes',
      'no',
      '—',
      '—',
      'a, b',
      '—',
      '{"a":1}',
    ]);
  });
});
