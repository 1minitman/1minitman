// Size budgets (MOD-00-OPS-05, REP-017). The numbers are in budgets.json at the repository root;
// this script measures a build against them and fails when one is broken.
//   pnpm check:budgets          (after `pnpm turbo run build --filter=@1minitman/site`)
//
// The website section holds the transfer budgets of 1MM-STD-01 §4.2 ([WEB §3.7]):
//   - each page's HTML, the CSS it links, and the JavaScript it loads on first view;
//   - the text font (Manrope, Latin and Latin Extended together) and each hero image;
//   - the first view as a whole: the page with its CSS, JavaScript, text font and every image
//     that is not lazy-loaded. That is at least what is above the fold, so the check is on the
//     strict side of "above the fold < 500 KB".
// How sizes are counted: 1 KB is 1,000 bytes. Text files (HTML, CSS, JavaScript, SVG) are counted
// as they travel, gzip-compressed; the host may compress harder (Brotli), never less. Files that
// are compressed already (fonts, raster images) are counted as they are.
// Other sections (the app's download size, the console's and the billing app's bundles) join
// budgets.json with their own measure when their tasks add them.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const KB = 1000;
const TEXT = new Set(['.html', '.css', '.js', '.mjs', '.svg', '.json', '.txt', '.xml']);

/** Bytes a file costs on the wire: gzip for text, the file itself for the rest. */
export function transferSize(name, bytes) {
  return TEXT.has(extname(name).toLowerCase())
    ? gzipSync(bytes, { level: 9 }).length
    : bytes.length;
}

const attr = (tag, name) =>
  new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
    .exec(tag)
    ?.slice(1)
    .find((value) => value !== undefined);

/** What one built page asks for: stylesheets, scripts, and images that are not lazy-loaded. */
export function references(html) {
  const found = { css: [], js: [], images: [] };
  for (const [tag] of html.matchAll(/<(?:link|script|img)\b[^>]*>/gi)) {
    const name = /^<(\w+)/.exec(tag)[1].toLowerCase();
    if (name === 'link') {
      const rel = (attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/);
      const href = attr(tag, 'href');
      if (!href) continue;
      if (rel.includes('stylesheet')) found.css.push(href);
      else if (rel.includes('modulepreload')) found.js.push(href);
    } else if (name === 'script') {
      const src = attr(tag, 'src');
      if (src) found.js.push(src);
    } else if ((attr(tag, 'loading') ?? '').toLowerCase() !== 'lazy') {
      const src = attr(tag, 'src');
      if (src) found.images.push(src);
    }
  }
  return found;
}

