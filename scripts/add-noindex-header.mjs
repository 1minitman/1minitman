// Adds `X-Robots-Tag: noindex` to a Cloudflare Pages `_headers` file, for every path ([WEB §7]:
// a site that is not production must not be indexed). Used by the deploy workflow:
//   node scripts/add-noindex-header.mjs apps/site/dist/_headers apps/admin/dist/_headers …
//
// The header goes inside the file's existing `/*` rule. Pages keeps one rule per path: a second
// `/*` rule replaces the first, it is not merged with it. Appending a new `/*` block to the
// website's file therefore removed every security header the build had written under `/*`
// (staging, Dec 2026). A new block is written only when the file has no `/*` rule; a missing
// file is created.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const HEADER = '  X-Robots-Tag: noindex';
const isPath = (line) => line.trim() !== '' && !/^\s/.test(line) && !line.startsWith('#');

/** The `_headers` text with noindex in its `/*` rule; unchanged when it is there already. */
export function withNoindex(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === '/*' && isPath(line));
  if (start === -1) {
    const body = text === '' || text.endsWith('\n') ? text : `${text}\n`;
    return `${body}/*\n${HEADER}\n`;
  }
  let end = lines.findIndex((line, index) => index > start && isPath(line));
  if (end === -1) end = lines.length;
  const has = lines
    .slice(start + 1, end)
    .some((line) => /^\s+x-robots-tag\s*:\s*noindex\s*$/i.test(line));
  if (has) return text;
  lines.splice(start + 1, 0, HEADER);
  return lines.join('\n');
}

/** How many rules a `_headers` text has for one path; more than one means Pages drops some. */
export const rulesFor = (text, path) =>
  text.split('\n').filter((line) => isPath(line) && line.trim() === path).length;

if (import.meta.url === new URL(process.argv[1], 'file://').href) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('Usage: node scripts/add-noindex-header.mjs <_headers file> [more files]');
    process.exit(2);
  }
  for (const file of files) {
    const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const after = withNoindex(before);
    if (rulesFor(after, '/*') !== 1) {
      console.error(`${file}: more than one /* rule; Pages would keep only the last.`);
      process.exit(1);
    }
    writeFileSync(file, after);
    console.log(`${file}: X-Robots-Tag: noindex is in the /* rule`);
  }
}
