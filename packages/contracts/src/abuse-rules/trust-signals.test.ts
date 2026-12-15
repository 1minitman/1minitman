import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { readOpenApiDocument } from '../../scripts/openapi-parts.mjs';

// MOD-09 rule 33 (P-0482, TRX-275): trust signals are never shown to members. No property, path or
// parameter of the member or public OpenAPI documents names a trust value or the score's weights.
// Prose may say "trusted device"; only names count. The database side (the member API login cannot
// read `trust_signals`) is proven in packages/db change-set-0098.test.ts.

const FORBIDDEN = /trust|signal_?weight/i;

/** Every property and parameter name in a document, as `where: name`. */
const namesIn = (node: unknown, at: string, out: string[] = []): string[] => {
  if (Array.isArray(node)) {
    node.forEach((item, i) => namesIn(item, `${at}[${i}]`, out));
    return out;
  }
  if (typeof node !== 'object' || node === null) return out;
  const record = node as Record<string, unknown>;
  if (record.properties && typeof record.properties === 'object') {
    for (const name of Object.keys(record.properties)) out.push(`${at}.properties: ${name}`);
  }
  if (typeof record.name === 'string' && typeof record.in === 'string') {
    out.push(`${at}.parameter: ${record.name}`);
  }
  for (const [key, value] of Object.entries(record)) namesIn(value, `${at}.${key}`, out);
  return out;
};

/**
 * Paths, properties and parameters of an OpenAPI document that name a trust value. The document
 * is read whole, also when it is committed as parts (openapi-parts.mjs, P-0573).
 */
const trustNamesIn = (name: string): string[] => {
  const document = readOpenApiDocument(join(import.meta.dir, '../../openapi'), name) as {
    paths?: Record<string, unknown>;
  } | null;
  if (!document) throw new Error(`No OpenAPI document ${name}`);
  const paths = Object.keys(document.paths ?? {});
  expect(paths.length).toBeGreaterThan(0);
  const named = namesIn(document, name).filter((entry) => FORBIDDEN.test(entry.split(': ')[1]!));
  return [...paths.filter((path) => FORBIDDEN.test(path)), ...named];
};

describe('MOD-09 rule 33: trust signals are never shown to members', () => {
  test('rule 33: the member API document names no trust value', () => {
    expect(trustNamesIn('member')).toEqual([]);
  });

  test('rule 33: the public API document names no trust value', () => {
    expect(trustNamesIn('public')).toEqual([]);
  });

  test('rule 33: the name check finds a trust property where one is', () => {
    const names = namesIn(
      { components: { schemas: { Me: { properties: { trust_score: {}, nickname: {} } } } } },
      'x',
    );
    expect(names.filter((entry) => FORBIDDEN.test(entry.split(': ')[1]!))).toEqual([
      'x.components.schemas.Me.properties: trust_score',
    ]);
  });
});
