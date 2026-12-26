import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  baseFileReader,
  contractBreaks,
  documentOnBase,
  flattened,
} from '../../../scripts/check-contract-breaking.mjs';

// CI's "No breaking API change" step (scripts/check-contract-breaking.mjs), tested here because
// this workspace has the test runner. Unions (MOD-00-CI-followup-contract-checker-unions, P-0226):
// a union that keeps the old schema as a branch keeps its fields; any other union is checked
// against every branch; a plain removal still fails. allOf (MOD-00-CI-followup-breaking-check-allof,
// P-0411): the branches are read as one object, so a removal hidden in a branch is found and a
// schema that only moved its fields into an allOf (zod's `.extend()`) is not a break.

const tokenPair = {
  type: 'object',
  properties: {
    token_type: { type: 'string' },
    access_token: { type: 'string' },
    refresh_token: { type: 'string' },
  },
  required: ['token_type', 'access_token', 'refresh_token'],
};
const webToken = {
  type: 'object',
  properties: { token_type: { type: 'string' }, access_token: { type: 'string' } },
  required: ['token_type', 'access_token'],
};

/** A member document whose `POST /v1/auth/refresh` answers 200 with `schema`. */
const doc = (schema, schemas = {}) => ({
  paths: {
    '/v1/auth/refresh': {
      post: { responses: { 200: { content: { 'application/json': { schema } } } } },
    },
  },
  components: { schemas },
});
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const before = doc(ref('TokenPair'), { TokenPair: tokenPair });
const breaks = (after) => contractBreaks('member', before, after);
const removed = (...fields) =>
  fields.map((f) => `member: POST /v1/auth/refresh: response field "${f}" was removed`);

test("#169's shape passes: the old schema is a branch of the new union, unchanged", () => {
  const schemas = { TokenPair: tokenPair, WebAccessToken: webToken };
  assert.deepEqual(breaks(doc({ anyOf: [ref('TokenPair'), ref('WebAccessToken')] }, schemas)), []);
  assert.deepEqual(breaks(doc({ oneOf: [ref('WebAccessToken'), ref('TokenPair')] }, schemas)), []);
});

test('a branch that is the old schema with additions only also keeps its fields', () => {
  const grown = {
    ...tokenPair,
    properties: { ...tokenPair.properties, scope: { type: 'string' } },
  };
  assert.deepEqual(breaks(doc({ anyOf: [grown, webToken] })), []);
});

test('a union dropping a field from every branch fails, naming the field once', () => {
  const noRefresh = { anyOf: [webToken, { ...webToken, properties: { ...webToken.properties } }] };
  assert.deepEqual(breaks(doc(noRefresh)), removed('refresh_token'));
});

test('a union with no branch keeping every old field fails on what each branch drops', () => {
  const noAccess = {
    type: 'object',
    properties: { token_type: { type: 'string' }, refresh_token: { type: 'string' } },
  };
  assert.deepEqual(
    breaks(doc({ anyOf: [webToken, noAccess] })),
    removed('refresh_token', 'access_token'),
  );
});

test('a plain field removal still fails', () => {
  assert.deepEqual(breaks(doc(webToken)), removed('refresh_token'));
});

test('a union nested in a field is followed the same way', () => {
  const wrap = (inner) => ({ type: 'object', properties: { tokens: inner } });
  const old = doc(wrap(tokenPair));
  assert.deepEqual(contractBreaks('member', old, doc(wrap({ anyOf: [tokenPair, webToken] }))), []);
  assert.deepEqual(contractBreaks('member', old, doc(wrap({ anyOf: [webToken] }))), [
    'member: POST /v1/auth/refresh: response field "tokens.refresh_token" was removed',
  ]);
});

// P-1048 (TRX-824): arrays are followed into their `items`, so a field dropped from a page's rows
// (P-1042's report list lost `reporter` and `details` unseen) is a break.
const row = {
  type: 'object',
  properties: { id: { type: 'string' }, reporter: { type: 'string' }, details: { type: 'string' } },
};
const page = (items) => ({
  type: 'object',
  properties: { items: { type: 'array', items }, next_cursor: { type: 'string' } },
});

test('a field dropped from the rows of a page fails, named by its path through the array', () => {
  const slim = { type: 'object', properties: { id: { type: 'string' } } };
  assert.deepEqual(
    contractBreaks('member', doc(page(row)), doc(page(slim))),
    removed('items[].reporter', 'items[].details'),
  );
});

test('rows that keep every field, or gain one, pass; through $ref as well', () => {
  const grown = { ...row, properties: { ...row.properties, status: { type: 'string' } } };
  assert.deepEqual(contractBreaks('member', doc(page(row)), doc(page(grown))), []);
  const old = doc(page(ref('Row')), { Row: row });
  assert.deepEqual(contractBreaks('member', old, doc(page(ref('Row2')), { Row2: grown })), []);
  assert.deepEqual(
    contractBreaks(
      'member',
      old,
      doc(page(ref('Row')), { Row: { ...row, properties: { id: row.properties.id } } }),
    ),
    removed('items[].reporter', 'items[].details'),
  );
});

