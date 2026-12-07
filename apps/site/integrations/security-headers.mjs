// Website security headers, Content-Security-Policy and security.txt [WEB §3.12], written into the
// build output once every page exists (MOD-00-WEB-01).
//
// The site is static and nothing runs on the request path, so the policy cannot carry a
// per-request nonce (GAP-MOD00-47). Instead the site ships no inline code: styles and scripts are
// files ('self'), and the one script that must run before first paint (the no-flash theme script,
// W05) is allowed by its sha256 hash, as is the one <style> of a self-contained error page (W39). This integration fails the build when a page carries any
// other inline script, a <style> element, a style attribute, an event handler or a javascript:
// link, so the policy and the pages cannot drift apart.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';

/**
 * Script types that are data, not code. Every other inline <script> counts as code: a browser
 * runs the many legacy JavaScript types too, and script-src also governs import maps.
 */
const DATA_TYPES = new Set(['application/ld+json', 'application/json']);
const SECURITY_TXT_LIFETIME_DAYS = 360; // RFC 9116: less than a year ahead.

const sha256 = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

async function files(dir, extension) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await files(path, extension)));
    else if (entry.name.endsWith(extension)) found.push(path);
  }
  return found;
}

/**
 * Inline code of one built page or SVG file: `scripts` (the text of every inline script that is
 * not a data block), `styleSheets` (the text of every <style> element), `styles` (style
 * attributes) and `handlers` (event
 * handler attributes and javascript: links). The markup is read with parse5, the HTML parsing
 * algorithm browsers use, so what this finds is what a browser would run.
 */
export function inlineCode(html) {
  const scripts = [];
  const styleSheets = [];
  const styles = [];
  const handlers = [];
  const visit = (node) => {
    if (node.tagName === 'script') {
      const attr = (name) => node.attrs.find((a) => a.name === name)?.value;
      const type = (attr('type') ?? '').trim().toLowerCase();
      if (attr('src') === undefined && !DATA_TYPES.has(type)) {
        scripts.push(node.childNodes.map((child) => child.value ?? '').join(''));
      }
    } else if (node.tagName === 'style') {
      styleSheets.push(node.childNodes.map((child) => child.value ?? '').join(''));
    }
    for (const { name, value } of node.attrs ?? []) {
      const shown = `<${node.tagName} ${name}="${value}">`;
      if (name === 'style') styles.push(shown);
      else if (name.startsWith('on') || /^\s*javascript:/i.test(value)) handlers.push(shown);
    }
    for (const child of node.childNodes ?? []) visit(child);
    // The contents of a <template> are a separate fragment.
    if (node.content) visit(node.content);
  };
  visit(parse(html));
  return { scripts, styleSheets, styles, handlers };
}

export function contentSecurityPolicy({ scriptHashes, styleHashes = [], apiOrigin, https }) {
  const connect = ["'self'", ...(apiOrigin ? [apiOrigin] : [])];
  return [
    "default-src 'self'",
    `script-src ${["'self'", ...scriptHashes].join(' ')}`,
    `style-src ${["'self'", ...styleHashes].join(' ')}`,
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connect.join(' ')}`,
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    // On plain http (a local build) this would send every asset request to https and break it.
    ...(https ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/**
 * @param {{ apiUrl?: string, allowedInlineScripts: URL[], selfContainedPages?: string[], securityContact: string }} options
 *   `selfContainedPages` are built files (`500.html`) that must render with nothing else
 *   reachable, so they may carry one <style> element each; the policy allows it by its hash.
 */
export default function securityHeaders({
  apiUrl,
  allowedInlineScripts,
  selfContainedPages = [],
  securityContact,
}) {
  let site;
  return {
    name: 'site-security-headers',
    hooks: {
      'astro:config:done': ({ config }) => {
        site = new URL(config.site);
      },
      'astro:build:done': async ({ dir, logger }) => {
        const out = fileURLToPath(dir);
        const allowed = new Map();
        for (const url of allowedInlineScripts) {
          allowed.set(sha256(await readFile(url, 'utf8')), fileURLToPath(url));
        }

        const problems = [];
        const used = new Set();
        const usedStyles = new Set();
        for (const file of await files(out, '.html')) {
          const page = relative(out, file);
          const { scripts, styleSheets, styles, handlers } = inlineCode(
            await readFile(file, 'utf8'),
          );
          for (const sheet of styleSheets) {
            if (selfContainedPages.includes(page) && styleSheets.length === 1)
              usedStyles.add(sha256(sheet));
            else problems.push(`${page}: <style> element: ${sheet.trim().slice(0, 80)}`);
          }
          for (const body of scripts) {
            const hash = sha256(body);
            if (allowed.has(hash)) used.add(hash);
            else
              problems.push(
                `${page}: inline script not on the allow-list: ${body.trim().slice(0, 80)}`,
              );
          }
          for (const found of styles) problems.push(`${page}: inline style: ${found.slice(0, 80)}`);
          for (const found of handlers) {
            problems.push(`${page}: event handler or javascript: link: ${found.slice(0, 80)}`);
          }
        }
        // SVG files are served under the same policy. As an image or an icon an SVG runs no
        // script and keeps its own styles, so only code is refused here.
        for (const file of await files(out, '.svg')) {
          const { scripts, handlers } = inlineCode(await readFile(file, 'utf8'));
          for (const found of [...scripts, ...handlers]) {
            problems.push(
              `${relative(out, file)}: script or event handler in an SVG: ${found.trim().slice(0, 80)}`,
            );
          }
        }
        if (problems.length > 0) {
          throw new Error(
            `The Content-Security-Policy allows no inline code (GAP-MOD00-47). Move it to a file:\n  - ${problems.join('\n  - ')}`,
          );
        }

        const https = site.protocol === 'https:';
        const csp = contentSecurityPolicy({
          scriptHashes: [...used].sort(),
          styleHashes: [...usedStyles].sort(),
          apiOrigin: apiUrl ? new URL(apiUrl).origin : undefined,
          https,
        });
        const headers = [
          '# Generated by integrations/security-headers.mjs at build time. Do not edit.',
          '/*',
          '  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload',
          `  Content-Security-Policy: ${csp}`,
          '  X-Content-Type-Options: nosniff',
          '  Referrer-Policy: strict-origin-when-cross-origin',
          // interest-cohort=() is retired: no browser recognises it any more (TRX-111).
          '  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()',
          '  Cross-Origin-Opener-Policy: same-origin',
          '  Cross-Origin-Resource-Policy: same-site',
          '  X-Frame-Options: DENY',
          '',
        ].join('\n');
        await writeFile(join(out, '_headers'), headers);

        const expires = new Date(Date.now() + SECURITY_TXT_LIFETIME_DAYS * 86_400_000);
        expires.setUTCHours(0, 0, 0, 0);
        const securityTxt = [
          `Contact: ${securityContact}`,
          `Expires: ${expires.toISOString().replace('.000Z', 'Z')}`,
          'Preferred-Languages: en',
          `Canonical: ${new URL('/.well-known/security.txt', site).href}`,
          '',
        ].join('\n');
        await mkdir(join(out, '.well-known'), { recursive: true });
        await writeFile(join(out, '.well-known/security.txt'), securityTxt);

        logger.info(`_headers (${used.size} script hash) and .well-known/security.txt written`);
      },
    },
  };
}
