// A local stand-in for the breached-password range API, for the real-API browser run only.
// The API (APP_ENV=local, PWNED_RANGE_URL) asks `GET /range/<first five hex digits of SHA-1>`
// and expects lines of `<35 hex>:<count>`; padding lines carry a count of 0. One digest, given
// in E2E_BREACHED_SHA1, is answered as breached; every other range is padding only.
// Nothing leaves the machine, so a pull request check does not depend on an outside service.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const port = Number(process.env.E2E_RANGE_PORT);
const digest = (process.env.E2E_BREACHED_SHA1 ?? '').toUpperCase();
if (!port || !/^[0-9A-F]{40}$/.test(digest))
  throw new Error('E2E_RANGE_PORT and E2E_BREACHED_SHA1 (40 hex digits) are required');

/** Padding in the shape of the real service: 35 hex digits that match no password, count 0. */
const padding = (prefix) =>
  Array.from({ length: 8 }, (_, index) => {
    const filler = createHash('sha256').update(`${prefix}:${index}`).digest('hex');
    return `${filler.slice(0, 35).toUpperCase()}:0`;
  });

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
