import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { readOpenApiDocument } from '../../scripts/openapi-parts.mjs';

// MOD-09 rule 33 (P-0482, TRX-275): trust signals are never shown to members. No property, path or
// parameter of the member or public OpenAPI documents names a trust value or the score's weights.
// Prose may say "trusted device"; only names count. The database side (the member API login cannot
// read `trust_signals`) is proven in packages/db change-set-0098.test.ts.

const FORBIDDEN = /trust|signal_?weight/i;

/**
 * Rule-33 test exception (api-coordinator, 16 Dec 2026): names the matcher catches that are not a
 * trust value. Whole entries, compared exactly, never patterns; each must still exist in the
 * document it names, so a stale entry fails.
 */
const ALLOWED: Readonly<Record<string, string>> = {
  // MOD-13 rule 13 trusted contacts, not a trust signal (P-0548)
  '/v1/me/trusted-contacts': 'member',
  // MOD-13 rule 13 trusted contacts, not a trust signal (P-0548)
  '/v1/me/trusted-contacts/{id}': 'member',
  // MOD-13 rule 13 trusted contacts, not a trust signal (P-0548)
  'member.components.schemas.Meetup.properties: share_with_trusted': 'member',
  // MOD-13 rule 13 trusted contacts, not a trust signal (P-0548)
  'member.components.schemas.CreateMeetupRequest.properties: share_with_trusted': 'member',
};

/** The caught entries, less the exact exceptions. */
const caught = (entries: readonly string[], nameOf: (entry: string) => string): string[] =>
  entries.filter((entry) => FORBIDDEN.test(nameOf(entry)) && !(entry in ALLOWED));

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
const entriesOf = (name: string): { paths: string[]; named: string[] } => {
  const document = readOpenApiDocument(join(import.meta.dir, '../../openapi'), name) as {
    paths?: Record<string, unknown>;
  } | null;
  if (!document) throw new Error(`No OpenAPI document ${name}`);
  const paths = Object.keys(document.paths ?? {});
  expect(paths.length).toBeGreaterThan(0);
  return { paths, named: namesIn(document, name) };
};

const trustNamesIn = (name: string): string[] => {
  const { paths, named } = entriesOf(name);
  return [...caught(paths, (path) => path), ...caught(named, (entry) => entry.split(': ')[1]!)];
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

  test('rule 33: the exceptions are exact; a near name is still caught', () => {
    const names = namesIn(
      {
        components: {
          schemas: {
            Meetup: {
              properties: {
                share_with_trusted: {},
                trust_level: {},
                trusted_score: {},
                trust_signals: {},
              },
            },
          },
        },
      },
      'member',
    );
    expect(caught(names, (entry) => entry.split(': ')[1]!)).toEqual([
      'member.components.schemas.Meetup.properties: trust_level',
      'member.components.schemas.Meetup.properties: trusted_score',
      'member.components.schemas.Meetup.properties: trust_signals',
    ]);
    // A path that only starts like an exception is caught.
    expect(
      caught(['/v1/me/trusted-contacts/{id}/score', '/v1/me/trusted-contacts'], (p) => p),
    ).toEqual(['/v1/me/trusted-contacts/{id}/score']);
  });

  test('rule 33: every exception still names something in its document (no stale entry)', () => {
    const missing = Object.entries(ALLOWED)
      .filter(([entry, document]) => {
        const { paths, named } = entriesOf(document);
        return !paths.includes(entry) && !named.includes(entry);
      })
      .map(([entry]) => entry);
    expect(missing).toEqual([]);
  });
});
