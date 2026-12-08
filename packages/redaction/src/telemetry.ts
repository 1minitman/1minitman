import { endsSafely, isSensitiveKey, REDACTED } from './keys';
import { redactText } from './log';
import { BUILD_KEYS, SCRIPT_ADDRESS_KEYS, scrubText, type ScrubTextOptions } from './report';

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

/**
 * Free text bound for Sentry. Two rules, one after the other (GAP-MOD00-75):
 *
 * 1. the logger's (`redactText`): credentials, e-mail addresses and invite tokens in a path;
 * 2. the clients' report rule (`scrubText`), which is stricter because a report leaves the
 *    company: URL query strings and fragments, identifier-like path segments, long runs of digits
 *    (a phone or card number), long opaque runs (a key or hash), and the value of a `key: value`
 *    or `"key":"value"` pair whose key is a sensitive name, also when the pair sits inside a
 *    string (a JSON line in an error message).
 *
 * The logger's own output is not changed by this: it still applies the first rule only.
 */
export const scrubTelemetryText = (text: string, options: ScrubTextOptions = {}): string =>
  scrubText(redactText(text), options);

/**
 * Whether a field identifies the build and is kept whole: the event fields the client rule keeps
 * (`release`, `environment`, `sdk`, `debug_meta`) and the attributes the SDK writes with the same
 * values on every span. A deploy's release is the 40-character commit hash, which the text rule
 * would take for a key or a hash and replace (review of #109).
 */
const isBuildKey = (name: string): boolean =>
  BUILD_KEYS.has(name) ||
  name === 'sentry.release' ||
  name === 'sentry.environment' ||
  name.startsWith('sentry.sdk.');

const MAX_DEPTH = 12;

/**
 * The redaction backstop for everything Sentry sends (MOD-00 behaviour 16): a field whose name is
 * sensitive (the logger's rule) is replaced, and every string is scrubbed by `scrubTelemetryText`.
 * As in a client report, a script address keeps its path, a field named as a reference
 * (`trace_id`, `job_id`) keeps its long run, and the fields that identify the build are kept whole.
 * Items of a list are read under the list's own name.
 */
export const scrubTelemetry = (value: unknown, depth = 0, key = ''): unknown => {
  if (typeof value === 'string') {
    const isScript = SCRIPT_ADDRESS_KEYS.has(key);
    return scrubTelemetryText(value, {
      keepPaths: isScript,
      keepRuns: isScript || endsSafely(key),
    });
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => scrubTelemetry(item, depth + 1, key));
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    if (isBuildKey(name)) out[name] = item;
    else
      out[name] =
        !STRUCTURAL_KEYS.has(name) && isSensitiveKey(name)
          ? REDACTED
          : scrubTelemetry(item, depth + 1, name);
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
