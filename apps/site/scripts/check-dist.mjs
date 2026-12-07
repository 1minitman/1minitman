// CI gates on the built website (apps/site/dist) [WEB §7]:
//   1. link checker: every internal link, stylesheet, script and image resolves to a built file;
//   2. JSON-LD validator: every <script type="application/ld+json"> parses and names its
//      schema.org context and type;
//   3. security.txt [WEB §3.12]: present, with a contact and an expiry at least 30 days away
//      (RFC 9116).
// Run after `pnpm build`. Pages are read with parse5, as a browser would read them.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
if (!existsSync(dist)) {
  console.error('apps/site/dist is missing: run `pnpm build` first.');
  process.exit(1);
}
const problems = [];
const MIN_SECURITY_TXT_DAYS = 30;

const htmlFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return htmlFiles(path);
    return entry.name.endsWith('.html') ? [path] : [];
  });

/** How Cloudflare Pages finds a file for a path: the file, <path>.html, or <path>/index.html. */
const resolves = (path) =>
  [path, `${path}.html`, join(path, 'index.html')].some(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );

/** Every element of a parsed page, templates included. */
function* elements(node) {
  if (node.tagName) yield node;
  for (const child of node.childNodes ?? []) yield* elements(child);
  if (node.content) yield* elements(node.content);
}

const pages = htmlFiles(dist);
let links = 0;
let blocks = 0;
for (const file of pages) {
  const page = relative(dist, file);
  for (const element of elements(parse(readFileSync(file, 'utf8')))) {
    const attr = (name) => element.attrs.find((a) => a.name === name)?.value;

    // ---- 1. Links: href, src and every candidate of a srcset
    const urls = [attr('href'), attr('src')];
    for (const candidate of (attr('srcset') ?? '').split(','))
      urls.push(candidate.trim().split(/\s+/)[0]);
    for (const url of urls) {
      if (!url || url.startsWith('#') || /^(mailto|tel|data|https?):/i.test(url)) continue;
      links += 1;
      const path = decodeURIComponent(url.split(/[?#]/)[0]);
      const target = path.startsWith('/') ? join(dist, path) : join(dirname(file), path);
      if (!resolves(target)) problems.push(`${page}: broken link ${url}`);
    }

    // ---- 2. JSON-LD
    if (
      element.tagName !== 'script' ||
      attr('type')?.trim().toLowerCase() !== 'application/ld+json'
    ) {
      continue;
    }
    blocks += 1;
    let data;
    try {
      data = JSON.parse(element.childNodes.map((child) => child.value ?? '').join(''));
    } catch (error) {
      problems.push(`${page}: JSON-LD does not parse (${error.message})`);
      continue;
    }
    for (const item of Array.isArray(data) ? data : [data]) {
      const context = typeof item?.['@context'] === 'string' ? item['@context'] : '';
      if (!/^https?:\/\/schema\.org\/?$/.test(context)) {
        problems.push(`${page}: JSON-LD "@context" must be https://schema.org`);
      }
      if (!item?.['@type'] && !Array.isArray(item?.['@graph'])) {
        problems.push(`${page}: JSON-LD needs "@type" (or an "@graph")`);
      }
    }
  }
}

// ---- 3. security.txt
const securityTxt = join(dist, '.well-known/security.txt');
if (!existsSync(securityTxt)) {
  problems.push('.well-known/security.txt is missing');
} else {
  const text = readFileSync(securityTxt, 'utf8');
  if (!/^Contact: (mailto:|https:\/\/)\S+$/m.test(text)) problems.push('security.txt: no Contact');
  const expires = Date.parse(/^Expires: (\S+)$/m.exec(text)?.[1] ?? '');
  // A build never ships a file that is about to lapse (TRX-111); the deployed file is watched
  // separately (GAP-MOD19-07).
  if (!(expires > Date.now() + MIN_SECURITY_TXT_DAYS * 86_400_000)) {
    problems.push(
      `security.txt: Expires is missing or less than ${MIN_SECURITY_TXT_DAYS} days away`,
    );
  }
}
if (!existsSync(join(dist, '_headers'))) problems.push('_headers is missing');

if (problems.length > 0) {
  console.error(`Website build checks failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log(
  `website build: ${pages.length} pages, ${links} internal links resolve, ${blocks} JSON-LD blocks valid, security.txt current`,
);
