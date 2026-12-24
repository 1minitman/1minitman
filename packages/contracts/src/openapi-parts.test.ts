import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assembleDocument,
  openApiPartOfPath,
  partKey,
  readOpenApiDocument,
  splitDocument,
  SPLIT_DOCUMENTS,
  writeOpenApiDocument,
} from '../scripts/openapi-parts.mjs';

// Large OpenAPI documents are committed as parts, each well under the signed-commit helper's
// ~750 KB per call (MOD-00-REPO-followup-split-admin-contract, P-0573; coordinator, 15 Dec 2026).

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const ok = (schema: object) => ({
  responses: { 200: { content: { 'application/json': { schema } } } },
});

/** Two modules and a root path; schemas owned by one part, shared, nested and unused. */
const sample = () => ({
  openapi: '3.1.0',
  info: { title: 'Sample', version: '0.0.0' },
  components: {
    schemas: {
      Health: { type: 'object' },
      Role: { type: 'object', properties: { scope: ref('Scope') } },
      Scope: { type: 'string' },
      Problem: { type: 'object' },
      Unused: { type: 'string' },
      Hooked: { type: 'object' },
    },
    parameters: {},
  },
  paths: {
    '/admin/v1/roles': { get: ok(ref('Role')), post: ok(ref('Problem')) },
    '/health': { get: ok(ref('Health')) },
    '/admin/v1/saved-views/{id}': { get: ok({ items: [ref('Problem')] }) },
    '/admin/v1/roles/{id}': { get: ok(ref('Role')) },
  },
  webhooks: { hook: { post: ok(ref('Hooked')) } },
});

