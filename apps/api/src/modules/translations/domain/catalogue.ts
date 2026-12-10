import { createHash } from 'node:crypto';

// A locale's published catalogue (TRX-082, TRX-129): one snapshot file per publish. The file is
// the exact body `GET /v1/i18n/{locale}` serves, so its SHA-256 is checked once on read and the
// bytes are sent as they are.

export type Strings = Record<string, string>;

export interface CatalogueRow {
  key: string;
  value: string;
  status: 'draft' | 'machine' | 'reviewed' | 'published';
}

/**
 * The next catalogue: the previous one, plus every `published` row it lacks (rows that arrived
 * by migration or import, never through review), with every `reviewed` row applied over it.
 * A `published` row it already has keeps the snapshot's text: once a published row is edited
 * the row holds the draft, and the live text is the snapshot's until a review (TRX-082).
 * `changed` counts the keys whose text is new or different.
 */
export const nextCatalogue = (
  previous: Strings,
  rows: readonly CatalogueRow[],
): { strings: Strings; changed: number } => {
  const next: Strings = { ...previous };
  for (const row of rows) {
    if (
      row.status === 'reviewed' ||
      (row.status === 'published' && !Object.hasOwn(next, row.key))
    ) {
      next[row.key] = row.value;
    }
  }
  let changed = 0;
  for (const [key, value] of Object.entries(next)) if (previous[key] !== value) changed += 1;
  return { strings: sortedStrings(next), changed };
};

/** Keys in code-unit order, so the same strings always give the same bytes and hash. */
export const sortedStrings = (strings: Strings): Strings => {
  const sorted: Strings = {};
  for (const key of Object.keys(strings).sort()) sorted[key] = strings[key] as string;
  return sorted;
};

/** The snapshot file: `{locale, version, strings}` as compact JSON with sorted keys. */
export const serializeCatalogue = (locale: string, version: number, strings: Strings): string =>
  JSON.stringify({ locale, version, strings: sortedStrings(strings) });

export const sha256Hex = (body: string): string =>
  createHash('sha256').update(body, 'utf8').digest('hex');

/** The object key of a snapshot: one file per version, named by its hash, never overwritten. */
export const snapshotKey = (locale: string, version: number, sha256: string): string =>
  `i18n/${locale}/v${version}-${sha256.slice(0, 16)}.json`;

/** The strong entity tag of a version; two versions never share one. */
export const catalogueETag = (locale: string, version: number, sha256: string): string =>
  `"${locale}-${version}-${sha256.slice(0, 16)}"`;

/** RFC 9110 §13.1.2: `*`, or any listed tag, weak or strong, equal to ours. */
export const matchesIfNoneMatch = (header: string | undefined, etag: string): boolean => {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''))
    .includes(etag);
};