/** Same-site addresses only, as paths from the root of the build; anything else is not ours. */
const local = (address, from) => {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(address)) return null;
  const path = address.split(/[?#]/)[0];
  return path.startsWith('/') ? path : posix.join(posix.dirname(from), path);
};

/** The modules a script file imports with a fixed address (import "…", from "…", import("…")). */
export function staticImports(code) {
  const found = [];
  const pattern = /(?:\bimport\s*\(?|\bfrom\s*)\s*["'`](\.{0,2}\/[^"'`]+)["'`]/g;
  for (const [, address] of code.matchAll(pattern)) found.push(address);
  return found;
}

/** The files of a build: path from its root → { bytes, transfer }. */
export function readBuild(dist) {
  const files = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        const bytes = readFileSync(path);
        const name = `/${relative(dist, path).split(sep).join('/')}`;
        files.set(name, { bytes, transfer: transferSize(name, bytes) });
      }
    }
  };
  walk(dist);
  return files;
}

/** /fr/index.html → /fr/, /404.html → /404 */
const route = (file) =>
  file.endsWith('/index.html')
    ? file.slice(0, -'index.html'.length)
    : file.slice(0, -'.html'.length);

const kb = (bytes) => `${(bytes / KB).toFixed(1)} KB`;

/**
 * Measures the website build against its budgets. Returns `problems` (sentences; empty when
 * every budget holds) and `rows` (what was measured, for the report).
 */
export function checkSite(files, budget) {
  const problems = [];
  const rows = [];
  const measure = (label, bytes, limitKb) => {
    rows.push({ label, bytes, limitKb });
    if (bytes > limitKb * KB)
      problems.push(`${label}: ${kb(bytes)}, over the ${limitKb} KB budget`);
  };
  const sizeOf = (paths, page) => {
    let total = 0;
    for (const path of new Set(paths)) {
      const file = files.get(path);
      if (file) total += file.transfer;
      else problems.push(`${page}: asks for ${path}, which is not in the build`);
    }
    return total;
  };

  // The text font: the Latin and Latin Extended files together ([WEB §3.2], [WEB §3.7]).
  const fonts = [...files.keys()].filter((name) => /-latin(?:-ext)?-[^/]*\.woff2$/.test(name));
  const fontBytes = sizeOf(fonts, 'fonts');
  if (fonts.length === 0) problems.push('fonts: no Latin font file found in the build');
  measure('text font (Latin and Latin Extended)', fontBytes, budget.fontKb);

  for (const name of [...files.keys()].filter((name) => /\/hero[^/]*$/.test(name)).sort()) {
    measure(`hero image ${name}`, files.get(name).transfer, budget.heroKb);
  }

  const pages = [...files.keys()].filter((name) => name.endsWith('.html')).sort();
  if (pages.length === 0) problems.push('no page found in the build');
  for (const home of budget.homePages) {
    if (!pages.some((page) => route(page) === home))
      problems.push(`home page ${home} is not in the build`);
  }
  for (const page of pages) {
    const at = route(page);
    const html = files.get(page);
    const refs = references(html.bytes.toString('utf8'));
    const css = refs.css.map((address) => local(address, page)).filter(Boolean);
    const images = refs.images.map((address) => local(address, page)).filter(Boolean);
    // Scripts, with every module they import by a fixed address.
    const js = new Set();
    const queue = refs.js.map((address) => local(address, page)).filter(Boolean);
    while (queue.length > 0) {
      const path = queue.pop();
      if (js.has(path)) continue;
      js.add(path);
      const file = files.get(path);
      if (!file) continue;
      for (const address of staticImports(file.bytes.toString('utf8'))) {
        const next = local(address, path);
        if (next) queue.push(next);
      }
    }
    const cssBytes = sizeOf(css, at);
    const jsBytes = sizeOf([...js], at);
    const imageBytes = sizeOf(images, at);
    const isHome = budget.homePages.includes(at);
    measure(`${at} HTML`, html.transfer, budget.htmlKb);
    measure(`${at} CSS`, cssBytes, budget.cssKb);
    measure(`${at} first-view JavaScript`, jsBytes, isHome ? budget.jsKb.home : budget.jsKb.other);
    measure(
      `${at} first view (page, CSS, JavaScript, text font, images not lazy-loaded)`,
      html.transfer + cssBytes + jsBytes + imageBytes + fontBytes,
      budget.firstViewKb,
    );
  }
  return { problems, rows };
}

if (import.meta.url === new URL(process.argv[1], 'file://').href) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const budgets = JSON.parse(readFileSync(join(root, 'budgets.json'), 'utf8'));
  const dist = join(root, budgets.site.dist);
  if (!existsSync(join(dist, 'index.html'))) {
    console.error(`${budgets.site.dist} is missing: build the website first.`);
    process.exit(2);
  }
  const { problems, rows } = checkSite(readBuild(dist), budgets.site);
  if (process.argv.includes('--report')) {
    for (const { label, bytes, limitKb } of rows)
      console.log(`${kb(bytes).padStart(9)} of ${String(limitKb).padStart(3)} KB  ${label}`);
  }
  if (problems.length > 0) {
    console.error(
      `size budgets broken (budgets.json, 1MM-STD-01 §4.2):\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    );
    process.exit(1);
  }
  const largest = (pattern) =>
    Math.max(...rows.filter((row) => pattern.test(row.label)).map((row) => row.bytes));
  console.log(
    `size budgets: website within budget (${rows.length} measures; largest first view ${kb(largest(/first view/))} of ${budgets.site.firstViewKb} KB, largest HTML ${kb(largest(/ HTML$/))} of ${budgets.site.htmlKb} KB)`,
  );
}