test('an array that loses its items, a top-level array and nested arrays are followed', () => {
  const noItems = {
    type: 'object',
    properties: { items: { type: 'array' }, next_cursor: { type: 'string' } },
  };
  assert.deepEqual(contractBreaks('member', doc(page(row)), doc(noItems)), removed('items[]'));
  const slim = { type: 'object', properties: { id: { type: 'string' } } };
  assert.deepEqual(
    contractBreaks(
      'member',
      doc({ type: 'array', items: row }),
      doc({ type: 'array', items: slim }),
    ),
    removed('[].reporter', '[].details'),
  );
  const nest = (inner) =>
    page({ type: 'object', properties: { tags: { type: 'array', items: inner } } });
  assert.deepEqual(
    contractBreaks('member', doc(nest(row)), doc(nest(slim))),
    removed('items[].tags[].reporter', 'items[].tags[].details'),
  );
});

test('rows that became a union keep their fields when a branch keeps them', () => {
  const slim = { type: 'object', properties: { id: { type: 'string' } } };
  assert.deepEqual(contractBreaks('member', doc(page(row)), doc(page({ anyOf: [row, slim] }))), []);
  assert.deepEqual(
    contractBreaks('member', doc(page(row)), doc(page({ anyOf: [slim] }))),
    removed('items[].reporter', 'items[].details'),
  );
});

test('a released union keeps every branch: adding a branch or nothing passes', () => {
  const released = doc({ anyOf: [tokenPair, webToken] });
  const third = { type: 'object', properties: { status: { type: 'string' } } };
  assert.deepEqual(contractBreaks('member', released, doc({ anyOf: [tokenPair, webToken] })), []);
  assert.deepEqual(
    contractBreaks('member', released, doc({ oneOf: [webToken, third, tokenPair] })),
    [],
  );
});

test("a released union fails when a branch's field is dropped or the union collapses", () => {
  const released = doc({ anyOf: [tokenPair, webToken] });
  const noRefresh = { ...tokenPair, properties: { ...webToken.properties } };
  const noAccess = {
    type: 'object',
    properties: { token_type: { type: 'string' }, refresh_token: { type: 'string' } },
  };
  // No new branch keeps the whole of tokenPair: each reports what it drops.
  assert.deepEqual(
    contractBreaks('member', released, doc({ anyOf: [noAccess, webToken] })),
    removed('access_token', 'refresh_token'),
  );
  assert.deepEqual(
    contractBreaks('member', released, doc({ anyOf: [noRefresh] })),
    removed('refresh_token'),
  );
  // Collapsed to one of its branches: the other branch's fields are gone.
  assert.deepEqual(contractBreaks('member', released, doc(webToken)), removed('refresh_token'));
  assert.deepEqual(
    contractBreaks('member', released, doc({ type: 'object' })),
    removed('token_type', 'access_token', 'refresh_token'),
  );
});

test('removed routes, removed responses and newly required request fields still fail', () => {
  assert.deepEqual(contractBreaks('member', before, { paths: {} }), [
    'member: POST /v1/auth/refresh was removed',
  ]);
  assert.deepEqual(
    contractBreaks('member', before, {
      paths: { '/v1/auth/refresh': { post: { responses: {} } } },
    }),
    ['member: POST /v1/auth/refresh: response 200 was removed'],
  );
  const body = (required) => ({
    paths: {
      '/x': {
        post: {
          requestBody: {
            content: { 'application/json': { schema: { type: 'object', required } } },
          },
          responses: {},
        },
      },
    },
  });
  assert.deepEqual(contractBreaks('member', body(['a']), body(['a', 'b'])), [
    'member: POST /x: request field "b" is newly required',
  ]);
});

const base = {
  type: 'object',
  properties: { token_type: { type: 'string' }, access_token: { type: 'string' } },
  required: ['token_type', 'access_token'],
};
const extended = (extra) => ({ allOf: [ref('Base'), { type: 'object', ...extra }] });

test("#374's shape passes: the same fields moved into an allOf by zod's .extend()", () => {
  const plain = doc(ref('Signed'), {
    Signed: {
      type: 'object',
      properties: { ...base.properties, device: { type: 'string' } },
      required: base.required,
    },
  });
  const after = doc(ref('Signed'), {
    Base: base,
    Signed: extended({ properties: { device: { type: 'string' } } }),
  });
  assert.deepEqual(contractBreaks('member', plain, after), []);
  // And back again: an allOf flattened into a plain object with the same fields.
  assert.deepEqual(contractBreaks('member', after, plain), []);
});

test('a field removed inside an allOf branch fails', () => {
  const old = doc(ref('Signed'), {
    Base: base,
    Signed: extended({ properties: { device: { type: 'string' } } }),
  });
  const shrunk = doc(ref('Signed'), {
    Base: { ...base, properties: { token_type: { type: 'string' } }, required: ['token_type'] },
    Signed: extended({ properties: { device: { type: 'string' } } }),
  });
  assert.deepEqual(contractBreaks('member', old, shrunk), removed('access_token'));
  const noDevice = doc(ref('Signed'), { Base: base, Signed: extended({ properties: {} }) });
  assert.deepEqual(contractBreaks('member', old, noDevice), removed('device'));
});

