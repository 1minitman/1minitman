import { writeFileSync } from 'node:fs';
import { PROBLEM_TYPE_PREFIX, SURFACE_NAMES, SURFACES } from '@1minitman/contracts';
import { PROBLEM_CODES_EXTENSION } from '@1minitman/contracts/routes';
import type { Context } from 'hono';
import type { ZodType } from 'zod';
import type { CheckedRoute, ResponseCheck } from '../platform/http/contract-check';
import type { AppEnv } from '../platform/http/context';
import { authoredRoute } from '../platform/http/derive-responses';

/*
 * Every response the API tests produce, against its route's contract (GAP-MOD19-11, P-0616,
 * TRX-401). The test preload installs `recordingCheck`; the run's violations are then held against
 * `contract-violations.baseline.ts` (shrink-only both ways) when the run ends.
 */

interface Declared {
  content?: Record<string, { schema?: unknown }>;
  [PROBLEM_CODES_EXTENSION]?: string[];
}

/** Streams are not checked: their bodies are not one document (P-0616 ruling). */
const STREAMED = ['text/event-stream', 'application/octet-stream'];

/** A schema issue's path with array positions as `*`. */
const schemaPath = (path: readonly PropertyKey[]) =>
  path.map((part) => (typeof part === 'number' ? '*' : String(part))).join('.');

const mediaType = (header: string | null) => header?.split(';')[0]?.trim().toLowerCase() ?? '';
const isJson = (type: string) => type === 'application/json' || type.endsWith('+json');

/**
 * How `res` breaks `route`'s contract, as violation names (none when it keeps it):
 * `undeclared` for a status the route does not declare, `body` for a body on a status declared
 * without content, `schema:<path>` for each field that fails the declared schema, and
 * `code:<code>` for a problem code the route does not declare for the status.
 */
export const violationsOf = async (route: CheckedRoute, res: Response): Promise<string[]> => {
  const type = mediaType(res.headers.get('content-type'));
  if (STREAMED.includes(type)) return [];
  const declared = route.responses[res.status] as Declared | undefined;
  if (!declared) return ['undeclared'];
  const content = Object.entries(declared.content ?? {});
  const text = await res.clone().text();
  if (content.length === 0) return text === '' ? [] : ['body'];
  const [, { schema } = {}] =
    content.find(([declaredType]) => mediaType(declaredType) === type) ?? content[0]!;
  // A declared non-JSON body (an export, an image) is checked for its status only.
  if (!isJson(type) || !schema) return [];
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return ['schema:(not json)'];
  }
  const parsed = (schema as ZodType).safeParse(body);
  const out = parsed.success
    ? []
    : [
        ...new Set(
          // Array positions become `*`: which row breaks depends on the data a run holds.
          parsed.error.issues.map((issue) => `schema:${schemaPath(issue.path) || '(root)'}`),
        ),
      ];
  const codes = declared[PROBLEM_CODES_EXTENSION];
  const problemType = (body as { type?: unknown } | null)?.type;
  if (codes && typeof problemType === 'string' && problemType.startsWith(PROBLEM_TYPE_PREFIX)) {
    const code = problemType.slice(PROBLEM_TYPE_PREFIX.length);
    if (!codes.includes(code)) out.push(`code:${code}`);
  }
  return out;
};

/** The surface a request path belongs to, by the longest base path it starts with. */
export const surfaceOf = (path: string): string =>
  [...SURFACE_NAMES]
    .sort((a, b) => SURFACES[b].basePath.length - SURFACES[a].basePath.length)
    .find(
      (name) => path === SURFACES[name].basePath || path.startsWith(`${SURFACES[name].basePath}/`),
    ) ?? 'none';

/** An operation as the baseline names it: surface, method and the route's own template. */
export const operationKey = (surface: string, route: CheckedRoute) =>
  `${surface} ${route.method.toUpperCase()} ${route.path}`;

/** What one run saw: the operations it reached and each violation with where it first came. */
export interface Recording {
  exercised: Set<string>;
  violations: Map<string, string>;
  /** Milliseconds spent inside the check, for its cost (P-0616 ruling: report it). */
  spentMs: number;
}

