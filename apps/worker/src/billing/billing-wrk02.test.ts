import { describe, expect, test } from 'bun:test';
import type { ProviderSubscriber } from '@1minitman/billing';
import { rangeOf, storeDifferences, type OurCharge } from './billing-reconcile';
import {
  chargeLine,
  dollars,
  invoiceLines,
  pdfText,
  renderInvoicePdf,
  type InvoiceTranslator,
} from './invoice-pdf';
import { invoiceKey, lineDescription, placeholderNumber } from './invoices';
import { capOf } from './lapse-purge';

// MOD-10-WRK-02 (P-0526; TRX-313): the pure parts, without a database.

describe('invoice PDF', () => {
  const doc = {
    number: '1MM-2026-R00042',
    issuedAt: new Date('2026-12-15T10:00:00Z'),
    sellerName: '1MINITMAN DATING SERVICES',
    sellerRegNo: '9997907',
    sellerAddress: 'Block 9 Flat G, FHS Zuba, Abuja, FCT',
    lineDescription: 'Gold, monthly (upgrade)',
    subtotalUsdCents: 975,
    creditUsdCents: 167,
    totalUsdCents: 808,
    billedVia: 'flutterwave',
  };

  test('dollars from cents', () => {
    expect(dollars(808)).toBe('$8.08');
    expect(dollars(5)).toBe('$0.05');
    expect(dollars(100)).toBe('$1.00');
    expect(() => dollars(-1)).toThrow();
    expect(() => dollars(1.5)).toThrow();
  });

  test('text is escaped and kept to Latin-1', () => {
    expect(pdfText('a (b) \\ c')).toBe('(a \\(b\\) \\\\ c)');
    expect(pdfText('é')).toBe('(\\351)');
    expect(pdfText('₦\n')).toBe('(??)');
  });

  test('the lines carry the seller, number, amounts and payment route; no credit line without one', () => {
    const lines = invoiceLines(doc).map(([, t]) => t);
    expect(lines).toContain('Number: 1MM-2026-R00042');
    expect(lines).toContain('Date: 15 Dec 2026');
    expect(lines).toContain('Registration number: 9997907');
    expect(lines).toContain('Subtotal: $9.75');
    expect(lines).toContain('Credit: -$1.67');
    expect(lines).toContain('Total: $8.08 (USD)');
    expect(lines).toContain('Paid through: Card or bank (Flutterwave)');
    const plain = invoiceLines({ ...doc, creditUsdCents: 0, subtotalUsdCents: 808 }).map(
      ([, t]) => t,
    );
    expect(plain.some((t) => t.startsWith('Credit'))).toBe(false);
  });

  test('a well-formed, deterministic PDF whose xref offsets point at its objects', () => {
    const bytes = renderInvoicePdf(doc);
    expect(renderInvoicePdf(doc)).toEqual(bytes);
    const text = new TextDecoder().decode(bytes);
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.endsWith('%%EOF\n')).toBe(true);
    const startxref = Number(/startxref\n(\d+)\n/.exec(text)![1]);
    expect(text.slice(startxref, startxref + 4)).toBe('xref');
    const offsets = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) =>
      Number(m[1]),
    );
    expect(offsets.length).toBe(5);
    offsets.forEach((offset, i) =>
      expect(text.slice(offset).startsWith(`${i + 1} 0 obj`)).toBe(true),
    );
    const length = Number(/\/Length (\d+) >>\nstream\n/.exec(text)![1]);
    const start = text.indexOf('stream\n') + 'stream\n'.length;
    expect(text.slice(start + length, start + length + 10)).toBe('\nendstream');
  });

  // P-1083 (TRX-859; 1MM-STD-17 §6).
  const charge = { ...doc, productCode: 'gold_monthly', kind: 'upgrade' };

  test('P-1083: the labels and names come from invoice.*; the date in the member’s locale and zone', () => {
    const english = invoiceLines({ ...charge, locale: 'en', timeZone: 'Africa/Lagos' });
    expect(english.map(([, t]) => t)).toEqual([
      'Receipt',
      'Number: 1MM-2026-R00042',
      'Date: 15 Dec 2026',
      '',
      '1MINITMAN DATING SERVICES',
      'Registration number: 9997907',
      'Block 9 Flat G, FHS Zuba, Abuja, FCT',
      '',
      'Gold, monthly (upgrade)',
      'Subtotal: $9.75',
      'Credit: -$1.67',
      'Total: $8.08 (USD)',
      'Paid through: Card or bank (Flutterwave)',
    ]);
    // fr has no reviewed strings: English labels, a French date; 10:00 UTC is still the 15th in
    // Lagos, but a member in Kiritimati (UTC+14) is already on the 16th.
    const french = invoiceLines({ ...charge, locale: 'fr', timeZone: 'Pacific/Kiritimati' });
    expect(french.map(([, t]) => t)).toEqual(
      english.map(([, t]) => (t === 'Date: 15 Dec 2026' ? 'Date: 16 déc. 2026' : t)),
    );
    expect(chargeLine('black_badge', 'trial_conversion')).toBe(
      'Black Badge (first payment after the trial)',
    );
    expect(chargeLine('mystery', 'other')).toBe('mystery (other)');
  });

  test('P-1083: French text renders in WinAnsi (é, à, ç, ’, œ), with no "?"', () => {
    const fr: Record<string, string> = {
      'invoice.title': 'Reçu',
      'invoice.number': 'Numéro :',
      'invoice.date': 'Date :',
      'invoice.regNo': 'Numéro d’immatriculation :',
      'invoice.subtotal': 'Sous-total :',
      'invoice.credit': 'Avoir :',
      'invoice.total': 'Total :',
      'invoice.paidThrough': 'Réglé par :',
      'invoice.billedVia.flutterwave': 'Carte ou virement (Flutterwave)',
      'invoice.product.gold_monthly': 'Gold, au mois',
      'invoice.kind.upgrade': 'passage à l’offre supérieure, cœur',
    };
    const t: InvoiceTranslator = (key) => fr[key] ?? key;
    const lines = invoiceLines({ ...charge, locale: 'fr' }, t).map(([, text]) => text);
    expect(lines[0]).toBe('Reçu');
    expect(lines).toContain('Gold, au mois (passage à l’offre supérieure, cœur)');
    expect(lines).toContain('Date : 15 déc. 2026');
    const text = new TextDecoder().decode(renderInvoicePdf({ ...charge, locale: 'fr' }, t));
    const stream = text.slice(text.indexOf('stream\n'), text.indexOf('endstream'));
    expect(stream).toContain('(Re\\347u)');
    expect(stream).toContain('(Num\\351ro d\\222immatriculation : 9997907)');
    expect(stream).toContain('\\340 l\\222offre sup\\351rieure, c\\234ur');
    expect(stream).toContain('(Date : 15 d\\351c. 2026)');
    expect(stream.includes('?')).toBe(false);
    expect(pdfText('’œ€\u202f')).toBe('(\\222\\234\\200\\240)');
  });
});

