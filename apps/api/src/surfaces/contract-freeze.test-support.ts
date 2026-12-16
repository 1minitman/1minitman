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
  /** The methods the call may use; null when the call does not say. */
  methods: Method[] | null;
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

/**
 * What a name stands for where it is used (P-0603), by lexical scope: the walk keeps a stack of
 * scopes (a function's parameters, a block's or a loop's declarations), and the innermost one that
 * declares the name decides. A `const` initialised with a string or template literal stands for
 * that literal; a parameter typed as a union of method literals (`method: 'POST' | 'DELETE'`) for
 * those methods. Any other declaration still shadows outer ones and stands for nothing, so the
 * name stays a `${…}` hole. Parsing needs no parent pointers for this (the merge-group timeout).
 */
type Binding =
  | { kind: 'string'; init: ts.Node; depth: number }
  | { kind: 'methods'; methods: Method[] }
  | { kind: 'other' };
type Scopes = Map<string, Binding>[];

const lookup = (name: string, scopes: Scopes): { binding: Binding; depth: number } | null => {
  for (let depth = scopes.length - 1; depth >= 0; depth -= 1) {
    const binding = scopes[depth]!.get(name);
    if (binding) return { binding, depth };
  }
  return null;
};

const methodUnion = (type: ts.TypeNode | undefined): Method[] | null => {
  if (!type) return null;
  const literals = ts.isUnionTypeNode(type) ? type.types : [type];
  const found = literals.flatMap((t) =>
    ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) && isMethod(t.literal.text)
      ? [t.literal.text]
      : [],
  );
  return found.length === literals.length && found.length > 0 ? found : null;
};

const isLiteralInit = (init: ts.Node | undefined): init is ts.Node =>
  init !== undefined &&
  (ts.isStringLiteral(init) ||
    ts.isNoSubstitutionTemplateLiteral(init) ||
    ts.isTemplateExpression(init));

/** The names a declaration list binds, at stack depth `depth`. */
const bindList = (list: ts.VariableDeclarationList, depth: number, scope: Map<string, Binding>) => {
  const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
  for (const declaration of list.declarations) {
    if (!ts.isIdentifier(declaration.name)) continue;
    scope.set(
      declaration.name.text,
      isConst && isLiteralInit(declaration.initializer)
        ? { kind: 'string', init: declaration.initializer, depth }
        : { kind: 'other' },
    );
  }
};

/** The scope a node opens, if any: its parameters, or its statements' and loop's declarations. */
const scopeOf = (node: ts.Node, depth: number): Map<string, Binding> | null => {
  if (ts.isFunctionLike(node)) {
    const scope = new Map<string, Binding>();
    for (const param of node.parameters) {
      if (!ts.isIdentifier(param.name)) continue;
      const methods = methodUnion(param.type);
      scope.set(param.name.text, methods ? { kind: 'methods', methods } : { kind: 'other' });
    }
    return scope;
  }
  if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node)) {
    const scope = new Map<string, Binding>();
    const statements = ts.isCaseBlock(node)
      ? node.clauses.flatMap((clause) => [...clause.statements])
      : node.statements;
    for (const statement of statements) {
      if (ts.isVariableStatement(statement)) bindList(statement.declarationList, depth, scope);
    }
    return scope;
  }
  if (
    (ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isForStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    const scope = new Map<string, Binding>();
    // A loop variable takes each value in turn: never one literal, so it only shadows.
    for (const declaration of node.initializer.declarations) {
      if (ts.isIdentifier(declaration.name)) scope.set(declaration.name.text, { kind: 'other' });
    }
    return scope;
  }
  if (
    ts.isCatchClause(node) &&
    node.variableDeclaration &&
    ts.isIdentifier(node.variableDeclaration.name)
  ) {
    return new Map([[node.variableDeclaration.name.text, { kind: 'other' } as Binding]]);
  }
  return null;
};

/** `someRoute.path` of a contracts route constant: its path, else null. */
export type RoutePaths = (constant: string) => string | null;

/**
 * A string or template literal as text, `${…}` replaced by HOLE, a name resolved to the literal it
 * holds and `someRoute.path` to the route's path; null for anything else.
 */
const literalText = (
  node: ts.Node,
  scopes: Scopes,
  routePath: RoutePaths,
  depth = 0,
): string | null => {
  if (depth > 3) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  const held = (name: string): string | null => {
    const found = lookup(name, scopes);
    if (!found || found.binding.kind !== 'string') return null;
    // The initializer's own names resolve where it was declared.
    return literalText(
      found.binding.init,
      scopes.slice(0, found.binding.depth + 1),
      routePath,
      depth + 1,
    );
  };
  if (ts.isIdentifier(node)) return held(node.text);
  if (ts.isTemplateExpression(node)) {
    const span = (expression: ts.Expression): string => {
      if (
        ts.isPropertyAccessExpression(expression) &&
        expression.name.text === 'path' &&
        ts.isIdentifier(expression.expression)
      ) {
        const path = routePath(expression.expression.text);
        if (path !== null) return path;
      }
      if (ts.isIdentifier(expression)) {
        const text = held(expression.text);
        if (text !== null) return text;
      }
      return HOLE;
    };
    return (
      node.head.text +
      node.templateSpans.map((part) => span(part.expression) + part.literal.text).join('')
    );
  }
  return null;
};