export const newRecording = (): Recording => ({
  exercised: new Set(),
  violations: new Map(),
  spentMs: 0,
});

/**
 * Every route definition the contracts package exports, at the top level or one object down
 * (`adminCmsPageRoutes.list`): only these are judged, never a test's own fake route.
 */
export const contractRoutes = (exports: Record<string, unknown>): WeakSet<object> => {
  const found = new WeakSet<object>();
  const isRoute = (value: unknown): value is CheckedRoute =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as CheckedRoute).method === 'string' &&
    typeof (value as CheckedRoute).path === 'string' &&
    typeof (value as CheckedRoute).responses === 'object';
  for (const value of Object.values(exports)) {
    if (isRoute(value)) found.add(value);
    else if (value && typeof value === 'object') {
      for (const inner of Object.values(value)) if (isRoute(inner)) found.add(inner);
    }
  }
  return found;
};

/** A check that records into `recording`; never throws, so a test's own result is unchanged. */
export const recordingCheck =
  (recording: Recording, judged?: WeakSet<object>): ResponseCheck =>
  async (route: CheckedRoute, c: Context<AppEnv>) => {
    // A registered route is its derived copy (P-0630): judge it when its authored constant is a
    // contract route, and check the response against the copy, whose derived answers are declared.
    if (judged && !judged.has(authoredRoute(route))) return;
    const started = performance.now();
    try {
      await record(recording, route, c);
    } finally {
      recording.spentMs += performance.now() - started;
    }
  };

const record = async (recording: Recording, route: CheckedRoute, c: Context<AppEnv>) => {
  const operation = operationKey(surfaceOf(c.req.path), route);
  recording.exercised.add(operation);
  for (const violation of await violationsOf(route, c.res)) {
    const key = `${operation} ${c.res.status} ${violation}`;
    if (!recording.violations.has(key)) {
      recording.violations.set(key, `${c.req.method} ${c.req.path}`);
    }
  }
};

/**
 * The run's verdict against the baseline: a violation not in it is new; an entry whose operation
 * the run reached without that violation is stale (fixed, so the entry must go). Entries for
 * operations the run never reached are not judged, so one file's run stays meaningful.
 */
export const verdict = (recording: Recording, baseline: Record<string, string>) => {
  const operationOf = (key: string) => key.split(' ').slice(0, 3).join(' ');
  return {
    newViolations: [...recording.violations.keys()].filter((key) => !(key in baseline)).sort(),
    stale: Object.keys(baseline)
      .filter((key) => recording.exercised.has(operationOf(key)) && !recording.violations.has(key))
      .sort(),
  };
};

/**
 * The end of a run (the test preload's `afterAll`): writes what the run saw to `out` when given
 * (the baseline is built from it), then throws when a violation is new, on any run, or a listed
 * one is fixed, on a full run only (`enforceStale`).
 */
export const concludeRun = (
  recording: Recording,
  baseline: Record<string, string>,
  out?: string,
  /**
   * Whether a listed violation the run did not see fails it. Only a full run can say: a filtered
   * run can reach an operation without the test file that produced its listed violation (#619).
   */
  enforceStale = false,
): void => {
  if (out) {
    const seen = {
      exercised: [...recording.exercised].sort(),
      violations: Object.fromEntries(recording.violations),
      spentMs: Math.round(recording.spentMs),
    };
    writeFileSync(out, JSON.stringify(seen, null, 1));
  }
  const found = verdict(recording, baseline);
  const newViolations = found.newViolations;
  const stale = enforceStale ? found.stale : [];
  if (newViolations.length + stale.length === 0) return;
  const lines = [
    ...newViolations.map((key) => `  new: ${key} (first: ${recording.violations.get(key)})`),
    ...stale.map((key) => `  fixed, remove from the baseline: ${key}`),
  ];
  throw new Error(
    `responses against their contracts (GAP-MOD19-11): ${newViolations.length} new, ${stale.length} stale\n${lines.join('\n')}`,
  );
};