describe('invoice numbers and keys', () => {
  test('the placeholder matches the table pattern', () => {
    const at = new Date('2026-12-31T23:59:59Z');
    expect(placeholderNumber(at, 1)).toBe('1MM-2026-R00001');
    expect(placeholderNumber(at, 123456)).toBe('1MM-2026-R123456');
    expect(/^1MM-[0-9]{4}-R[0-9]{5,}$/.test(placeholderNumber(at, 7))).toBe(true);
  });
  test('line and key', () => {
    // The stored line stays English whatever the member's locale (P-1083).
    expect(lineDescription('premium_monthly', 'renewal')).toBe('Premium, monthly (renewal)');
    expect(lineDescription('black_badge', 'purchase')).toBe('Black Badge (purchase)');
    expect(invoiceKey('abc', new Date('2027-01-01T00:00:00Z'))).toBe('invoices/2027/abc.pdf');
  });
});

describe('lapse caps', () => {
  test('a whole number, or null for unlimited; anything else fails', () => {
    expect(capOf(3)).toBe(3);
    expect(capOf(null)).toBeNull();
    expect(() => capOf('3')).toThrow();
    expect(() => capOf(-1)).toThrow();
  });
});

describe('reconciliation', () => {
  test('the range is the previous whole UTC day', () => {
    const { from, to } = rangeOf(new Date('2026-12-15T02:15:00Z'));
    expect(from.toISOString()).toBe('2026-12-14T00:00:00.000Z');
    expect(to.toISOString()).toBe('2026-12-15T00:00:00.000Z');
  });

  const range = rangeOf(new Date('2026-12-15T02:15:00Z'));
  const charge = (over: Partial<OurCharge>): OurCharge => ({
    id: 'tx',
    user_id: 'm',
    provider_transaction_id: 'p1',
    idempotency_key: 'revenuecat:p1',
    status: 'succeeded',
    amount: 250,
    one_off: false,
    store_product_id: 'premium.monthly',
    occurred_at: '2026-12-14T10:00:00Z',
    ...over,
  });
  const purchase = (
    id: string,
    over: Partial<{ store: string; sandbox: boolean; at: string }> = {},
  ) => ({
    storeTransactionId: id,
    purchasedAt: over.at ?? '2026-12-14T09:00:00Z',
    store: over.store ?? 'app_store',
    sandbox: over.sandbox ?? false,
  });

  test('a subscription charge is found by its product; unknown member or product is missing', () => {
    const subscriber = {
      subscriptions: { 'premium.monthly': {} },
      purchases: {},
    } as unknown as ProviderSubscriber;
    expect(storeDifferences('app_store', [charge({})], subscriber, range, true)).toEqual([]);
    expect(storeDifferences('app_store', [charge({})], null, range, true)[0]?.kind).toBe(
      'missing_provider',
    );
    expect(
      storeDifferences(
        'app_store',
        [charge({ store_product_id: null })],
        subscriber,
        range,
        true,
      )[0]?.kind,
    ).toBe('missing_provider');
  });

  test('purchases outside the day, of another store or sandbox in production are not ours to miss', () => {
    const subscriber: ProviderSubscriber = {
      subscriptions: {},
      purchases: {
        badge: [
          purchase('in-range'),
          purchase('other-store', { store: 'google_play' }),
          purchase('sandbox', { sandbox: true }),
          purchase('day-before', { at: '2026-12-13T23:59:59Z' }),
          purchase('at-end', { at: '2026-12-15T00:00:00Z' }),
        ],
      },
    };
    const found = storeDifferences('app_store', [], subscriber, range, true);
    expect(found.map((d) => [d.kind, d.providerTransactionId])).toEqual([
      ['missing_ours', 'in-range'],
    ]);
    const elsewhere = storeDifferences('app_store', [], subscriber, range, false);
    expect(elsewhere.map((d) => d.providerTransactionId)).toEqual(['in-range', 'sandbox']);
  });
});
