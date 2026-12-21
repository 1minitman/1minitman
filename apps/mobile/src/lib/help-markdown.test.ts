import { linkTargetOf, parseMarkdown, spansOf, stripHtml } from './help-markdown';

// H1A's safe Markdown subset (P-0718): the coordinator's cases first.

describe('nothing unsafe is rendered (P-0718)', () => {
  test('a <script> block and its contents are gone; other tags are dropped as tags', () => {
    const blocks = parseMarkdown(
      'Before <script>alert("x")</script> after.\n\n<b>Bold?</b> <img src="https://evil.example/x.png" onerror="steal()">',
    );
    const text = JSON.stringify(blocks);
    expect(text).not.toMatch(/script|alert|onerror|steal|<|>/);
    expect(blocks.map((block) => block.spans.map((span) => span.text).join(''))).toEqual([
      'Before  after.',
      'Bold?',
    ]);
    expect(stripHtml('<style>p{}</style>ok')).toBe('ok');
    expect(stripHtml('a <!-- hidden --> b')).toBe('a  b');
    expect(stripHtml('1 < 2 and <SCRIPT src=x>evil()</SCRIPT>done')).toBe('1 < 2 and done');
    // An unclosed script swallows the rest rather than leaking it.
    expect(stripHtml('ok <script>evil()')).toBe('ok ');
    // Many openings without a close stay fast (linear).
    const started = Date.now();
    stripHtml('<script>'.repeat(20_000));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('a javascript: link is plain text', () => {
    expect(spansOf('[Click](javascript:alert(1))')).toEqual([{ text: 'Click' }]);
    expect(linkTargetOf('javascript:alert(1)')).toBeNull();
  });

  test('an unknown screen is plain text; http and other schemes too', () => {
    expect(spansOf('[Go](B0-Get-Badge)')).toEqual([{ text: 'Go' }]);
    expect(linkTargetOf('ZZ9')).toBeNull();
    expect(linkTargetOf('http://example.test/x')).toBeNull();
    expect(linkTargetOf('mailto:a@example.test')).toBeNull();
    expect(linkTargetOf('oneminitman://unknown/path')).toBeNull();
  });

  test('images are dropped', () => {
    expect(spansOf('See ![diagram](https://media.example.test/a.png) below')).toEqual([
      { text: 'See  below' },
    ]);
  });
});

describe('what may open (P-0718)', () => {
  test('https opens in the browser; a built screen opens in the app', () => {
    expect(linkTargetOf('https://help.example.test/a?b=1')).toEqual({
      kind: 'web',
      href: 'https://help.example.test/a?b=1',
    });
    expect(linkTargetOf('D17')).toEqual({ kind: 'app', route: '/settings' });
    expect(linkTargetOf('D17-Settings')).toEqual({ kind: 'app', route: '/settings' });
    expect(linkTargetOf('oneminitman://PM1')).toEqual({ kind: 'app', route: '/profile/edit' });
  });
});

describe('the subset (P-0718)', () => {
  test('headings, list items, paragraphs joined across lines, bold and links', () => {
    expect(
      parseMarkdown('# Title\n\nFirst line\nsecond line.\n\n- one **two**\n1. [Settings](D17)'),
    ).toEqual([
      { kind: 'heading', level: 1, spans: [{ text: 'Title' }] },
      { kind: 'paragraph', spans: [{ text: 'First line second line.' }] },
      { kind: 'item', ordered: false, spans: [{ text: 'one ' }, { text: 'two', bold: true }] },
      {
        kind: 'item',
        ordered: true,
        spans: [{ text: 'Settings', link: { kind: 'app', route: '/settings' } }],
      },
    ]);
    expect(parseMarkdown(null)).toEqual([]);
    expect(parseMarkdown('   \n\n')).toEqual([]);
  });
});
