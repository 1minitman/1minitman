import { encode } from 'uqr';

/*
 * The campaign QR export [WEB W40], `GET /admin/v1/cms/pages/{id}/qr` (P-1177, TRX-951;
 * GAP-MOD15-07, settled by TRX-026). The code sends a phone through `/get` with the page's campaign
 * attached, so the scan is counted as `qr_scan{campaign}` and `/get` resolves the store [WEB §5.1].
 * No placement, `ref` or `store` travels in it (coordinator ruling, 28 Dec 2026).
 *
 * Drawn as the website draws its QR [WEB W07]: error correction M, a quiet zone of 4 modules, Ink
 * on Paper, with the short URL printed under the code as its text alternative [WEB §0.4].
 */

/** The length the short URL aims for [WEB W07]. */
export const QR_URL_TARGET = 80;
/**
 * The longest URL an export accepts. A 40-character campaign code cannot meet the 80-character
 * target, and error correction M still scans reliably at the version 100 characters need
 * (coordinator ruling, 28 Dec 2026). Longer: 422.
 */
export const QR_URL_MAX = 100;
/** Quiet zone, in modules [WEB W07]. */
export const QR_BORDER = 4;
export const QR_ECC = 'M' as const;

/** Brand Ink and Paper (`packages/tokens/tokens.json`): dark on light in either theme. */
const INK = '#0A0A0A';
const PAPER = '#FFFFFF';
/** Pixels per module. */
const MODULE = 10;

/** The short URL a page's QR encodes: `{site}/get?src=qr&campaign={code}`. */
export const campaignQrUrl = (siteUrl: string, campaignCode: string): string => {
  let site = siteUrl;
  while (site.endsWith('/')) site = site.slice(0, -1);
  return `${site}/get?src=qr&campaign=${encodeURIComponent(campaignCode)}`;
};

const escapeXml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The module matrix (`true` is dark), quiet zone included. */
export const campaignQrMatrix = (url: string): boolean[][] =>
  encode(url, { ecc: QR_ECC, border: QR_BORDER }).data;

/**
 * The printable SVG: the code, then the short URL under it, sized to the code's width. Each dark
 * module is one `M{x},{y}h10v10h-10z` square of the path, so the matrix can be read back.
 */
export const campaignQrSvg = (url: string): string => {
  const matrix = campaignQrMatrix(url);
  const side = matrix.length * MODULE;
  // A monospace character is about 0.6 em wide; the text keeps the quiet zone at each side.
  const fontSize = Math.min(24, Math.floor((side - 2 * QR_BORDER * MODULE) / (url.length * 0.6)));
  const height = side + fontSize * 2;
  const squares: string[] = [];
  matrix.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) squares.push(`M${x * MODULE},${y * MODULE}h${MODULE}v${MODULE}h-${MODULE}z`);
    }),
  );
  const label = escapeXml(url);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${height}" width="${side}" height="${height}" role="img" aria-label="QR code to download 1minitman: ${label}">`,
    `<title>QR code to download 1minitman: ${label}</title>`,
    `<rect fill="${PAPER}" width="${side}" height="${height}"/>`,
    `<path fill="${INK}" d="${squares.join('')}"/>`,
    `<text x="${side / 2}" y="${side + fontSize}" text-anchor="middle" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="${fontSize}" fill="${INK}">${label}</text>`,
    '</svg>',
  ].join('');
};
