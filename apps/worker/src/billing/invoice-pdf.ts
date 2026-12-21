// The invoice PDF (MOD-10-WRK-02, P-0526; TRX-313): one A4 page of plain text in the standard
// Helvetica font, written here so no PDF library joins the worker. Only the 14 standard fonts
// need no embedding; they cover Latin-1 (WinAnsi), so any other character prints as "?".
// The layout is the owner's to refine; the content is what `invoices` holds [SQL invoices]: the
// registered seller (never the TIN), the number, the date, the line, the amounts in US dollars
// and how it was paid.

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
}

const BILLED_VIA: Record<string, string> = {
  app_store: 'App Store',
  google_play: 'Google Play',
  flutterwave: 'Card or bank (Flutterwave)',
};

/** US cents as "$9.75". */
export const dollars = (cents: number): string => {
  if (!Number.isInteger(cents) || cents < 0) throw new Error('an amount must be whole cents');
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
};

/** A PDF string literal: Latin-1 only, with `\`, `(` and `)` escaped. */
export const pdfText = (value: string): string =>
  `(${[...value]
    .map((ch) => {
      const code = ch.codePointAt(0)!;
      if (ch === '\\' || ch === '(' || ch === ')') return `\\${ch}`;
      if (code < 0x20 || (code > 0x7e && code < 0xa0) || code > 0xff) return '?';
      if (code > 0x7e) return `\\${code.toString(8).padStart(3, '0')}`;
      return ch;
    })
    .join('')})`;

/** The printed lines: [size, text], top to bottom. */
export const invoiceLines = (doc: InvoiceDocument): [number, string][] => [
  [18, 'Receipt'],
  [11, `Number: ${doc.number}`],
  [11, `Date: ${doc.issuedAt.toISOString().slice(0, 10)}`],
  [11, ''],
  [11, doc.sellerName],
  [11, `Registration number: ${doc.sellerRegNo}`],
  [11, doc.sellerAddress],
  [11, ''],
  [11, doc.lineDescription],
  [11, `Subtotal: ${dollars(doc.subtotalUsdCents)}`],
  ...(doc.creditUsdCents > 0
    ? ([[11, `Credit: -${dollars(doc.creditUsdCents)}`]] as [number, string][])
    : []),
  [12, `Total: ${dollars(doc.totalUsdCents)} (USD)`],
  [11, `Paid through: ${BILLED_VIA[doc.billedVia] ?? doc.billedVia}`],
];

/** The whole file. Deterministic: the same invoice always gives the same bytes. */
export const renderInvoicePdf = (doc: InvoiceDocument): Uint8Array => {
  let y = 790;
  const text = invoiceLines(doc)
    .map(([size, line]) => {
      const out = `BT /F1 ${size} Tf 56 ${y} Td ${pdfText(line)} Tj ET`;
      y -= size + 8;
      return out;
    })
    .join('\n');
  const content = new TextEncoder().encode(text);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${content.length} >>\nstream\n${text}\nendstream`,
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
