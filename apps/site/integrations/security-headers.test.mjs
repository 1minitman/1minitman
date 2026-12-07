// Unit tests of the inline-code scan, the gate behind the website's Content-Security-Policy.
// Run with `node --test` (pnpm test).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentSecurityPolicy, inlineCode } from './security-headers.mjs';

const clean = { scripts: [], styleSheets: [], styles: [], handlers: [] };

test('a page with only files and data blocks is clean', () => {
  const html = `<!doctype html><html><head>
    <link rel="stylesheet" href="/a.css">
    <script type="module" src="/a.js"></script>
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization"}</script>
    <script type="application/json">{"a":1}</script>
    </head><body><a href="/plans" title="a > b">Plans</a></body></html>`;
  assert.deepEqual(inlineCode(html), clean);
});

const INLINE_SCRIPTS = {
  'no type': '<script>run()</script>',
  module: '<script type="module">run()</script>',
  'upper case': '<SCRIPT TYPE="Text/JavaScript">run()</SCRIPT>',
  'end tag with a space': '<script>run()</script ><p>after</p>',
  'data-type is not type': '<script data-type="application/json">run()</script>',
  'data-src is not src': '<script data-src="x.js">run()</script>',
  'legacy type text/ecmascript': '<script type="text/ecmascript">run()</script>',
  'legacy type application/x-javascript': '<script type="application/x-javascript">run()</script>',
  'import map': '<script type="importmap">run()</script>',
  'inside a template': '<template><script>run()</script></template>',
  'inside an svg': '<svg><script>run()</script></svg>',
};
for (const [name, html] of Object.entries(INLINE_SCRIPTS)) {
  test(`inline script found: ${name}`, () => {
    assert.deepEqual(inlineCode(html).scripts, ['run()']);
  });
}

const INLINE_STYLES = {
  'quoted attribute': '<p style="color:red">x</p>',
  'unquoted attribute': '<p style=color:red>x</p>',
  'no space before the attribute': '<p class="a"style="color:red">x</p>',
  'after a value that contains >': '<a title="a > b" style="color:red">x</a>',
};
for (const [name, html] of Object.entries(INLINE_STYLES)) {
  test(`inline style found: ${name}`, () => {
    assert.equal(inlineCode(html).styles.length, 1);
  });
}

const HANDLERS = {
  'quoted handler': '<a onclick="go()">x</a>',
  'unquoted handler': '<a onclick=go()>x</a>',
  'handler on an image': '<img src=x onerror=alert(1)>',
  'javascript: link': '<a href=" JavaScript:alert(1)">x</a>',
  'handler in an svg': '<svg onload="go()"></svg>',
};
for (const [name, html] of Object.entries(HANDLERS)) {
  test(`handler found: ${name}`, () => {
    assert.equal(inlineCode(html).handlers.length, 1);
  });
}

test('a style element is reported with its text', () => {
  assert.deepEqual(inlineCode('<style>p{}</style>').styleSheets, ['p{}']);
});

test('text that only looks like markup is not code', () => {
  assert.deepEqual(
    inlineCode('<p>&lt;script&gt;run()&lt;/script&gt; style="x" onclick="y"</p>'),
    clean,
  );
});

test('the policy has no unsafe source and upgrades only on https', () => {
  const policy = contentSecurityPolicy({
    scriptHashes: ["'sha256-abc='"],
    apiOrigin: 'https://api.example.test',
    https: true,
  });
  assert.match(policy, /script-src 'self' 'sha256-abc=';/);
  assert.match(policy, /style-src 'self';/);
  assert.match(
    contentSecurityPolicy({ scriptHashes: [], styleHashes: ["'sha256-def='"], https: true }),
    /style-src 'self' 'sha256-def=';/,
  );
  assert.match(policy, /connect-src 'self' https:\/\/api\.example\.test;/);
  assert.match(policy, /upgrade-insecure-requests$/);
  assert.doesNotMatch(policy, /unsafe|\*/);
  assert.doesNotMatch(
    contentSecurityPolicy({ scriptHashes: [], https: false }),
    /upgrade-insecure-requests/,
  );
});