test('an allOf nested in a field: a field lost from one of its branches is reported by path', () => {
  const withDevice = (deviceProps) =>
    doc(
      {
        type: 'object',
        properties: {
          session: { allOf: [ref('Base'), { type: 'object', properties: deviceProps }] },
        },
      },
      { Base: base },
    );
  const old = withDevice({ device: { type: 'string' } });
  assert.deepEqual(contractBreaks('member', old, withDevice({})), removed('session.device'));
  // The same nested fields written as one plain object are not a break.
  const plain = doc(
    {
      type: 'object',
      properties: {
        session: {
          type: 'object',
          properties: { ...base.properties, device: { type: 'string' } },
        },
      },
    },
    {},
  );
  assert.deepEqual(contractBreaks('member', old, plain), []);
});

test('a field newly required inside an allOf branch of a request body fails', () => {
  const body = (required) => ({
    paths: {
      '/x': {
        post: {
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
                    { type: 'object', properties: { b: { type: 'string' } }, required },
                  ],
                },
              },
            },
          },
          responses: {},
        },
      },
    },
  });
  assert.deepEqual(contractBreaks('member', body([]), body(['b'])), [
    'member: POST /x: request field "b" is newly required',
  ]);
  assert.deepEqual(contractBreaks('member', body(['b']), body(['b'])), []);
});

test('flattened merges nested allOf through $ref, and leaves other schemas as they are', () => {
  const nested = {
    components: {
      schemas: {
        A: { type: 'object', properties: { a: {} }, required: ['a'] },
        B: { allOf: [{ $ref: '#/components/schemas/A' }, { properties: { b: {} } }] },
      },
    },
  };
  const merged = flattened(nested, {
    allOf: [{ $ref: '#/components/schemas/B' }, { required: ['b'] }],
  });
  assert.deepEqual(Object.keys(merged.properties).sort(), ['a', 'b']);
  assert.deepEqual(merged.required.sort(), ['a', 'b']);
  assert.equal(merged.type, 'object');
  assert.deepEqual(flattened(nested, { type: 'string' }), { type: 'string' });
});

// Reading the base fails closed (P-0573): only a path git does not list on the base means "no
// document"; any other failure stops the check instead of skipping the surface.

/** A fake `git` over a map of files on one ref; `fail` makes `git show` of that path throw. */
const fakeGit = (files, fail) => (args) => {
  const [cmd] = args;
  if (cmd === 'ls-tree') {
    const path = args.at(-1);
    return path in files ? `${path}\n` : '';
  }
  if (cmd === 'show') {
    const path = args[1].slice(args[1].indexOf(':') + 1);
    if (path === fail) throw Object.assign(new Error('spawnSync git ENOBUFS'), { code: 'ENOBUFS' });
    return files[path];
  }
  throw new Error(`unexpected git ${cmd}`);
};
const O = 'packages/contracts/openapi';
const partsDoc = {
  [`${O}/admin/index.json`]: JSON.stringify({ parts: ['document.json', 'paths-a.json'] }),
  [`${O}/admin/document.json`]: JSON.stringify({ openapi: '3.1.0', components: { schemas: {} } }),
  [`${O}/admin/paths-a.json`]: JSON.stringify({ paths: { '/admin/v1/a': { get: {} } } }),
};

test('a base without the document reads as no document', () => {
  assert.equal(documentOnBase(fakeGit({}), 'base', 'admin'), null);
  assert.equal(baseFileReader(fakeGit({}), 'base')('admin.json'), null);
});

test('a base with the parts is assembled whole', () => {
  const docOnBase = documentOnBase(fakeGit(partsDoc), 'base', 'admin');
  assert.deepEqual(Object.keys(docOnBase.paths), ['/admin/v1/a']);
});

test('a read error on the base fails the check instead of skipping the surface', () => {
  assert.throws(
    () => documentOnBase(fakeGit(partsDoc, `${O}/admin/paths-a.json`), 'base', 'admin'),
    /ENOBUFS/,
  );
  const single = { [`${O}/admin.json`]: '{}' };
  assert.throws(
    () => documentOnBase(fakeGit(single, `${O}/admin.json`), 'base', 'admin'),
    /ENOBUFS/,
  );
});

test('a bad base ref fails the check', () => {
  const git = () => {
    throw new Error("fatal: Not a valid object name 'nope'");
  };
  assert.throws(() => documentOnBase(git, 'nope', 'admin'), /Not a valid object name/);
});

test('a base whose index lists a missing part fails the check', () => {
  const missing = { ...partsDoc };
  delete missing[`${O}/admin/paths-a.json`];
  assert.throws(
    () => documentOnBase(fakeGit(missing), 'base', 'admin'),
    /listed in its index but missing/,
  );
});
