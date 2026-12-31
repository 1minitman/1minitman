import { formatMediumDate, formatUsd, translate, type MessageKey } from '@1minitman/i18n';
import { memberLocale } from './member-copy';

// The invoice PDF (MOD-10-WRK-02, P-0526; TRX-313): one A4 page of plain text in the standard
// Helvetica font, written here so no PDF library joins the worker. Only the 14 standard fonts
// need no embedding; they use WinAnsi (Latin-1 and the Windows-1252 extras such as ’, œ and €),
// so French prints as written and any other character prints as "?".
// The layout is the owner's to refine; the content is what `invoices` holds [SQL invoices]: the
// registered seller (never the TIN), the number, the date, the line, the amounts in US dollars
// and how it was paid.
// P-1083 (TRX-859; 1MM-STD-17 §6): the labels, product and kind names come from the `invoice.*`
// catalogue keys in the member's locale (French falls back to English until it is reviewed), the
// date is a medium date in the member's zone, and money is in the brand format.

export interface InvoiceDocument {
  number: string;
  issuedAt: Date;
  sellerName: string;
  sellerRegNo: string;
  sellerAddress: string;
  lineDescription: string;
  subtotalUsdCents: number;
  creditUsdCents: number;
  totalUsdCents: number;
  billedVia: string;
  /**
   * The charge's product and kind (`products.code`, `transactions.kind`): the line is printed from
   * them in the member's locale. Without them the stored English `lineDescription` is printed.
   */
  productCode?: string | null;
  kind?: string | null;
  /** The member's `users.locale` (English when absent or not one). */
  locale?: string;
  /** The member's `profiles.timezone`, for the date (default `Africa/Lagos`). */
  timeZone?: string;
}

/** Resolves an invoice catalogue key; the member's locale by default, a test may pass its own. */
export type InvoiceTranslator = (key: MessageKey) => string;

const BILLED_VIA_KEYS: Record<string, MessageKey> = {
  app_store: 'invoice.billedVia.app_store',
  google_play: 'invoice.billedVia.google_play',
  flutterwave: 'invoice.billedVia.flutterwave',
};
const PRODUCT_KEYS: Record<string, MessageKey> = {
  black_badge: 'invoice.product.black_badge',
  premium_monthly: 'invoice.product.premium_monthly',
  gold_monthly: 'invoice.product.gold_monthly',
};
const KIND_KEYS: Record<string, MessageKey> = {
  purchase: 'invoice.kind.purchase',
  renewal: 'invoice.kind.renewal',
  upgrade: 'invoice.kind.upgrade',
  trial_conversion: 'invoice.kind.trial_conversion',
};

/** The catalogue word for `code` in `keys`, or the code itself when the catalogue has none. */
const named = (keys: Record<string, MessageKey>, code: string, t: InvoiceTranslator): string =>
  Object.hasOwn(keys, code) ? t(keys[code]!) : code;

/** The invoice keys in a member's locale (`translate` falls back to English). */
export const invoiceTranslator =
  (locale: unknown): InvoiceTranslator =>
  (key) =>
    translate(memberLocale(locale), key);

/** The printed line of a charge: the product and the kind of charge ("Gold, monthly (upgrade)"). */
export const chargeLine = (
  productCode: string,
  kind: string,
  t: InvoiceTranslator = invoiceTranslator('en'),
): string => `${named(PRODUCT_KEYS, productCode, t)} (${named(KIND_KEYS, kind, t)})`;

/** US cents as "$9.75", through the brand format (1MM-STD-17 §6, GAP-STD17-02); never negative. */
export const dollars = (cents: number): string => {
  if (!Number.isInteger(cents) || cents < 0) throw new Error('an amount must be whole cents');
  return formatUsd(cents);
};

/**
 * WinAnsi's characters outside Latin-1 (Windows-1252, 0x80 to 0x9F), by code point: French needs
 * the curly apostrophe, the œ ligature and Ÿ, which Latin-1 lacks.
 */
const WIN_ANSI_EXTRAS: Record<number, number> = {
  0x20ac: 0x80,
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x017d: 0x8e,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x017e: 0x9e,
  0x0178: 0x9f,
  // The narrow no-break space French formatting puts before ":" and in numbers: WinAnsi's no-break.
  0x202f: 0xa0,
};

