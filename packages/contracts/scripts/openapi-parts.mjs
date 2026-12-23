// Large OpenAPI documents are committed as parts (MOD-00-REPO-followup-split-admin-contract,
// P-0573; coordinator, 15 Dec 2026): a signed commit carries at most ~750 KB per call, so no
// generated file may grow past ~500 KB. A split document lives in `openapi/<name>/`:
//
//   index.json          the part files, in the order they are assembled
//   document.json       everything but the paths, with the schemas two or more parts use
//   paths-<key>.json    the paths whose first segment after the surface prefix is <key>
//                       (`paths-_root.json`: paths outside the prefix; `paths-<key>-id.json`:
//                       a `RECORD_PARTS` segment's paths under one record; a part named in
//                       `SUBSEGMENT_PARTS`: a segment's paths by their second segment), with the
//                       schemas only those paths use
//
// A document that is not split stays `openapi/<name>.json`. Read either layout with
// `readOpenApiDocument` (or `assembleDocument` for another source, such as `git show`): it
// returns the whole document. Written by `pnpm contracts:generate`; never edit the parts by hand.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The documents written as parts. The others stay one file each. */
export const SPLIT_DOCUMENTS = ['admin', 'member'];

const INDEX = 'index.json';
const SHARED = 'document.json';
const ROOT_KEY = '_root';
const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;
const SCHEMA_REF = '#/components/schemas/';

/**
 * First segments whose paths under one record (`<segment>/{…}…`) are a part of their own,
 * `paths-<segment>-id.json`, because the segment's part alone would reach 500 KB
 * (MOD-00-REPO-followup-split-members-contract, P-0711: `/admin/v1/members/{id}…`, Member 360
 * and its actions, apart from the directory's `/admin/v1/members…`).
 */
export const RECORD_PARTS = ['members'];
const PARAMETER = /^\{[^/{}]+\}$/;

/**
 * First segments whose paths go to another part by their second segment, because the segment's
 * part alone would reach 500 KB (MOD-15-API-06a, P-0854: the A29 collections, `cms/faqs`,
 * `cms/press`, `cms/journal` and `cms/authors`, apart from A28's pages, blocks, media and
 * settings in `cms`).
 */
export const SUBSEGMENT_PARTS = {
  cms: {
    faqs: 'cms-collections',
    press: 'cms-collections',
    journal: 'cms-collections',
    authors: 'cms-collections',
    // P-0855: stories, careers and investors, so each part stays under the 500 KB limit.
    stories: 'cms-stories-careers-investors',
    careers: 'cms-stories-careers-investors',
    investors: 'cms-stories-careers-investors',
  },
};

/**
 * The part a path belongs to: its first segment after `prefix` (with `-id` when the segment is
 * in `RECORD_PARTS` and the next one is a path parameter; the part `SUBSEGMENT_PARTS` names for
 * its second segment), or `_root` outside it.
 */
export const partKey = (path, prefix) => {
  if (!path.startsWith(prefix)) return ROOT_KEY;
  const [segment, next] = path.slice(prefix.length).split('/');
  if (!SEGMENT.test(segment)) {
    throw new Error(`No part name for ${path}: first segment "${segment}" is not [a-z0-9-]`);
  }
  const sub = next === undefined ? undefined : SUBSEGMENT_PARTS[segment]?.[next];
  if (sub) return sub;
  return RECORD_PARTS.includes(segment) && next !== undefined && PARAMETER.test(next)
    ? `${segment}-id`
    : segment;
};

/** The schema names `node` references directly (`$ref: '#/components/schemas/<name>'`). */
const schemaRefs = (node, out = new Set()) => {
  if (Array.isArray(node)) {
    for (const item of node) schemaRefs(item, out);
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string' && value.startsWith(SCHEMA_REF)) {
        out.add(value.slice(SCHEMA_REF.length));
      } else {
        schemaRefs(value, out);
      }
    }
  }
  return out;
};

/**
 * The files of a split document, by file name, in write order. A schema goes with the one part
 * whose paths reach it (directly or through other schemas); a schema reached by two or more
 * parts, by anything outside the paths, or by nothing stays in document.json.
 */
