// A local stand-in for the breached-password range API, for the real-API browser run only.
// The API (APP_ENV=local, PWNED_RANGE_URL) asks `GET /range/<first five hex digits of SHA-1>`
// and expects lines of `<35 hex>:<count>`; padding lines carry a count of 0. One password,
// given in E2E_BREACHED_PASSWORD, is answered as breached; every other range is padding only.
// Nothing leaves the machine, so a pull request check does not depend on an outside service.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const port = Number(process.env.E2E_RANGE_PORT);
const breached = process.env.E2E_BREACHED_PASSWORD;
if (!port || !breached) throw new Error('E2E_RANGE_PORT and E2E_BREACHED_PASSWORD are required');

const sha1 = (text) => createHash('sha1').update(text, 'utf8').digest('hex').toUpperCase();
const digest = sha1(breached.normalize('NFC'));
/** Padding in the shape of the real service: suffixes that match no password, count 0. */
const padding = (prefix) =>
  Array.from({ length: 8 }, (_, index) => `${sha1(`${prefix}:${index}`).slice(5)}:0`);

createServer((request, response) => {
  const match = /^\/range\/([0-9A-Fa-f]{5})$/.exec(request.url ?? '');
  if (request.method !== 'GET' || !match) {
    response.writeHead(match ? 405 : 404).end();
    return;
  }
  const prefix = match[1].toUpperCase();
  const lines = padding(prefix);
  if (digest.startsWith(prefix)) lines.push(`${digest.slice(5)}:1`);
  response.writeHead(200, { 'content-type': 'text/plain' }).end(lines.join('\r\n'));
}).listen(port, '127.0.0.1');
