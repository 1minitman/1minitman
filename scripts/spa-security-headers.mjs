// Security headers and Content-Security-Policy of the console (apps/admin) and the billing web app
// (apps/web), written into dist/_headers by each app's Vite build (P-1115, TRX-889). Cloudflare
// Pages sends that file's headers with every answer.
//
// The website's writer (apps/site/integrations/security-headers.mjs) is the model. The apps are
// static and nothing runs on the request path, so the policy cannot carry a per-request nonce:
// every script and stylesheet is a file ('self'), an inline script runs only when it is on the
// app's allow-list (by its sha256 hash), and the build fails when a built page carries any other
// inline script, a <style> element, a style attribute, an event handler or a javascript: link.
//
// The deploy adds `X-Robots-Tag: noindex` to staging inside the `/*` rule written here
// (scripts/add-noindex-header.mjs), so this file keeps exactly one `/*` rule.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { inlineCode, sha256 } from './inline-code.mjs';

/** The headers every app sends, in the order written. Values that differ by app are options. */
const HSTS = 'max-age=63072000; includeSubDomains; preload';
// interest-cohort=() is retired: no browser recognises it any more (TRX-111).
const PERMISSIONS = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';
const FONT_FILE = /\.(woff2?|ttf|otf|eot)$/i;

async function files(dir, extension) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await files(path, extension)));
    else if (entry.name.endsWith(extension)) found.push(path);
  }
  return found;
}

