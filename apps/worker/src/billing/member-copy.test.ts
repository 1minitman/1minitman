import { afterEach, describe, expect, test } from 'bun:test';
import type { MessageKey } from '@1minitman/i18n';
import { withTestString } from '@1minitman/i18n/testing';
import { invoiceLines, pdfText, renderInvoicePdf, type InvoiceDocument } from './invoice-pdf';
import { memberLocale, planName } from './member-copy';

// P-1083 (TRX-859): fr and pcm have no reviewed strings yet, so English output alone cannot show
// that the member's locale is used. These tests give French one string for the length of a test,
// so the first real translation cannot be ignored without a test failing.

const undo: (() => void)[] = [];
const withFrench = (key: MessageKey, text: string) => undo.push(withTestString('fr', key, text));
afterEach(() => {
  for (const restore of undo.splice(0)) restore();
});

describe('the member’s locale reaches the translation (P-1083)', () => {
  test('memberLocale keeps fr and pcm and reads anything else as en', () => {
    expect(memberLocale('fr')).toBe('fr');
    expect(memberLocale('pcm')).toBe('pcm');
    expect(memberLocale('en')).toBe('en');
    expect(memberLocale('xx')).toBe('en');
    expect(memberLocale(null)).toBe('en');
  });

  test('a French plan name is used for a French member once French has one', () => {
    withFrench('plan.gold', 'Or');
    expect(planName('gold', 'fr')).toBe('Or');
    expect(planName('gold', 'en')).toBe('Gold');
  });

  test('the invoice prints a French label for a French member once French has one', () => {
    withFrench('invoice.title', 'Reçu');
    const doc: InvoiceDocument = {
      number: '1MM-2026-R00042',
      issuedAt: new Date('2026-12-15T10:00:00Z'),
      sellerName: '1MINITMAN DATING SERVICES',
      sellerRegNo: '9997907',
      sellerAddress: 'Synthetic address',
      lineDescription: 'Gold, monthly',
      subtotalUsdCents: 975,
      creditUsdCents: 0,
      totalUsdCents: 975,
      billedVia: 'flutterwave',
      timeZone: 'Africa/Lagos',
    };
    expect(invoiceLines({ ...doc, locale: 'fr' })[0]?.[1]).toBe('Reçu');
    expect(invoiceLines({ ...doc, locale: 'en' })[0]?.[1]).toBe('Receipt');
    // The PDF itself takes the same path: the French label is in its text.
    expect(Buffer.from(renderInvoicePdf({ ...doc, locale: 'fr' })).toString('latin1')).toContain(
      pdfText('Reçu'),
    );
  });
});