const PREFIX = '/admin/v1/';
const scratch = mkdtempSync(join(tmpdir(), 'openapi-parts-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('openapi parts', () => {
  test('a path belongs to its first segment after the prefix, or to _root', () => {
    expect(partKey('/admin/v1/saved-views/{id}', PREFIX)).toBe('saved-views');
    expect(partKey('/admin/v1/me', PREFIX)).toBe('me');
    expect(partKey('/health', PREFIX)).toBe('_root');
    expect(() => partKey('/admin/v1/{id}/x', PREFIX)).toThrow('No part name');
    // P-0711: a RECORD_PARTS segment's paths under one record are a part of their own.
    expect(partKey('/admin/v1/members', PREFIX)).toBe('members');
    expect(partKey('/admin/v1/members/search', PREFIX)).toBe('members');
    expect(partKey('/admin/v1/members/sessions/revoke', PREFIX)).toBe('members');
    expect(partKey('/admin/v1/members/{id}', PREFIX)).toBe('members-id');
    expect(partKey('/admin/v1/members/{id}/bans/{rid}/lift', PREFIX)).toBe('members-id');
    expect(partKey('/admin/v1/groups/{id}/members/{userId}/remove', PREFIX)).toBe('groups');
    // P-0854: a SUBSEGMENT_PARTS segment's paths go by their second segment.
    expect(partKey('/admin/v1/cms/faqs/{id}/publish', PREFIX)).toBe('cms-collections');
    expect(partKey('/admin/v1/cms/journal/categories', PREFIX)).toBe('cms-collections');
    expect(partKey('/admin/v1/cms/authors', PREFIX)).toBe('cms-collections');
    // P-0855: stories, careers and investors in a part of their own.
    expect(partKey('/admin/v1/cms/stories/{id}/withdraw', PREFIX)).toBe(
      'cms-stories-careers-investors',
    );
    expect(partKey('/admin/v1/cms/careers', PREFIX)).toBe('cms-stories-careers-investors');
    expect(partKey('/admin/v1/cms/investors/{id}/finance-signoff', PREFIX)).toBe(
      'cms-stories-careers-investors',
    );
    expect(partKey('/admin/v1/cms/pages', PREFIX)).toBe('cms');
    expect(partKey('/admin/v1/cms/pages/{id}', PREFIX)).toBe('cms');
    expect(partKey('/admin/v1/cms', PREFIX)).toBe('cms');
  });

  test('schemas go with the one part that reaches them; the rest stay shared', () => {
    const files = splitDocument(sample(), PREFIX);
    expect([...files.keys()]).toEqual([
      'index.json',
      'document.json',
      'paths-_root.json',
      'paths-roles.json',
      'paths-saved-views.json',
    ]);
    expect(files.get('index.json')).toEqual({
      parts: ['document.json', 'paths-_root.json', 'paths-roles.json', 'paths-saved-views.json'],
    });
    const shared = files.get('document.json') as Record<string, unknown> & {
      components: { schemas: object };
    };
    expect(shared.paths).toBeUndefined();
    expect(Object.keys(shared.components.schemas)).toEqual(['Problem', 'Unused', 'Hooked']);
    expect(files.get('paths-roles.json')).toEqual({
      paths: {
        '/admin/v1/roles': sample().paths['/admin/v1/roles'],
        '/admin/v1/roles/{id}': sample().paths['/admin/v1/roles/{id}'],
      },
      components: {
        schemas: { Role: sample().components.schemas.Role, Scope: { type: 'string' } },
      },
    });
    expect(files.get('paths-saved-views.json')).toEqual({
      paths: { '/admin/v1/saved-views/{id}': sample().paths['/admin/v1/saved-views/{id}'] },
    });
  });

  test('the parts assemble into the document they were split from', () => {
    const files = splitDocument(sample(), PREFIX);
    const read = (file: string) => {
      const content = files.get(file.slice('sample/'.length));
      return file.startsWith('sample/') && content ? JSON.stringify(content) : null;
    };
    expect(assembleDocument(read, 'sample')).toEqual(sample());
    expect(assembleDocument(() => null, 'sample')).toBeNull();
    expect(assembleDocument((file) => (file === 'one.json' ? '{"a":1}' : null), 'one')).toEqual({
      a: 1,
    });
    const { components: _c, ...bare } = sample();
    const bareFiles = splitDocument(bare, PREFIX);
    expect(
      assembleDocument((file) => JSON.stringify(bareFiles.get(file.slice(4))) ?? null, 'bar'),
    ).toEqual(bare);
  });

  test('a missing part or a path or schema in two parts is an error', () => {
    const parts = (files: Record<string, object>) => (file: string) => {
      const content = files[file];
      return content ? JSON.stringify(content) : null;
    };
    const index = {
      'doc/index.json': { parts: ['document.json', 'paths-a.json', 'paths-b.json'] },
    };
    const shared = { 'doc/document.json': { components: { schemas: { S: {} } } } };
    expect(() => assembleDocument(parts({ ...index, ...shared }), 'doc')).toThrow(
      'openapi/doc/paths-a.json is listed in its index but missing',
    );
    const twice = { paths: { '/x': {} } };
    expect(() =>
      assembleDocument(
        parts({ ...index, ...shared, 'doc/paths-a.json': twice, 'doc/paths-b.json': twice }),
        'doc',
      ),
    ).toThrow('/x is in two parts');
    const schema = { components: { schemas: { S: {} } } };
    expect(() =>
      assembleDocument(
        parts({ ...index, ...shared, 'doc/paths-a.json': schema, 'doc/paths-b.json': {} }),
        'doc',
      ),
    ).toThrow('schema S is in two parts');
  });

  test('writing one layout removes the other; both read back whole', () => {
    expect(readOpenApiDocument(scratch, 'sample')).toBeNull();
    const parts = writeOpenApiDocument(scratch, 'sample', sample(), PREFIX);
    expect(parts.map((file) => file.slice(scratch.length + 1))).toEqual([
      'sample/index.json',
      'sample/document.json',
      'sample/paths-_root.json',
      'sample/paths-roles.json',
      'sample/paths-saved-views.json',
    ]);
    expect(readOpenApiDocument(scratch, 'sample')).toEqual(sample());
    expect(openApiPartOfPath(scratch, 'sample')).toEqual(
      new Map([
        ['/health', 'paths-_root'],
        ['/admin/v1/roles', 'paths-roles'],
        ['/admin/v1/roles/{id}', 'paths-roles'],
        ['/admin/v1/saved-views/{id}', 'paths-saved-views'],
      ]),
    );

    expect(writeOpenApiDocument(scratch, 'sample', sample(), null)).toEqual([
      join(scratch, 'sample.json'),
    ]);
    expect(existsSync(join(scratch, 'sample'))).toBe(false);
    expect(openApiPartOfPath(scratch, 'sample')).toBeNull();
    expect(readOpenApiDocument(scratch, 'sample')).toEqual(sample());

    writeOpenApiDocument(scratch, 'sample', sample(), PREFIX);
    expect(existsSync(join(scratch, 'sample.json'))).toBe(false);
  });

  test('the large documents are the split ones, and no committed contract file reaches 500 KB', () => {
    expect([...SPLIT_DOCUMENTS]).toEqual(['admin', 'member']);
    const root = join(import.meta.dir, '..');
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
      );
    const all = [...files(join(root, 'openapi')), ...files(join(root, 'src/generated'))];
    for (const name of SPLIT_DOCUMENTS) {
      expect(existsSync(join(root, 'openapi', name, 'index.json'))).toBe(true);
    }
    expect(all.filter((file) => statSync(file).size >= 500_000)).toEqual([]);
  });
});
