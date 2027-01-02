// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RUNTIME_STYLES,
  contentSecurityPolicy,
  originOf,
  writeSecurityHeaders,
} from '../../../scripts/spa-security-headers.mjs';
import { R2_MEDIA, adminSecurityHeaders } from './security-headers';

const NOINDEX = new URL('../../../scripts/add-noindex-header.mjs', import.meta.url).pathname;

const SHELL = `<!doctype html><html lang="en"><head>
  <meta charset="UTF-8" /><title>1minitman admin</title>
  <script type="module" crossorigin src="/assets/index-abc.js"></script>
  <link rel="modulepreload" crossorigin href="/assets/react-abc.js">
  <link rel="stylesheet" crossorigin href="/assets/index-abc.css">
</head><body><div id="root"></div></body></html>`;
const ICON = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';

const HOSTED = {
  VITE_API_URL: 'https://api.example.org/',
  VITE_ADMIN_SENTRY_DSN: 'https://public@o1.ingest.de.sentry.io/42',
};

/**
 * The headers Pages sends for `path`, by its rules (developers.cloudflare.com/pages/configuration/
 * headers): every matching rule in file order; a header set twice is joined with a comma, and
 * `! Name` removes what earlier rules set.
 */
const served = (text: string, path: string) => {
  const out = new Map<string, string>();
  let matches = false;
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim();
      matches = pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern;
      continue;
    }
    if (!matches) continue;
    const entry = line.trim();
    if (entry.startsWith('! ')) {
      out.delete(entry.slice(2).trim().toLowerCase());
      continue;
    }
    const at = entry.indexOf(':');
    const name = entry.slice(0, at).trim().toLowerCase();
    const value = entry.slice(at + 1).trim();
    out.set(name, out.has(name) ? `${out.get(name)}, ${value}` : value);
  }
  return out;
};
const PATHS = ['/', '/index.html', '/members/123', '/favicon.svg', '/assets/index-abc.js'];
const directivesOf = (csp: string) =>
  new Map(
    csp.split(';').map((part) => {
      const [name = '', ...sources] = part.trim().split(/\s+/);
      return [name, sources.join(' ')] as const;
    }),
  );

let dist: string;
beforeEach(async () => {
  dist = await mkdtemp(join(tmpdir(), 'admin-dist-'));
  await writeFile(join(dist, 'index.html'), SHELL);
  await writeFile(join(dist, 'favicon.svg'), ICON);
});
afterEach(async () => {
  await rm(dist, { recursive: true, force: true });
});

const build = async (env: Record<string, string | undefined> = HOSTED) => {
  await writeSecurityHeaders(dist, adminSecurityHeaders(env));
  return readFile(join(dist, '_headers'), 'utf8');
};

