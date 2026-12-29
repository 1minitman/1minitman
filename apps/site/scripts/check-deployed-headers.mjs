// Checks that a deployed copy of the website, the console or the billing web app answers with the
// headers its build wrote into dist/_headers [WEB §3.12] (P-1115 for the console and the web app): a host that drops the file, or a proxy rule that rewrites a header,
// shows here and nowhere in the local tests (which serve dist/_headers themselves).
//   node apps/site/scripts/check-deployed-headers.mjs https://preview.example.org [path/to/_headers]
//   node apps/site/scripts/check-deployed-headers.mjs https://admin.example.org apps/admin/dist/_headers
// Read-only: it sends GET requests for a few public paths and nothing else. No dependencies.
//
// The build to compare with is the one in apps/site/dist, so build the same commit first. One
// part of the policy differs by design: the origin in connect-src is the API address the build
// was given, and a local build names a different API from a deployed one. Say which API the
// deployed site must name with EXPECTED_API_ORIGIN (e.g. https://api.example.org): any other
// origin is then a problem. Without it, a different https origin passes with a note that says
// connect-src was not checked; a different origin that is not https is always a problem.
//
// A preview behind Cloudflare Access answers with its sign-in page. To read it, give a service
// token in the environment (never on the command line, never in a file of this repository):
// CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, sent as the two request headers Access reads.
// The token is sent to an https address only.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CSP = 'content-security-policy';

/**
 * `_headers` rules: a path pattern on its own line, then indented `Name: value` lines. An
 * indented `! Name` detaches a header an earlier matching rule set (the console's and the billing
 * web app's `/assets/*`, P-1115); it is kept as the name with a null value.
 */
export function parseHeaders(text) {
  const rules = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line) && line.trimStart().startsWith('! ') && rules.length > 0) {
      rules.at(-1).headers.push([line.trimStart().slice(2).trim().toLowerCase(), null]);
    } else if (/^\s/.test(line)) {
      const at = line.indexOf(':');
      if (at === -1 || rules.length === 0)
        throw new Error(`_headers: cannot read "${line.trim()}"`);
      rules
        .at(-1)
        .headers.push([line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()]);
    } else {
      rules.push({ pattern: line.trim(), headers: [] });
    }
  }
  return rules;
}

const matches = (pattern, pathname) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(
    pathname,
  );

/**
 * The headers `_headers` promises for one path: name (lower case) → value. Rules apply in file
 * order. When two matching rules set the same header, Cloudflare Pages sends both values joined
 * by a comma; `! Name` removes what earlier rules set.
 */
export function expectedFor(rules, pathname) {
  const expected = new Map();
  for (const rule of rules) {
    if (!matches(rule.pattern, pathname)) continue;
    for (const [name, value] of rule.headers) {
      if (value === null) expected.delete(name);
      else expected.set(name, expected.has(name) ? `${expected.get(name)}, ${value}` : value);
    }
  }
  return expected;
}

/** A policy as directive name → its sources, in the order written. */
const directives = (policy) =>
  new Map(
    policy
      .split(';')
      .map((part) => part.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...sources]) => [name.toLowerCase(), sources]),
  );

const isOrigin = (source) => /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(source);

/**
 * Compares two policies directive by directive. The one place they may differ is the API origin
 * in connect-src (one origin at most, in the same position). With `apiOrigin`, the deployed
 * policy must name exactly that origin. Without it, another https origin passes with a note
 * saying it was not checked; anything else is a problem.
 */
export function comparePolicy(expected, actual, { apiOrigin } = {}) {
  const problems = [];
  const notes = [];
  const want = directives(expected);
  const got = directives(actual);
  for (const [name, built] of want) {
    if (!got.has(name)) {
      problems.push(`${CSP}: ${name} is missing`);
      continue;
    }
    const theirs = got.get(name);
    const isApiSlot = name === 'connect-src' && built.filter(isOrigin).length === 1;
    const sources =
      isApiSlot && apiOrigin ? built.map((s) => (isOrigin(s) ? apiOrigin : s)) : built;
    if (sources.join(' ') === theirs.join(' ')) continue;
    const theirOrigins = theirs.filter(isOrigin);
    const onlyTheOriginDiffers =
      isApiSlot &&
      !apiOrigin &&
      sources.length === theirs.length &&
      sources.every(
        (source, i) => source === theirs[i] || (isOrigin(source) && isOrigin(theirs[i])),
      ) &&
      theirOrigins.length === 1 &&
      theirOrigins[0].toLowerCase().startsWith('https://');
    if (onlyTheOriginDiffers) {
      notes.push(
        `connect-src was not checked: it names ${theirOrigins[0]} (the build here names ${built.filter(isOrigin)[0]}); set EXPECTED_API_ORIGIN to check it`,
      );
    } else {
      problems.push(`${CSP}: ${name} is "${theirs.join(' ')}", expected "${sources.join(' ')}"`);
    }
  }
  for (const name of got.keys()) {
    if (!want.has(name)) problems.push(`${CSP}: ${name} is not in the build's policy`);
  }
  return { problems, notes };
}