/** A PDF string literal in WinAnsi, with `\`, `(` and `)` escaped; any other character is "?". */
export const pdfText = (value: string): string =>
  `(${[...value]
    .map((ch) => {
      const code = ch.codePointAt(0)!;
      if (ch === '\\' || ch === '(' || ch === ')') return `\\${ch}`;
      const byte = WIN_ANSI_EXTRAS[code];
      if (byte !== undefined) return `\\${byte.toString(8).padStart(3, '0')}`;
      if (code < 0x20 || (code > 0x7e && code < 0xa0) || code > 0xff) return '?';
      if (code > 0x7e) return `\\${code.toString(8).padStart(3, '0')}`;
      return ch;
    })
    .join('')})`;

/** The printed lines: [size, text], top to bottom, in the member's locale unless `t` is given. */
export const invoiceLines = (
  doc: InvoiceDocument,
  t: InvoiceTranslator = invoiceTranslator(doc.locale),
): [number, string][] => [
  [18, t('invoice.title')],
  [11, `${t('invoice.number')} ${doc.number}`],
  [11, `${t('invoice.date')} ${formatMediumDate(doc.issuedAt, doc.locale ?? 'en', doc.timeZone)}`],
  [11, ''],
  [11, doc.sellerName],
  [11, `${t('invoice.regNo')} ${doc.sellerRegNo}`],
  [11, doc.sellerAddress],
  [11, ''],
  [
    11,
    doc.productCode && doc.kind ? chargeLine(doc.productCode, doc.kind, t) : doc.lineDescription,
  ],
  [11, `${t('invoice.subtotal')} ${dollars(doc.subtotalUsdCents)}`],
  ...(doc.creditUsdCents > 0
    ? ([[11, `${t('invoice.credit')} -${dollars(doc.creditUsdCents)}`]] as [number, string][])
    : []),
  [12, `${t('invoice.total')} ${dollars(doc.totalUsdCents)} (USD)`],
  [11, `${t('invoice.paidThrough')} ${named(BILLED_VIA_KEYS, doc.billedVia, t)}`],
];

/** The whole file. Deterministic: the same invoice always gives the same bytes. */
export const renderInvoicePdf = (
  doc: InvoiceDocument,
  t: InvoiceTranslator = invoiceTranslator(doc.locale),
): Uint8Array => renderTextPdf(invoiceLines(doc, t));

/** The lowest baseline a line is written on before the next page starts (A4, 56 pt margins). */
const BOTTOM = 56;
const TOP = 790;

/**
 * A plain-text PDF of [size, text] lines, top to bottom, in Helvetica (WinAnsi), on as many A4
 * pages as the lines need. Deterministic. One page gives exactly the bytes the invoice writer
 * always gave (P-1330: the dispute evidence pack shares it, GAP-MOD10-81).
 */
export const renderTextPdf = (lines: readonly [number, string][]): Uint8Array => {
  const pages: string[] = [];
  let y = TOP;
  let page: string[] = [];
  for (const [size, line] of lines) {
    if (y < BOTTOM && page.length > 0) {
      pages.push(page.join('\n'));
      page = [];
      y = TOP;
    }
    page.push(`BT /F1 ${size} Tf 56 ${y} Td ${pdfText(line)} Tj ET`);
    y -= size + 8;
  }
  pages.push(page.join('\n'));
  // Objects: 1 catalogue, 2 page tree, 3 first page, 4 font, 5 first content, then a page and
  // its content for each further page.
  const pageObject = (n: number) => (n === 0 ? 3 : 4 + 2 * n);
  const contentObject = (n: number) => (n === 0 ? 5 : 5 + 2 * n);
  const kids = pages.map((_, n) => `${pageObject(n)} 0 R`).join(' ');
  const pageOf = (n: number) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents ${contentObject(n)} 0 R >>`;
  const streamOf = (text: string) =>
    `<< /Length ${new TextEncoder().encode(text).length} >>\nstream\n${text}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    pageOf(0),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    streamOf(pages[0]!),
    ...pages.slice(1).flatMap((text, i) => [pageOf(i + 1), streamOf(text)]),
  ];
  // The content is ASCII (every other byte is escaped), so string length is byte length.
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
};