describe('the console _headers', () => {
  it('has one /* rule with every security header, and a shell that is never stored', async () => {
    const text = await build();
    expect(text.split('\n').filter((line) => /^\S/.test(line) && !line.startsWith('#'))).toEqual([
      '/*',
      '/assets/*',
    ]);
    const security = {
      'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      'cross-origin-opener-policy': 'same-origin',
      'x-frame-options': 'DENY',
    };
    for (const path of PATHS) {
      const headers = served(text, path);
      expect(headers.get('content-security-policy'), path).toMatch(/^default-src 'self'; /);
      expect(Object.fromEntries(headers), path).toMatchObject(security);
    }
    // The shell (every address that is not a file) and the plain files are never stored; the
    // fingerprinted files are kept for a year, with no-store detached, not joined.
    for (const path of ['/', '/index.html', '/members/123', '/favicon.svg']) {
      expect(served(text, path).get('cache-control'), path).toBe('no-store');
    }
    expect(served(text, '/assets/index-abc.js').get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  it('has the exact policy, with the API and Sentry origins from the build settings', async () => {
    const csp = served(await build(), '/').get('content-security-policy') ?? '';
    expect(csp).toBe(
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        `img-src 'self' data: blob: ${R2_MEDIA}`,
        `media-src 'self' blob: ${R2_MEDIA}`,
        "font-src 'self'",
        `connect-src 'self' https://api.example.org https://o1.ingest.de.sentry.io ${R2_MEDIA}`,
        "frame-src 'none'",
        "frame-ancestors 'none'",
        "form-action 'self'",
        "base-uri 'none'",
        "object-src 'none'",
        'upgrade-insecure-requests',
      ].join('; '),
    );
    expect(csp).not.toMatch(/unsafe-eval|unsafe-hashes|public@/);
    // Run-time styles only (Radix's scroll lock): every other directive stays strict.
    expect(csp.match(/'unsafe-inline'/g)).toHaveLength(1);
    expect(directivesOf(csp).get('script-src')).toBe("'self'");
  });

  it('names no Sentry host without a DSN, and upgrades nothing on a plain-http API', async () => {
    const csp = served(
      await build({ VITE_API_URL: 'http://localhost:4000', VITE_ADMIN_SENTRY_DSN: '' }),
      '/',
    ).get('content-security-policy');
    const directives = directivesOf(csp ?? '');
    // The R2 host stays: the evidence upload's PUT (P-1479).
    expect(directives.get('connect-src')).toBe(`'self' http://localhost:4000 ${R2_MEDIA}`);
    expect(directives.has('upgrade-insecure-requests')).toBe(false);
    expect(directivesOf(contentSecurityPolicy({})).get('connect-src')).toBe("'self'");
  });

  it('carries none of the web app’s sign-in providers', async () => {
    const text = await build();
    expect(text).not.toMatch(/accounts\.google\.com|apple\.com|flutterwave/i);
  });

  it.each([
    [
      'an inline script',
      '<script>alert(1)</script>',
      /inline script not on the allow-list: alert\(1\)/,
    ],
    [
      'a module script',
      '<script type="module">go()</script>',
      /inline script not on the allow-list/,
    ],
    ['a style element', '<style>body{color:red}</style>', /<style> element/],
    ['a style attribute', '<p style="color:red">x</p>', /inline style/],
    ['an event handler', '<img src="/a.png" onerror="go()">', /event handler/],
    ['a javascript: link', '<a href="javascript:go()">x</a>', /javascript: link/],
  ])('refuses %s in a built page and writes nothing', async (_name, code, message) => {
    await writeFile(join(dist, 'index.html'), SHELL.replace('<div id="root"></div>', code));
    await expect(build()).rejects.toThrow(message);
    await expect(readFile(join(dist, '_headers'), 'utf8')).rejects.toThrow(/ENOENT/);
  });

  it('refuses a script in a served SVG', async () => {
    await writeFile(join(dist, 'favicon.svg'), '<svg><script>go()</script></svg>');
    await expect(build()).rejects.toThrow(/script or event handler in an SVG/);
  });

  it('takes no source that lifts the policy', () => {
    for (const source of ["'unsafe-inline'", "'unsafe-eval'", "'strict-dynamic'", '*', 'https:']) {
      expect(() => contentSecurityPolicy({ extra: { script: [source] } })).toThrow(
        /takes no source/,
      );
    }
    // 'unsafe-inline' is taken in style-src alone; no other unsafe keyword anywhere.
    expect(() => contentSecurityPolicy({ extra: { style: [RUNTIME_STYLES] } })).not.toThrow();
    for (const name of ['script', 'img', 'media', 'connect', 'frame'] as const) {
      expect(() => contentSecurityPolicy({ extra: { [name]: [RUNTIME_STYLES] } })).toThrow(
        `"'unsafe-inline'" in ${name}-src`,
      );
    }
    for (const source of ["'unsafe-eval'", "'unsafe-hashes'", "'wasm-unsafe-eval'", '*']) {
      expect(() => contentSecurityPolicy({ extra: { style: [source] } })).toThrow(
        /takes no source/,
      );
    }
    expect(() => originOf('javascript:alert(1)', 'The API address')).toThrow(/http\(s\) address/);
  });

  it('keeps every security header when the staging deploy adds noindex', async () => {
    const built = await build();
    const file = join(dist, '_headers');
    execFileSync(process.execPath, [NOINDEX, file]);
    const merged = await readFile(file, 'utf8');
    expect(merged.split('\n').filter((line) => line === '/*')).toHaveLength(1);
    expect(merged).toContain('/assets/*\n  ! Cache-Control\n');
    for (const path of PATHS) {
      const after = served(merged, path);
      expect(after.get('x-robots-tag'), path).toBe('noindex');
      for (const [name, value] of served(built, path)) {
        expect(after.get(name), `${path} ${name}`).toBe(value);
      }
    }
    // A second run changes nothing.
    execFileSync(process.execPath, [NOINDEX, file]);
    expect(await readFile(file, 'utf8')).toBe(merged);
  });
});
