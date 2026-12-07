// Serves apps/site/dist the way Cloudflare Pages does, for the browser tests: the headers of
// dist/_headers on every matching path (so the Content-Security-Policy is enforced for real),
// <path>/index.html for a folder (with a redirect to the closing slash), and 404.html with a real 404 status for anything else.
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
const port = Number(process.env.PORT ?? 4322);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/** `_headers` rules: a path pattern on its own line, then indented `Name: value` lines. */
function parseHeaders(text) {
  const rules = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line)) {
      const at = line.indexOf(':');
      rules.at(-1)?.headers.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
    } else {
      const pattern = line
        .trim()
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');
      rules.push({ match: new RegExp(`^${pattern}$`), headers: [] });
    }
  }
  return rules;
}
const rules = parseHeaders(readFileSync(join(dist, '_headers'), 'utf8'));

const isFile = (path) => existsSync(path) && statSync(path).isFile();

createServer((request, response) => {
  const { pathname } = new URL(request.url ?? '/', 'http://localhost');
  const path = normalize(decodeURIComponent(pathname));
  const base = join(dist, path);
  let file = [base, `${base}.html`, join(base, 'index.html')].find(isFile);
  let status = 200;
  // As on Pages: a folder's index page lives at the address that ends in a slash.
  if (file === join(base, 'index.html') && !pathname.endsWith('/')) {
    response.writeHead(308, { Location: `${pathname}/` });
    response.end();
    return;
  }
  if (!file || !file.startsWith(dist) || path === '/_headers') {
    file = join(dist, '404.html');
    status = 404;
  }
  for (const rule of rules) {
    if (rule.match.test(pathname))
      for (const [name, value] of rule.headers) response.setHeader(name, value);
  }
  response.writeHead(status, {
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
  });
  createReadStream(file).pipe(response);
}).listen(port, () => console.log(`apps/site/dist on http://localhost:${port}`));
