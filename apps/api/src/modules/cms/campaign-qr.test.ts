import { describe, expect, test } from 'bun:test';
import { encode } from 'uqr';
import {
  campaignQrMatrix,
  campaignQrSvg,
  campaignQrUrl,
  QR_BORDER,
  QR_URL_MAX,
  QR_URL_TARGET,
} from './domain/campaign-qr';
import { matrixOfSvg } from './campaign-qr.test-support';

// The campaign QR export [WEB W40] (P-1177, TRX-951; GAP-MOD15-07). No QR decoder is in the repo,
// so the round trip reads the SVG back into its module matrix and compares it with uqr's encoding
// of the exact expected URL; the matrix's own format information is read independently to prove
// error correction M, and its size to prove the version.

/** The 15 format bits around the top-left finder (ISO/IEC 18004 §7.9), quiet zone removed. */
const formatOf = (matrix: boolean[][]) => {
  const at = (x: number, y: number) => (matrix[y + QR_BORDER]![x + QR_BORDER] ? 1 : 0);
  let bits = 0;
  const set = (i: number, bit: number) => (bits |= bit << i);
  for (let i = 0; i <= 5; i++) set(i, at(8, i));
  set(6, at(8, 7));
  set(7, at(8, 8));
  set(8, at(7, 8));
  for (let i = 9; i < 15; i++) set(i, at(14 - i, 8));
  const data = (bits ^ 0x5412) >> 10;
  return { ecc: ['M', 'L', 'H', 'Q'][data >> 3], mask: data & 7 };
};

const SITE = 'https://1minitman.com';

describe('campaignQrUrl', () => {
  test('the site, /get, src=qr and the campaign; no placement, ref or store', () => {
    expect(campaignQrUrl(SITE, 'lagos-launch')).toBe(
      'https://1minitman.com/get?src=qr&campaign=lagos-launch',
    );
    // A trailing slash on PUBLIC_SITE_URL does not double.
    expect(campaignQrUrl(`${SITE}/`, 'x')).toBe('https://1minitman.com/get?src=qr&campaign=x');
  });

  test('the longest campaign code on the production site is within the hard maximum, not the target', () => {
    const url = campaignQrUrl(SITE, 'a'.repeat(40));
    expect(url.length).toBe(82);
    expect(url.length).toBeGreaterThan(QR_URL_TARGET);
    expect(url.length).toBeLessThanOrEqual(QR_URL_MAX);
  });
});

describe('campaignQrSvg', () => {
  test('round trip: the SVG reads back to the code of the exact URL, ECC M, quiet zone 4', () => {
    for (const code of ['lagos-launch', 'a'.repeat(40)]) {
      const url = campaignQrUrl(SITE, code);
      const matrix = matrixOfSvg(campaignQrSvg(url));
      expect(matrix).toEqual(campaignQrMatrix(url));
      // Positive control: another campaign's code differs.
      expect(matrix).not.toEqual(campaignQrMatrix(campaignQrUrl(SITE, `${code.slice(0, 39)}z`)));
      expect(formatOf(matrix).ecc).toBe('M');
      // Positive control: the format reader tells the other levels apart.
      for (const ecc of ['L', 'Q', 'H'] as const) {
        expect(formatOf(encode(url, { ecc, border: QR_BORDER }).data).ecc).toBe(ecc);
      }
      const inner = matrix.length - 2 * QR_BORDER;
      expect((inner - 17) % 4).toBe(0);
      for (let i = 0; i < QR_BORDER; i++) {
        expect(matrix[i]!.some(Boolean)).toBe(false);
        expect(matrix.at(-1 - i)!.some(Boolean)).toBe(false);
        expect(matrix.some((row) => row[i] || row.at(-1 - i))).toBe(false);
      }
      // The top-left finder starts right after the quiet zone.
      expect(matrix[QR_BORDER]![QR_BORDER]).toBe(true);
    }
  });

  test('a 100-character URL still encodes at ECC M', () => {
    const url = `https://${'s'.repeat(QR_URL_MAX - 77)}.example/get?src=qr&campaign=${'a'.repeat(40)}`;
    expect(url.length).toBe(QR_URL_MAX);
    const matrix = matrixOfSvg(campaignQrSvg(url));
    expect(matrix).toEqual(campaignQrMatrix(url));
    expect(formatOf(matrix).ecc).toBe('M');
  });

  test('Ink on Paper, the short URL printed under the code, & escaped', () => {
    const url = campaignQrUrl(SITE, 'lagos-launch');
    const svg = campaignQrSvg(url);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain('<rect fill="#FFFFFF"');
    expect(svg).toContain('role="img"');
    const text = /<text [^>]*y="(\d+)"[^>]*fill="#0A0A0A">([^<]*)<\/text>/.exec(svg);
    expect(text?.[2]).toBe('https://1minitman.com/get?src=qr&amp;campaign=lagos-launch');
    const side = matrixOfSvg(svg).length * 10;
    expect(Number(text?.[1])).toBeGreaterThan(side);
    expect(svg).not.toContain('&campaign');
  });
});
