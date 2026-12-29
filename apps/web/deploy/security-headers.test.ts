import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeSecurityHeaders } from '../../../scripts/spa-security-headers.mjs';
import { APPLE_SCRIPT, GOOGLE_SCRIPT } from '../src/lib/oauth';
import { webSecurityHeaders } from './security-headers';

const NOINDEX = new URL('../../../scripts/add-noindex-header.mjs', import.meta.url).pathname;

const SHELL = `<!doctype html><html lang="en"><head>
  <meta charset="UTF-8" /><title>Billing · 1minitman</title>
  <script type="module" crossorigin src="/assets/index-abc.js"></script>
  <link rel="stylesheet" crossorigin href="/assets/index-abc.css">
</head><body><div id="root"></div></body></html>`;

const HOSTED = {
  VITE_API_URL: 'https://api.example.org',
  VITE_SENTRY_DSN: 'https://public@o7.ingest.us.sentry.io/9',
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
const policyOf = (text: string) => served(text, '/').get('content-security-policy') ?? '';
const directivesOf = (csp: string) =>
  new Map(
    csp.split(';').map((part) => {
      const [name = '', ...sources] = part.trim().split(/\s+/);
      return [name, sources.join(' ')] as const;
    }),
  );

let dist: string;
beforeEach(async () => {
  dist = await mkdtemp(join(tmpdir(), 'web-dist-'));
  await writeFile(join(dist, 'index.html'), SHELL);
});
afterEach(async () => {
  await rm(dist, { recursive: true, force: true });
});

const build = async (env: Record<string, string | undefined> = HOSTED) => {
  await writeSecurityHeaders(dist, webSecurityHeaders(env));
  return readFile(join(dist, '_headers'), 'utf8');
};

describe('the billing web app _headers', () => {
  it('has one /* rule with every security header, and a shell that is never stored', async () => {
    const text = await build();
    expect(text.split('\n').filter((line) => /^\S/.test(line) && !line.startsWith('#'))).toEqual([
      '/*',
      '/assets/*',
    ]);
    for (const path of PATHS) {
      const all = Object.fromEntries(served(text, path));
      expect(all, path).toMatchObject({
        'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
        // Google's and Apple's sign-in popups answer this window.
        'cross-origin-opener-policy': 'same-origin-allow-popups',
        'x-frame-options': 'DENY',
      });
      // The six above, the policy and Cache-Control.
      expect(Object.keys(all), path).toHaveLength(8);
    }
    for (const path of ['/', '/index.html', '/billing/return', '/favicon.svg']) {
      expect(served(text, path).get('cache-control'), path).toBe('no-store');
    }
    expect(served(text, '/assets/index-abc.css').get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  it('has the exact policy: API, Sentry and the sign-in providers, scripts strict', async () => {
    const csp = policyOf(await build());
    expect(csp).toBe(
      [
        "default-src 'self'",
        "script-src 'self' https://accounts.google.com/gsi/client https://appleid.cdn-apple.com",
        "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        "connect-src 'self' https://api.example.org https://o7.ingest.us.sentry.io https://accounts.google.com/gsi/ https://appleid.apple.com",
        'frame-src https://accounts.google.com/gsi/ https://appleid.apple.com',
        "frame-ancestors 'none'",
        "form-action 'self'",
        "base-uri 'none'",
        "object-src 'none'",
        'upgrade-insecure-requests',
      ].join('; '),
    );
    expect(csp).not.toMatch(/unsafe-eval|unsafe-hashes|public@/);
    // Run-time styles only (Radix's scroll lock): script-src never carries 'unsafe-inline'.
    expect(csp.match(/'unsafe-inline'/g)).toHaveLength(1);
    expect(directivesOf(csp).get('script-src')).not.toContain('unsafe');
  });

  it('allows the very scripts sign-in loads, and nothing for Flutterwave’s full-page checkout', async () => {
    const script =
      directivesOf(policyOf(await build()))
        .get('script-src')
        ?.split(' ') ?? [];
    expect(script).toContain(GOOGLE_SCRIPT);
    expect(script).toContain(new URL(APPLE_SCRIPT).origin);
    expect(policyOf(await build())).not.toMatch(/flutterwave/i);
  });

  it('defaults to the local API as the app does, with no Sentry host and no upgrade', async () => {
    const directives = directivesOf(policyOf(await build({})));
    expect(directives.get('connect-src')).toBe(
      "'self' http://localhost:4000 https://accounts.google.com/gsi/ https://appleid.apple.com",
    );
    expect(directives.has('upgrade-insecure-requests')).toBe(false);
  });

  it('allows an inline script on the allow-list by its hash, and refuses any other', async () => {
    const allowed = join(dist, 'allowed.js');
    await writeFile(allowed, 'boot()');
    const options = {
      ...webSecurityHeaders(HOSTED),
      allowedInlineScripts: [pathToFileURL(allowed)],
    };
    await writeFile(
      join(dist, 'index.html'),
      SHELL.replace('</head>', '<script>boot()</script></head>'),
    );
    const hash = `'sha256-${createHash('sha256').update('boot()').digest('base64')}'`;
    expect(
      directivesOf(policyOf(await writeSecurityHeaders(dist, options))).get('script-src'),
    ).toBe(`'self' ${GOOGLE_SCRIPT} https://appleid.cdn-apple.com ${hash}`);

    await writeFile(
      join(dist, 'index.html'),
      SHELL.replace('</head>', '<script>steal()</script></head>'),
    );
    await expect(writeSecurityHeaders(dist, options)).rejects.toThrow(
      /inline script not on the allow-list: steal\(\)/,
    );
  });

  it('keeps every security header when the staging deploy adds noindex', async () => {
    const built = await build();
    const file = join(dist, '_headers');
    execFileSync(process.execPath, [NOINDEX, file]);
    const merged = await readFile(file, 'utf8');
    expect(merged.split('\n').filter((line) => line === '/*')).toHaveLength(1);
    for (const path of PATHS) {
      const after = served(merged, path);
      expect(after.get('x-robots-tag'), path).toBe('noindex');
      for (const [name, value] of served(built, path)) {
        expect(after.get(name), `${path} ${name}`).toBe(value);
      }
    }
  });
});