export const splitDocument = (doc, prefix) => {
  const { paths = {}, ...rest } = doc;
  const groups = new Map();
  for (const [path, item] of Object.entries(paths)) {
    const key = partKey(path, prefix);
    if (!groups.has(key)) groups.set(key, {});
    groups.get(key)[path] = item;
  }
  const keys = [...groups.keys()].sort();
  const schemas = rest.components?.schemas ?? {};

  const owners = new Map(Object.keys(schemas).map((name) => [name, new Set()]));
  const mark = (roots, owner) => {
    const stack = [...roots];
    const seen = new Set();
    while (stack.length > 0) {
      const name = stack.pop();
      if (seen.has(name) || !owners.has(name)) continue;
      seen.add(name);
      owners.get(name).add(owner);
      stack.push(...schemaRefs(schemas[name]));
    }
  };
  for (const key of keys) mark(schemaRefs(groups.get(key)), key);
  mark(schemaRefs({ ...rest, components: { ...rest.components, schemas: {} } }), SHARED);
  const ownerOf = (name) => {
    const set = owners.get(name);
    return set.size === 1 ? [...set][0] : SHARED;
  };
  const schemasOf = (owner) =>
    Object.fromEntries(Object.entries(schemas).filter(([name]) => ownerOf(name) === owner));

  const files = new Map();
  const partFile = (key) => `paths-${key}.json`;
  files.set(INDEX, { parts: [SHARED, ...keys.map(partFile)] });
  files.set(
    SHARED,
    rest.components?.schemas === undefined
      ? rest
      : { ...rest, components: { ...rest.components, schemas: schemasOf(SHARED) } },
  );
  for (const key of keys) {
    const own = schemasOf(key);
    files.set(partFile(key), {
      paths: groups.get(key),
      ...(Object.keys(own).length > 0 ? { components: { schemas: own } } : {}),
    });
  }
  return files;
};

/**
 * The whole document `name`, read through `read(file)` (a path under `openapi/`; the file's
 * text, or null when it does not exist): the parts in `<name>/index.json` when there is one,
 * otherwise `<name>.json`. Null when neither exists. A part the index lists must exist.
 */
export const assembleDocument = (read, name) => {
  const index = read(`${name}/${INDEX}`);
  if (index === null) {
    const single = read(`${name}.json`);
    return single === null ? null : JSON.parse(single);
  }
  const part = (file) => {
    const text = read(`${name}/${file}`);
    if (text === null)
      throw new Error(`openapi/${name}/${file} is listed in its index but missing`);
    return JSON.parse(text);
  };
  const [shared, ...files] = JSON.parse(index).parts;
  const doc = part(shared);
  const paths = {};
  const schemas = { ...doc.components?.schemas };
  for (const file of files) {
    const { paths: own = {}, components } = part(file);
    for (const [path, item] of Object.entries(own)) {
      if (path in paths) throw new Error(`openapi/${name}: ${path} is in two parts`);
      paths[path] = item;
    }
    for (const [schema, value] of Object.entries(components?.schemas ?? {})) {
      if (schema in schemas) throw new Error(`openapi/${name}: schema ${schema} is in two parts`);
      schemas[schema] = value;
    }
  }
  return doc.components?.schemas === undefined
    ? { ...doc, paths }
    : { ...doc, components: { ...doc.components, schemas }, paths };
};

/** For each path of a split document in `dir`, its part's base name (`paths-<key>`); else null. */
export const openApiPartOfPath = (dir, name) => {
  const indexFile = join(dir, name, INDEX);
  if (!existsSync(indexFile)) return null;
  const partOf = new Map();
  for (const file of JSON.parse(readFileSync(indexFile, 'utf8')).parts.slice(1)) {
    const { paths = {} } = JSON.parse(readFileSync(join(dir, name, file), 'utf8'));
    for (const path of Object.keys(paths)) partOf.set(path, file.slice(0, -'.json'.length));
  }
  return partOf;
};

/** The whole document `name` from the OpenAPI directory `dir`, in either layout; null if absent. */
export const readOpenApiDocument = (dir, name) =>
  assembleDocument((file) => {
    const path = join(dir, file);
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  }, name);

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Writes the document `name` into `dir`: as parts under `<name>/` when `prefix` (the surface's
 * path prefix, ending in `/`) is given, else as `<name>.json`. The other layout's files are
 * removed, so no stale part survives. Returns the files written.
 */
export const writeOpenApiDocument = (dir, name, doc, prefix) => {
  const single = join(dir, `${name}.json`);
  const folder = join(dir, name);
  rmSync(folder, { recursive: true, force: true });
  if (prefix === undefined || prefix === null) {
    writeFileSync(single, json(doc));
    return [single];
  }
  rmSync(single, { force: true });
  mkdirSync(folder, { recursive: true });
  const written = [];
  for (const [file, content] of splitDocument(doc, prefix)) {
    const path = join(folder, file);
    writeFileSync(path, json(content));
    written.push(path);
  }
  return written;
};
