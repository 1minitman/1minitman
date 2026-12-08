// CI gate [WEB §7], 1MM-STD-04 §17: the website's source holds no raw colour and no hand-written
// type or radius value. Colours come from packages/tokens (tokens.css variables or the typed
// export), never a literal; type styles and radii are the token classes (text-h1 to text-label,
// rounded-sm to rounded-xl), never an arbitrary value such as text-[14px].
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
// The pattern of the lint block `designTokensOnly` (eslint.config.mjs): an arbitrary font size,
// line height, letter spacing or radius in a class, with or without a variant (md:text-[64px]),
// and a radius on one side or corner (rounded-t-[3px]), which the lint pattern does not catch.
// Not detected: a font size written in a style attribute or a CSS rule; review catches those.
const ARBITRARY_TYPE = /(?<![\w-])(?:text|leading|tracking|rounded(?:-[a-z]{1,2})?)-\[[^\]\s]*\]?/g;

/** The problems of one source text, as `{ line, kind, match }`; `kind` is 'colour' or 'type'. */
export function problemsOf(source) {
  const problems = [];
  source.split('\n').forEach((line, index) => {
    // A fragment link (href="#main") is not a colour.
    const text = line.replace(/href=["']#[\w-]*["']/g, '');
    for (const [match] of text.matchAll(RAW_COLOUR)) {
      problems.push({ line: index + 1, kind: 'colour', match });
    }
    for (const [match] of text.matchAll(ARBITRARY_TYPE)) {
      problems.push({ line: index + 1, kind: 'type', match });
    }
  });
  return problems;
}

const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return EXTENSIONS.has(extname(entry.name)) ? [path] : [];
  });

// Run as a script (not when a test imports `problemsOf`).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = ROOTS.flatMap((root) => files(join(app, root))).flatMap((file) =>
    problemsOf(readFileSync(file, 'utf8')).map(
      ({ line, kind, match }) => `${relative(app, file)}:${line}: ${match} (${kind})`,
    ),
  );
  if (found.length > 0) {
    console.error(
      `Raw colours or hand-written type values found; use a token instead:\n${found.map((p) => `  - ${p}`).join('\n')}`,
    );
    process.exit(1);
  }
  console.log('raw colours: none; arbitrary type values: none');
}
