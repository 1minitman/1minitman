// Fails when the API contract changes in a way that breaks existing clients, compared with a
// base branch:   node scripts/check-contract-breaking.mjs origin/develop
// Tested in apps/site/scripts/contract-breaking.test.mjs (that workspace has the test runner).
// Released apps keep calling old endpoints for months, so a contract may grow but not shrink.
// Checked per surface: removed paths, removed operations, removed success responses,
// removed response fields, and newly required request fields. An `allOf` (what zod's `.extend()`
// emits) is read as the object its branches make together, so a change inside a branch counts
// (MOD-00-CI-followup-breaking-check-allof, P-0411).
// A document committed as parts (packages/contracts/openapi/<surface>/, P-0573) is assembled
// whole before it is compared, on either side; a base with the one-file layout is read as before.
// Fails closed: a base read that fails for any reason other than an absent path stops the check.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  assembleDocument,
  readOpenApiDocument,
} from '../packages/contracts/scripts/openapi-parts.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const base = process.argv[2] ?? 'origin/develop';
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
const OPENAPI = 'packages/contracts/openapi';

const GIT_MAX_BUFFER = 256 * 1024 * 1024; // generous: a large document must never be cut short

/** Runs git in the repo and returns its stdout; any failure throws. */
const runGit = (args) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/**
 * Reads `packages/contracts/openapi/<file>` on `ref` through `git` (which returns stdout or
 * throws). Returns null only when git lists no such path on that ref; any other failure, a bad
 * ref, an exec error or a buffer overrun, throws, so the check fails closed and never reads an
 * error as "the base has no document" (P-0573).
 */
export const baseFileReader = (git, ref) => (file) => {
  const path = `${OPENAPI}/${file}`;
  if (git(['ls-tree', '--name-only', ref, '--', path]).trim() === '') return null;
  return git(['show', `${ref}:${path}`]);
};

/** The whole document of `surface` on `ref`, or null when the ref has none; errors propagate. */
export const documentOnBase = (git, ref, surface) =>
  assembleDocument(baseFileReader(git, ref), surface);

const resolve = (doc, schema) => {
  if (!schema) return {};
  if (schema.$ref)
    return resolve(
      doc,
      schema.$ref
        .split('/')
        .slice(1)
        .reduce((node, key) => node?.[key], doc),
    );
  return schema;
};
/**
 * A schema with `allOf` merged into one object: the properties and `required` of every branch
 * (each resolved and merged in turn) and of the schema itself. Other keywords of the schema are
 * kept. A union inside a branch adds no properties here (contracts do not nest them so today).
 * Without `allOf`, the resolved schema.
 */
export const flattened = (doc, schema, seen = new Set()) => {
  const resolved = resolve(doc, schema);
  if (!Array.isArray(resolved.allOf) || seen.has(resolved)) return resolved;
  seen.add(resolved);
  const { allOf, ...own } = resolved;
  const merged = { ...own, properties: { ...own.properties }, required: [...(own.required ?? [])] };
  for (const branch of allOf) {
    const part = flattened(doc, branch, seen);
    Object.assign(merged.properties, part.properties ?? {});
    merged.required.push(...(part.required ?? []));
    if (!merged.type && part.type) merged.type = part.type;
  }
  merged.required = [...new Set(merged.required)];
  return merged;
};

const jsonSchema = (doc, holder) => flattened(doc, holder?.content?.['application/json']?.schema);

/** The branches of a union (`anyOf`, `oneOf`), resolved; null when the schema is not one. */
const branchesOf = (doc, schema) => {
  const union = schema.anyOf ?? schema.oneOf;
  return union ? union.map((branch) => resolve(doc, branch)) : null;
};

