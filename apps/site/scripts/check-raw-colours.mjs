// CI gate [WEB §7]: no raw colour in the website's source. Colours come from
// packages/tokens (tokens.css variables or the typed export), never a literal.
// ESLint does not read .astro or .css files, so this covers them (and .ts, .js, .mjs).
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('..', import.meta.url));
const ROOTS = ['src', 'integrations'];
const EXTENSIONS = new Set(['.astro', '.css', '.ts', '.js', '.mjs']);
// #RGB, #RGBA, #RRGGBB, #RRGGBBAA (not an HTML entity such as &#123;), and every colour function (rgb(), hsl(), color-mix() ...).
// Named colours (red, white) are not detected: review catches those.
const RAW_COLOUR =
  /(?<![&\w])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklch|oklab|color|color-mix)\(/gi;

const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return EXTENSIONS.has(extname(entry.name)) ? [path] : [];
  });

const problems = [];
for (const file of ROOTS.flatMap((root) => files(join(app, root)))) {
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      // A fragment link (href="#main") is not a colour.
      const text = line.replace(/href=["']#[\w-]*["']/g, '');
      for (const [match] of text.matchAll(RAW_COLOUR)) {
        problems.push(`${relative(app, file)}:${index + 1}: ${match}`);
      }
    });
}

if (problems.length > 0) {
  console.error(
    `Raw colours found; use a token instead:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
  );
  process.exit(1);
}
console.log('raw colours: none');
