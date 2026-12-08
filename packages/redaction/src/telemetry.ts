import { isSensitiveKey, REDACTED } from './keys';
import { redactText } from './log';

/**
 * What a server process may send to Sentry (the API and the worker) [TR §14], 1MM-STD-12. One
 * definition for both, so the two cannot drift apart: the collection settings, and the scrubbing
 * of every event, breadcrumb and span on its way out. Nothing here imports the Sentry SDK; the
 * shapes are the SDK's, described structurally.
 */

/**
 * Sentry's `dataCollection` option: no user fields, cookies, headers, bodies, query parameters,
 * database values, queue arguments or local variables.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [] as never[],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};

/**
 * Span and event keys that the redaction rule would drop for one word (`code`, `query`) but that
 * carry a status or a query with its values already replaced by placeholders.
 */
const STRUCTURAL_KEYS = new Set([
  'status_code',
  'http.response.status_code',
  'db.response.status_code',
  'db.query.text',
  'db.query.summary',
]);

/** `https://host/path?x=1` and `/path?x=1` lose their query string, which may be personal. */
const QUERY_IN_URL = /((?:\bhttps?:\/\/|(?<![\w/])\/)[^\s?#"'<>]*)\?[^\s#"'<>]*/g;

/** Free text bound for Sentry: credentials, e-mail addresses and URL query strings removed. */
export const scrubTelemetryText = (text: string): string =>
  redactText(text).replace(QUERY_IN_URL, '$1');

const MAX_DEPTH = 12;

/**
 * The redaction backstop for everything Sentry sends (MOD-00 behaviour 16): a field whose name is
 * sensitive (the logger's rule) is replaced, and every string is scrubbed of credentials, e-mail
 * addresses and URL query strings.
 */
export const scrubTelemetry = (value: unknown, depth = 0): unknown => {
  if (typeof value === 'string') return scrubTelemetryText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => scrubTelemetry(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] =
      !STRUCTURAL_KEYS.has(key) && isSensitiveKey(key) ? REDACTED : scrubTelemetry(item, depth + 1);
  }
  return out;
};

/** The contexts an event keeps: its trace and the runtime's name and version. */
const KEPT_CONTEXTS = new Set(['trace', 'runtime']);

/**
 * `beforeSend` for a server process, and the scrubbing of a breadcrumb. The event is scrubbed
 * (`scrubTelemetry`), and what Sentry attaches about the request and the machine is removed: the
 * user; the request's cookies, headers, body and query string; the host name; the list of
 * installed modules; and every context but the trace and the runtime (so no device, operating
 * system, locale, memory or cloud details).
 */
export const scrubSentryEvent = <E extends object>(event: E): E => {
  const out = scrubTelemetry(event) as E & {
    user?: unknown;
    server_name?: unknown;
    modules?: unknown;
    request?: Record<string, unknown>;
    contexts?: Record<string, unknown>;
  };
  delete out.user;
  delete out.server_name;
  delete out.modules;
  if (out.request) {
    delete out.request.cookies;
    delete out.request.headers;
    delete out.request.data;
    delete out.request.query_string;
  }
  if (out.contexts) {
    for (const name of Object.keys(out.contexts)) {
      if (!KEPT_CONTEXTS.has(name)) delete out.contexts[name];
    }
  }
  return out;
};

/**
 * `beforeBreadcrumb` for a server process. A `console` line is not kept at all: what a process
 * means to record goes through its logger, and a line written past it is the likeliest place for
 * personal data. Every other breadcrumb is scrubbed as an event is.
 */
export const scrubSentryBreadcrumb = <B extends { category?: string }>(breadcrumb: B): B | null =>
  breadcrumb.category === 'console' ? null : scrubSentryEvent(breadcrumb);