/** The origin of an http(s) address, or undefined when there is none. Throws on anything else. */
export function originOf(address, name) {
  if (!address) return undefined;
  const url = new URL(address);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${name} must be an http(s) address, not "${address}"`);
  }
  return url.origin;
}

/**
 * Styles that React components inject while the app runs. Radix Dialog and DropdownMenu (through
 * @1minitman/ui-web) lock the page's scroll with react-remove-scroll-bar, which writes a <style>
 * element whose text changes with the scrollbar's width (react-style-singleton): no hash can
 * allow it, and the apps are static, so no nonce either. Without this the dialogs still open, but
 * the page behind them scrolls and the browser reports a violation each time (P-1115, coordinator
 * ruling). It is the one exception: style-src only. A browser ignores 'unsafe-inline' in a
 * directive that also carries a hash, so style-src takes no hashes here; and the build still
 * refuses a <style> element or a style attribute in the built pages: the exception is for
 * styles set at run time, not for shipping inline styles.
 */
export const RUNTIME_STYLES = "'unsafe-inline'";

/**
 * A source an app adds must name one host or path: never a keyword that lifts the policy
 * ('unsafe-inline', 'unsafe-eval', 'unsafe-hashes', 'strict-dynamic'), a bare scheme or `*`.
 * The one exception is RUNTIME_STYLES in style-src.
 */
function checkSource(source, directive) {
  if (directive === 'style' && source === RUNTIME_STYLES) return source;
  const lifts = /^'(unsafe-|strict-dynamic|wasm-unsafe)/i.test(source);
  const wide = source === '*' || /^[a-z][a-z0-9+.-]*:$/i.test(source);
  if (lifts || wide) {
    throw new Error(`The policy takes no source "${source}" in ${directive}-src (P-1115)`);
  }
  return source;
}

const list = (...sources) => [...new Set(sources.filter(Boolean))].join(' ');

/**
 * The policy. `extra` holds an app's own sources per directive (`script`, `style`, `img`,
 * `media`, `connect`, `frame`); `apiUrl` and `sentryDsn` add their origins to connect-src, and an
 * https API adds `upgrade-insecure-requests` (on plain http, a local build, it would break every
 * asset request).
 */
export function contentSecurityPolicy({ scriptHashes = [], apiUrl, sentryDsn, extra = {} }) {
  const api = originOf(apiUrl, 'The API address');
  const sentry = originOf(sentryDsn, 'The Sentry DSN');
  const own = (name) => (extra[name] ?? []).map((source) => checkSource(source, name));
  const frames = own('frame');
  return [
    "default-src 'self'",
    `script-src ${list("'self'", ...own('script'), ...scriptHashes)}`,
    `style-src ${list("'self'", ...own('style'))}`,
    `img-src ${list("'self'", 'data:', 'blob:', ...own('img'))}`,
    ...(extra.media ? [`media-src ${list("'self'", 'blob:', ...own('media'))}`] : []),
    "font-src 'self'",
    `connect-src ${list("'self'", api, sentry, ...own('connect'))}`,
    `frame-src ${frames.length > 0 ? list(...frames) : "'none'"}`,
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    ...(api?.startsWith('https:') ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/**
 * The `_headers` text: one `/*` rule with every header, then Vite's fingerprinted files.
 *
 * Nothing is stored but `assets/`: the shell answers every address (a deep link is the shell
 * too), and a stale shell would keep an old policy and old script names. Pages applies every
 * matching rule in file order and joins a header set twice with a comma, so `/assets/*` first
 * detaches the `no-store` of `/*` (`! Cache-Control`, which removes only what earlier rules
 * added) and then sets its own: a file whose name changes with its content never changes.
 */
export function headersFile({ csp, referrerPolicy, crossOriginOpenerPolicy, generator }) {
  return [
    `# Generated by ${generator} at build time (scripts/spa-security-headers.mjs). Do not edit.`,
    '/*',
    `  Strict-Transport-Security: ${HSTS}`,
    `  Content-Security-Policy: ${csp}`,
    '  X-Content-Type-Options: nosniff',
    `  Referrer-Policy: ${referrerPolicy}`,
    `  Permissions-Policy: ${PERMISSIONS}`,
    `  Cross-Origin-Opener-Policy: ${crossOriginOpenerPolicy}`,
    '  X-Frame-Options: DENY',
    '  Cache-Control: no-store',
    '/assets/*',
    '  ! Cache-Control',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
  ].join('\n');
}

/**
 * Reads the built app in `outDir`, refuses inline code that is not on the allow-list, and writes
 * `outDir/_headers`. Returns the text written.
 */
export async function writeSecurityHeaders(outDir, options) {
  const allowed = new Set();
  for (const url of options.allowedInlineScripts ?? []) {
    allowed.add(sha256(await readFile(url, 'utf8')));
  }
  const problems = [];
  const used = new Set();
  for (const file of await files(outDir, '.html')) {
    const page = relative(outDir, file);
    const { scripts, styleSheets, styles, handlers } = inlineCode(await readFile(file, 'utf8'));
    for (const body of scripts) {
      const hash = sha256(body);
      if (allowed.has(hash)) used.add(hash);
      else
        problems.push(`${page}: inline script not on the allow-list: ${body.trim().slice(0, 80)}`);
    }
    for (const sheet of styleSheets) {
      problems.push(`${page}: <style> element: ${sheet.trim().slice(0, 80)}`);
    }
    for (const found of styles) problems.push(`${page}: inline style: ${found.slice(0, 80)}`);
    for (const found of handlers) {
      problems.push(`${page}: event handler or javascript: link: ${found.slice(0, 80)}`);
    }
  }
  // SVG files are served under the same policy; as an image an SVG runs no script, but one
  // opened on its own does.
  for (const file of await files(outDir, '.svg')) {
    const { scripts, handlers } = inlineCode(await readFile(file, 'utf8'));
    for (const found of [...scripts, ...handlers]) {
      problems.push(
        `${relative(outDir, file)}: script or event handler in an SVG: ${found.trim().slice(0, 80)}`,
      );
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `The Content-Security-Policy allows no inline code (P-1115). Move it to a file:\n  - ${problems.join('\n  - ')}`,
    );
  }
  const text = headersFile({
    csp: contentSecurityPolicy({ ...options, scriptHashes: [...used].sort() }),
    referrerPolicy: options.referrerPolicy,
    crossOriginOpenerPolicy: options.crossOriginOpenerPolicy,
    generator: options.generator,
  });
  await writeFile(join(outDir, '_headers'), text);
  return text;
}

/**
 * The Vite plugin. `options` is a function of the build's settings (Vite's `config.env`: the
 * VITE_ settings it loaded from the env file and the environment), so the policy names what the
 * bundle calls. Fonts are kept as files, never inlined as `data:` URLs into the stylesheet, so the
 * policy needs no `font-src data:`.
 */
export default function spaSecurityHeaders(options) {
  let outDir;
  let env;
  return {
    name: 'spa-security-headers',
    apply: 'build',
    config: () => ({
      build: { assetsInlineLimit: (file) => (FONT_FILE.test(file) ? false : undefined) },
    }),
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      env = config.env;
    },
    async closeBundle() {
      await writeSecurityHeaders(outDir, options(env));
    },
  };
}