/**
 * The fields of the old schema the new one no longer has. A new union (`anyOf`, `oneOf`) that
 * holds the old schema as a branch, unchanged or with additions only, keeps its fields: a client
 * that never asks for the other branches gets what it got before (#169's web mode). Any other
 * union is checked against every branch, so a field one branch drops is reported. When the old
 * schema is itself a union, each of its branches must be kept by the new schema in the same way
 * (by some branch, if the new one is a union), so a union already released cannot shrink.
 * An array is followed into its `items` (P-1048, TRX-824), reported as `field[].name`, so a field
 * dropped from a page's rows is a break like one dropped from the page itself. An array whose
 * `items` disappear is reported as `field[]`.
 */
export const removedFields = (oldDoc, oldSchema, newDoc, newSchema, path = '') => {
  const before = flattened(oldDoc, oldSchema);
  const after = flattened(newDoc, newSchema);
  const oldBranches = branchesOf(oldDoc, before);
  if (oldBranches) {
    const each = oldBranches.flatMap((branch) =>
      removedFields(oldDoc, branch, newDoc, after, path),
    );
    return [...new Set(each)];
  }
  const branches = branchesOf(newDoc, after);
  if (branches) {
    const each = branches.map((branch) => removedFields(oldDoc, before, newDoc, branch, path));
    if (each.some((removed) => removed.length === 0)) return [];
    return [...new Set(each.flat())];
  }
  const out = [];
  for (const [name, child] of Object.entries(before.properties ?? {})) {
    const next = after.properties?.[name];
    if (!next) out.push(`${path}${name}`);
    else out.push(...removedFields(oldDoc, child, newDoc, next, `${path}${name}.`));
  }
  if (before.items) {
    const field = path.endsWith('.') ? path.slice(0, -1) : path;
    if (!after.items) out.push(`${field}[]`);
    else out.push(...removedFields(oldDoc, before.items, newDoc, after.items, `${field}[].`));
  }
  return out;
};

/** Every breaking change of one surface's OpenAPI document, `before` to `after`. */
export const contractBreaks = (surface, before, after) => {
  const breaks = [];
  for (const [path, item] of Object.entries(before.paths ?? {})) {
    for (const method of METHODS.filter((m) => item[m])) {
      const label = `${surface}: ${method.toUpperCase()} ${path}`;
      const next = after.paths?.[path]?.[method];
      if (!next) {
        breaks.push(`${label} was removed`);
        continue;
      }
      for (const [status, response] of Object.entries(item[method].responses ?? {})) {
        if (!status.startsWith('2')) continue;
        if (!next.responses?.[status]) {
          breaks.push(`${label}: response ${status} was removed`);
          continue;
        }
        for (const field of removedFields(
          before,
          jsonSchema(before, response),
          after,
          jsonSchema(after, next.responses[status]),
        )) {
          breaks.push(`${label}: response field "${field}" was removed`);
        }
      }
      const oldRequired = new Set(jsonSchema(before, item[method].requestBody).required ?? []);
      for (const field of jsonSchema(after, next.requestBody).required ?? []) {
        if (!oldRequired.has(field))
          breaks.push(`${label}: request field "${field}" is newly required`);
      }
    }
  }
  return breaks;
};

const main = () => {
  const breaks = [];
  for (const surface of ['member', 'public', 'admin']) {
    const before = documentOnBase(runGit, base, surface);
    if (!before) continue;
    const after = readOpenApiDocument(`${root}/${OPENAPI}`, surface);
    if (!after) throw new Error(`No OpenAPI document ${surface} in ${OPENAPI}`);
    breaks.push(...contractBreaks(surface, before, after));
  }
  if (breaks.length > 0) {
    console.error(
      `Breaking API changes against ${base}:\n${breaks.map((b) => `  - ${b}`).join('\n')}\n\n` +
        'Add instead of changing: keep the old field or route working, or version the route.',
    );
    process.exit(1);
  }
  console.log(`contract: no breaking change against ${base}`);
};

if (import.meta.url === new URL(process.argv[1], 'file://').href) main();
