// The inline-code scan behind every Content-Security-Policy this repository writes at build time:
// the website's (apps/site/integrations/security-headers.mjs) and the console's and the billing web
// app's (scripts/spa-security-headers.mjs, P-1115). A policy with no 'unsafe-inline' allows an
// inline script or <style> only by its hash, so each build reads its own pages with this and
// either hashes what it finds on an allow-list or fails.
import { createHash } from 'node:crypto';
import { parse } from 'parse5';

/**
 * Script types that are data, not code. Every other inline <script> counts as code: a browser
 * runs the many legacy JavaScript types too, and script-src also governs import maps.
 */
const DATA_TYPES = new Set(['application/ld+json', 'application/json']);

/** A CSP hash source for `text`: `'sha256-<base64>'`. */
export const sha256 = (text) =>
  `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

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
