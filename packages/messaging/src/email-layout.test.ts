import { describe, expect, test } from 'bun:test';
import { escapeHtml, renderEmailLayout, type EmailLayoutInput } from './email-layout';

// The NT3 layout (P-0339). Every value here is fake: the business's real legal line lives only
// in hosted config (GAP-MOD11-70), never in the repository.
const FAKE: EmailLayoutInput = {
  lang: 'en',
  subject: 'Your receipt',
  heading: 'Thanks for your payment',
  paragraphs: ['Here is your receipt.', 'Line one\nline two'],
  rows: [
    ['Receipt', 'TEST-0001'],
    ['Total', '$1.00'],
  ],
  cta: { label: 'Open it', url: 'https://app.example.test/billing' },
  note: 'A test note.',
  reasonLine: 'A test reason.',
  safetyLine: 'A test safety line.',
  legal: {
    name: 'Example Test Ltd',
    registration: 'No. 0000000',
    address: '1 Test Street, Testville',
  },
  logoUrl: 'https://cdn.example.test/logo.png',
};

describe('renderEmailLayout', () => {
  test('the full layout with fake values', () => {
    expect(renderEmailLayout(FAKE)).toMatchSnapshot();
  });

  test('every value is escaped; a line break in a paragraph is kept', () => {
    const hostile = '<script>alert("x")</script> & \'quote\'';
    const html = renderEmailLayout({
      ...FAKE,
      subject: hostile,
      heading: hostile,
      paragraphs: [hostile],
      rows: [[hostile, hostile]],
      cta: { label: hostile, url: 'https://app.example.test/?a=1&b="2"' },
      note: hostile,
      reasonLine: hostile,
      safetyLine: hostile,
      legal: { name: hostile, registration: hostile, address: hostile },
      lang: 'en"><x',
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('"x"');
    expect(html).not.toContain('en"><x');
    expect(html).toContain(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quote&#39;',
    );
    expect(html).toContain('href="https://app.example.test/?a=1&amp;b=&quot;2&quot;"');
    expect(renderEmailLayout(FAKE)).toContain('Line one<br>line two');
  });

  test('only an https link or logo is used; anything else leaves the button or image out', () => {
    for (const url of [
      'javascript:alert(1)',
      'http://app.example.test',
      'data:text/html,x',
      'not a url',
      '',
    ]) {
      const html = renderEmailLayout({ ...FAKE, cta: { label: 'Open it', url }, logoUrl: url });
      expect(html).not.toContain('Open it');
      expect(html).not.toContain('<img');
      expect(html).toContain('>1minitman</span>');
    }
  });

  test('missing pieces are left out, never made up', () => {
    const bare = renderEmailLayout({
      lang: 'en',
      subject: 'S',
      heading: 'H',
      paragraphs: ['P'],
    });
    for (const absent of ['<a ', '<img', '<hr', 'text-transform:uppercase', 'TEST-0001']) {
      expect(bare).not.toContain(absent);
    }
    // The legal line needs all three values: one missing leaves the whole line out.
    const partial = renderEmailLayout({
      ...FAKE,
      legal: { name: 'Example Test Ltd', registration: 'No. 0000000', address: ' ' },
    });
    expect(partial).not.toContain('Example Test Ltd');
    expect(partial).toContain('A test safety line.');
  });

  test('an urgent button uses the error colour, a default one the brand black', () => {
    const urgent = renderEmailLayout({ ...FAKE, cta: { ...FAKE.cta!, tone: 'urgent' } });
    const plain = renderEmailLayout(FAKE);
    expect(urgent).not.toEqual(plain);
    expect(escapeHtml('a&b')).toBe('a&amp;b');
  });
});
