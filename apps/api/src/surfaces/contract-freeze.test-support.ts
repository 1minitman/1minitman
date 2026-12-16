import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

// The contract freeze of MOD-19 §4.1 (MOD-19-QA-01b, P-0599; TRX-384): what counts as "a test
// calls this operation". A path counts only as an argument of a request call: `app.request`,
// `fetch`, a helper named `request`, `get`, `post`, `put`, `patch`, `del` or `delete`, or any call
// that also passes an HTTP method literal (`call(who, 'POST', path)`). Comments and other strings do
// not count.

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
type Method = (typeof HTTP_METHODS)[number];

/** A path some test requests: its segments (null for a `${…}` piece) and the method, if known. */
export interface RequestedPath {
  method: Method | null;
  /** Each segment as text, with `\u0000` where a `${…}` expression stands. */
  segments: string[];
  file: string;
}

const HOLE = '\u0000';
const METHOD_OF_HELPER: Record<string, Method | null> = {
  request: null,
  fetch: 'GET',
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  del: 'DELETE',
  delete: 'DELETE',
};

const isMethod = (text: string): text is Method =>
  (HTTP_METHODS as readonly string[]).includes(text);

/** A string or template literal as text, `${…}` replaced by HOLE; null for anything else. */
const literalText = (node: ts.Node): string | null => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => HOLE + span.literal.text).join('');
  }
  return null;
};

/** The path part of a requested URL: from its first `/` (or a leading hole), without the query. */
const pathOf = (text: string): string | null => {
  const start = text.startsWith(HOLE) ? 0 : text.indexOf('/');
  if (start < 0) return null;
  let path = text.slice(start);
  // An absolute URL in a literal (`http://local/v1/x`): keep what follows the host.
  const scheme = path.match(/^\/\/[^/]+/);
  if (scheme) path = path.slice(scheme[0].length);
  const query = path.indexOf('?');
  if (query >= 0) path = path.slice(0, query);
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
};

const methodFromOptions = (node: ts.Node): Method | null => {
  if (!ts.isObjectLiteralExpression(node)) return null;
  for (const property of node.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === 'method' &&
      ts.isStringLiteral(property.initializer) &&
      isMethod(property.initializer.text)
    ) {
      return property.initializer.text;
    }
  }
  return null;
};

/** The request calls of one source file. */
export const requestedPathsIn = (file: string, source: string): RequestedPath[] => {
  // No parent pointers: the scan reads each call's own children only, and parsing without them is
  // about twice as fast over every test file (P-0599 follow-up, the merge-group timeout).
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const found: RequestedPath[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      const isMethodCall = ts.isPropertyAccessExpression(expression);
      const name = isMethodCall
        ? expression.name.text
        : ts.isIdentifier(expression)
          ? expression.text
          : '';
      const texts = node.arguments.map(literalText);
      const methodArg = texts.find((text): text is Method => text !== null && isMethod(text));
      const isRequestCall = name in METHOD_OF_HELPER || methodArg !== undefined;
      if (isRequestCall) {
        const method =
          methodArg ??
          node.arguments.map(methodFromOptions).find((m) => m !== null) ??
          (isMethodCall && name === 'request' ? 'GET' : (METHOD_OF_HELPER[name] ?? null));
        for (const text of texts) {
          if (text === null || isMethod(text)) continue;
          const path = pathOf(text);
          if (path === null || !(path.startsWith('/') || path.startsWith(HOLE))) continue;
          found.push({ method, segments: path.split('/').slice(1), file });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

/** Every `*.test.ts` file under `dir`, recursively. */
export const testFilesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFilesUnder(path);
    return entry.name.endsWith('.test.ts') ? [path] : [];
  });

/** The request calls of every test file under `dir`. */
export const requestedPathsUnder = (dir: string): RequestedPath[] =>
  testFilesUnder(dir).flatMap((file) => requestedPathsIn(file, readFileSync(file, 'utf8')));

/** A requested segment with holes, compiled once (the scan compares each against every template). */
const holePatterns = new Map<string, RegExp>();
const holePattern = (requested: string): RegExp => {
  let pattern = holePatterns.get(requested);
  if (!pattern) {
    const body = requested
      .split(HOLE)
      .map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    pattern = new RegExp(`^${body}$`);
    holePatterns.set(requested, pattern);
  }
  return pattern;
};

const segmentMatches = (requested: string, template: string): boolean => {
  if (template.startsWith('{') && template.endsWith('}')) return requested.length > 0;
  if (!requested.includes(HOLE)) return requested === template;
  return holePattern(requested).test(template);
};

/** True when the requested segments name the template's segments (same length). */
const sameShape = (requested: string[], template: string[]) =>
  requested.length === template.length &&
  requested.every((segment, i) => segmentMatches(segment, template[i]!));

/**
 * True when `requested` calls the operation `method template` of a surface whose paths start with
 * `basePath`: as the whole path, as the path after the base (helpers that add it), or after a
 * leading `${…}` that stands for the base.
 */
export const calls = (
  requested: RequestedPath,
  method: string,
  template: string,
  basePath: string,
): boolean => {
  if (requested.method !== null && requested.method !== method.toUpperCase()) return false;
  const full = template.split('/').slice(1);
  const relative =
    basePath && template.startsWith(`${basePath}/`)
      ? template.slice(basePath.length).split('/').slice(1)
      : null;
  const shapes = relative ? [full, relative] : [full];
  const segments = requested.segments;
  if (shapes.some((shape) => sameShape(segments, shape))) return true;
  // A leading `${base}`: the rest names the tail of the template.
  if (segments[0] === HOLE && segments.length > 1) {
    const rest = segments.slice(1);
    return shapes.some(
      (shape) =>
        shape.length > rest.length && sameShape(rest, shape.slice(shape.length - rest.length)),
    );
  }
  return false;
};