const methodsHeldBy = (use: ts.Identifier, scopes: Scopes): Method[] | null => {
  const found = lookup(use.text, scopes);
  if (!found) return null;
  if (found.binding.kind === 'methods') return found.binding.methods;
  if (found.binding.kind === 'string' && ts.isStringLiteral(found.binding.init)) {
    const text = found.binding.init.text;
    return isMethod(text) ? [text] : null;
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

/** The methods an options object names: a literal, or a name holding one or a union of them. */
const methodsFromOptions = (node: ts.Node, scopes: Scopes): Method[] | null => {
  if (!ts.isObjectLiteralExpression(node)) return null;
  for (const property of node.properties) {
    const value = ts.isPropertyAssignment(property)
      ? (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
        property.name.text === 'method'
        ? property.initializer
        : null
      : ts.isShorthandPropertyAssignment(property) && property.name.text === 'method'
        ? property.name
        : null;
    if (!value) continue;
    if (ts.isStringLiteral(value) && isMethod(value.text)) return [value.text];
    if (ts.isIdentifier(value)) {
      const held = methodsHeldBy(value, scopes);
      if (held) return held;
    }
  }
  return null;
};

/** The request calls of one source file. */
export const requestedPathsIn = (
  file: string,
  source: string,
  routePath: RoutePaths = () => null,
): RequestedPath[] => {
  // No parent pointers: the scope stack replaces them, and parsing every test file without them is
  // about twice as fast (P-0599's merge-group timeout).
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const found: RequestedPath[] = [];
  const scopes: Scopes = [];
  const visit = (node: ts.Node) => {
    const opened = scopeOf(node, scopes.length);
    if (opened) scopes.push(opened);
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      const isMethodCall = ts.isPropertyAccessExpression(expression);
      const name = isMethodCall
        ? expression.name.text
        : ts.isIdentifier(expression)
          ? expression.text
          : '';
      const texts = node.arguments.map((arg) => literalText(arg, scopes, routePath));
      const methodArgs = node.arguments.flatMap((arg, i) => {
        const text = texts[i];
        if (text !== null && text !== undefined && isMethod(text)) return [text];
        return ts.isIdentifier(arg) ? (methodsHeldBy(arg, scopes) ?? []) : [];
      });
      const isRequestCall = name in METHOD_OF_HELPER || methodArgs.length > 0;
      if (isRequestCall) {
        const fromOptions = node.arguments
          .map((arg) => methodsFromOptions(arg, scopes))
          .find((m) => m !== null);
        const helper = METHOD_OF_HELPER[name];
        const methods: Method[] | null =
          methodArgs.length > 0
            ? methodArgs
            : (fromOptions ??
              (isMethodCall && name === 'request' ? ['GET'] : helper ? [helper] : null));
        for (const text of texts) {
          if (text === null || text === undefined || isMethod(text)) continue;
          const path = pathOf(text);
          if (path === null || !(path.startsWith('/') || path.startsWith(HOLE))) continue;
          found.push({ methods, segments: path.split('/').slice(1), file });
        }
      }
    }
    ts.forEachChild(node, visit);
    if (opened) scopes.pop();
  };
  visit(sf);
  return found;
};

/** Every `*.test.ts` file under `dir`, recursively. */
export const testFilesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFilesUnder(path);
    // The freeze test's own fixtures (unit cases of this scan) are not requests of the API.
    if (entry.name.startsWith('contract-freeze.')) return [];
    return entry.name.endsWith('.test.ts') ? [path] : [];
  });

/** The request calls of every test file under `dir`. */
export const requestedPathsUnder = (
  dir: string,
  routePath: RoutePaths = () => null,
): RequestedPath[] =>
  testFilesUnder(dir).flatMap((file) =>
    requestedPathsIn(file, readFileSync(file, 'utf8'), routePath),
  );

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
  if (requested.methods !== null && !requested.methods.includes(method.toUpperCase() as Method)) {
    return false;
  }
  const full = template.split('/').slice(1);
  const relative =
    basePath && template.startsWith(`${basePath}/`)
      ? template.slice(basePath.length).split('/').slice(1)
      : null;
  const shapes = relative ? [full, relative] : [full];
  const segments = requested.segments;
  // A trailing `${suffix}` after a literal prefix (`/v1/me/onboarding${query}`): the operation whose
  // template is the prefix itself, so a query string still reads. Never a deeper template: a helper
  // that adds a path names each operation at its call sites (reviewer, #596). Checked before the
  // plain match, where the hole would read as `me.*` and match `/v1/meetups` too.
  const last = segments[segments.length - 1] ?? '';
  if (last.endsWith(HOLE) && !last.slice(0, -1).includes(HOLE) && last.length > 1) {
    const prefix = [...segments.slice(0, -1), last.slice(0, -1)];
    // The prefix must name at least two segments past the surface's base, so `/catalogues${path}`
    // or `/admin/v1${path}` never stands for a whole family of operations.
    const baseSegments = basePath.split('/').filter(Boolean);
    const pastBase =
      prefix.length >= baseSegments.length && baseSegments.every((seg, i) => prefix[i] === seg)
        ? prefix.length - baseSegments.length
        : prefix.length;
    return pastBase >= 2 && shapes.some((shape) => sameShape(prefix, shape));
  }
  return shapes.some((shape) => sameShape(segments, shape));
};