/** Problems and notes for one answer: `actual` is a Headers object or a name → value Map. */
export function compare(expected, actual, options = {}) {
  const problems = [];
  const notes = [];
  for (const [name, value] of expected) {
    const got = actual.get(name);
    if (got === null || got === undefined) problems.push(`${name} is missing`);
    else if (name === CSP) {
      const result = comparePolicy(value, got, options);
      problems.push(...result.problems);
      notes.push(...result.notes);
    } else if (got.trim() !== value)
      problems.push(`${name} is "${got.trim()}", expected "${value}"`);
  }
  return { problems, notes };
}

/**
 * A page, a page in a locale folder, a file, a fingerprinted file and an address with no page.
 * The website's fingerprinted files are in `_astro/`; the console's and the billing web app's
 * (Vite builds, P-1115) in `assets/`. On those two apps every address with no file is the app
 * shell, so `/fr/` and `/no-such-page` are client routes there.
 */
export function pathsToCheck(dist) {
  const paths = ['/', '/fr/', '/favicon.svg', '/no-such-page'];
  for (const folder of ['_astro', 'assets']) {
    const assets = join(dist, folder);
    const asset = existsSync(assets) && readdirSync(assets).find((name) => name.endsWith('.css'));
    if (asset) paths.push(`/${folder}/${asset}`);
  }
  return paths;
}

/** Checks every path against the rules. `fetchImpl` is the global fetch unless a test gives one. */
export async function check(
  site,
  rules,
  paths,
  { requestHeaders = {}, apiOrigin, fetchImpl = fetch } = {},
) {
  const problems = [];
  const notes = new Set();
  for (const path of paths) {
    const url = new URL(path, site);
    const expected = expectedFor(rules, url.pathname);
    // An empty or half-written _headers must not read as a match.
    if (expected.size === 0) {
      problems.push(
        `${url.pathname}: _headers promises no header for this path, so nothing was checked`,
      );
      continue;
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        headers: requestHeaders,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      problems.push(`${url.pathname}: no answer (${error.message})`);
      continue;
    }
    const location = response.headers.get('location');
    // A redirect to another host is a sign-in wall, not the site.
    if (response.status >= 300 && response.status < 400 && location) {
      const target = new URL(location, url);
      if (target.host !== url.host) {
        problems.push(
          `${url.pathname}: redirected to ${target.host}, a sign-in page; the site's own headers cannot be read without a service token`,
        );
        continue;
      }
    }
    if (response.status === 401 || response.status === 403) {
      problems.push(`${url.pathname}: answered ${response.status}; the site cannot be read`);
      continue;
    }
    const result = compare(expected, response.headers, { apiOrigin });
    problems.push(...result.problems.map((problem) => `${url.pathname}: ${problem}`));
    for (const note of result.notes) notes.add(note);
  }
  return { problems, notes: [...notes] };
}

/**
 * The request headers for a service token in `env`, or none. Throws when a token is set and the
 * site is not https: the token would cross the network in the clear.
 */
export function tokenHeaders(site, env) {
  const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = env;
  if (!id && !secret) return {};
  if (!id || !secret) {
    throw new Error('set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or neither');
  }
  if (new URL(site).protocol !== 'https:') {
    throw new Error('a service token is sent to an https address only; unset it or use https');
  }
  return { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret };
}

/**
 * The host to check, as given on the command line: an http(s) address with its scheme. A bare host
 * name (for example a deployment variable set to `admin.example.org`) is refused with a clear
 * message rather than failing later as an invalid URL.
 */
export function siteFrom(value) {
  if (!/^https?:\/\/[^/\s]+/i.test(value ?? '')) {
    throw new Error(
      `the host to check must be an address with its scheme, such as https://admin.example.org, not "${value}"`,
    );
  }
  return value;
}

/** EXPECTED_API_ORIGIN as an origin, or undefined when it is not set. Throws on anything else. */
export function apiOriginFrom(env) {
  const value = env.EXPECTED_API_ORIGIN;
  if (!value) return undefined;
  if (!isOrigin(value))
    throw new Error(
      `EXPECTED_API_ORIGIN must be an origin such as https://api.example.org, not "${value}"`,
    );
  return value;
}

if (import.meta.url === new URL(process.argv[1], 'file://').href) {
  const site = process.argv[2];
  const dist = fileURLToPath(new URL('../dist', import.meta.url));
  const file = process.argv[3] ?? join(dist, '_headers');
  if (!site) {
    console.error('Usage: node check-deployed-headers.mjs <site url> [path to _headers]');
    process.exit(2);
  }
  if (!existsSync(file)) {
    console.error(
      `${file} does not exist: build the website first (pnpm --filter @1minitman/site build)`,
    );
    process.exit(2);
  }
  let requestHeaders;
  let apiOrigin;
  try {
    siteFrom(site);
    requestHeaders = tokenHeaders(site, process.env);
    apiOrigin = apiOriginFrom(process.env);
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const rules = parseHeaders(readFileSync(file, 'utf8'));
  const paths = pathsToCheck(dirname(file));
  const { problems, notes } = await check(site, rules, paths, { requestHeaders, apiOrigin });
  for (const note of notes) console.log(`note: ${note}`);
  if (problems.length > 0) {
    console.error(
      `deployed headers differ from ${file}:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    );
    process.exit(1);
  }
  console.log(`deployed headers on ${site}: ${paths.length} paths match ${file}`);
}
