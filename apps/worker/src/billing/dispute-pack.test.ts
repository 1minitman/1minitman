import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { disputePackKey, disputePackLines, type DisputePackRow } from './dispute-pack';
import { renderInvoicePdf, renderTextPdf } from './invoice-pdf';

// P-1330 (TRX-1104; GAP-MOD10-81): the evidence pack's printed lines and the shared text writer.

const row = (sections: unknown): DisputePackRow => ({
  id: '0190a5a0-0000-7000-8000-0000000000d1',
  provider_dispute_id: 'cb-1001',
  reason: 'fraudulent',
  amount_usd_cents: 999,
  evidence_due_by: '2027-01-10T00:00:00Z',
  decided_at: '2027-01-02T09:30:00.000Z',
  evidence_sections: sections,
});

const SECTIONS = [
  {
    key: 'receipt',
    recorded: true,
    included: true,
    facts: { product_code: 'premium_monthly', amount_usd_cents: 999, invoice: null },
  },
  // Removed by the admin when declining: never printed.
  { key: 'purchase_context', recorded: true, included: false, facts: { ip_country: 'NG' } },
  {
    key: 'communications',
    recorded: true,
    included: true,
    facts: { tickets: [{ ref: 'T-0042', opened_at: '2026-12-20T10:00:00Z' }], count: 1 },
  },
];

describe('P-1330: the dispute evidence pack PDF', () => {
  test('prints the dispute row and only the kept sections, each fact by its path', () => {
    const { lines, fields } = disputePackLines(row(SECTIONS));
    const text = lines.map(([, line]) => line);
    expect(text).toContain('provider_dispute_id: cb-1001');
    expect(text).toContain('section: receipt');
    expect(text).toContain('receipt.product_code: premium_monthly');
    expect(text).toContain('receipt.invoice: none');
    expect(text).toContain('communications.tickets.0.ref: T-0042');
    expect(text.join('\n')).not.toContain('purchase_context');
    expect(text.join('\n')).not.toContain('ip_country');
    expect(fields).toEqual([
      'dispute_id',
      'provider_dispute_id',
      'reason',
      'amount_usd_cents',
      'evidence_due_by',
      'decided_at',
      'receipt.recorded',
      'receipt.product_code',
      'receipt.amount_usd_cents',
      'receipt.invoice',
      'communications.recorded',
      'communications.tickets.0.ref',
      'communications.tickets.0.opened_at',
      'communications.count',
    ]);
  });

  test('a pack that is not a list of sections prints the dispute row alone', () => {
    const { fields } = disputePackLines(row({ not: 'a list' }));
    expect(fields).toHaveLength(6);
  });

  test('a long value continues on the next line; nothing is cut', () => {
    const long = 'x'.repeat(200);
    const { lines } = disputePackLines(
      row([{ key: 'service', recorded: true, included: true, facts: { note: long } }]),
    );
    const joined = lines
      .map(([, l]) => l.trim())
      .filter((l) => l.startsWith('service.note') || /^x+$/.test(l))
      .join('')
      .replace('service.note: ', '');
    expect(joined).toBe(long);
  });

  test('deterministic, paginated, and the invoice PDF is unchanged byte for byte', () => {
    const pack = renderTextPdf(disputePackLines(row(SECTIONS)).lines);
    expect(renderTextPdf(disputePackLines(row(SECTIONS)).lines)).toEqual(pack);
    expect(new TextDecoder().decode(pack)).toContain('/Count 1');
    const many: [number, string][] = Array.from({ length: 80 }, (_, i) => [11, `line ${i}`]);
    const paged = new TextDecoder().decode(renderTextPdf(many));
    expect(paged).toContain('/Count 3');
    expect(paged).toContain('(line 79)');
    // The hash of this invoice before the writer was shared (P-1330).
    const invoice = renderInvoicePdf({
      number: '1MM-2026-R00001',
      issuedAt: new Date('2026-12-01T10:00:00Z'),
      sellerName: 'Seller',
      sellerRegNo: 'RC1',
      sellerAddress: 'Lagos',
      lineDescription: 'Premium monthly',
      subtotalUsdCents: 999,
      creditUsdCents: 100,
      totalUsdCents: 899,
      billedVia: 'flutterwave',
      productCode: 'premium_monthly',
      kind: 'purchase',
      locale: 'en',
      timeZone: 'Africa/Lagos',
    });
    expect(createHash('sha256').update(invoice).digest('hex')).toBe(
      'ef4b833d045a99680794f364c5a8f854239f61614dc420352b7ae8239f017128',
    );
  });

  test('the storage key names the dispute and its decision time', () => {
    expect(disputePackKey('d1', new Date('2027-01-02T09:30:00.000Z'))).toBe(
      'disputes/d1/evidence-1798882200000.pdf',
    );
  });
});
