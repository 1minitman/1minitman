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
 * The most keys one publish may drop without the explicit `allow_mass_drop` (P-1095, TRX-869): a
 * mass delete of rows by mistake must not silently empty a catalogue.
 */
export const MAX_DROPPED_KEYS = 50;

/**
 * The next catalogue: the previous one, plus every `published` row it lacks (rows that arrived
 * by migration or import, never through review), with every `reviewed` row applied over it.
 * A `published` row it already has keeps the snapshot's text: once a published row is edited
 * the row holds the draft, and the live text is the snapshot's until a review (TRX-082).
 * A previous key with no `i18n_strings` row left in the locale (`existingKeys`, any status) is
 * dropped: the key was retired by a migration (P-1095, TRX-869). A key edited back to draft
 * still has its row, so it keeps the snapshot's text.
 * `changed` counts the keys whose text is new, different or dropped; `dropped` names the last.
 */
export const nextCatalogue = (
  previous: Strings,
  rows: readonly CatalogueRow[],
  existingKeys: ReadonlySet<string>,
): { strings: Strings; changed: number; dropped: string[] } => {
  const dropped = Object.keys(previous)
    .filter((key) => !existingKeys.has(key))
    .sort();
  const next: Strings = { ...previous };
  for (const key of dropped) delete next[key];
  for (const row of rows) {
    if (
      row.status === 'reviewed' ||
      (row.status === 'published' && !Object.hasOwn(next, row.key))
    ) {
      next[row.key] = row.value;
    }
  }
  let changed = dropped.length;
  for (const [key, value] of Object.entries(next)) if (previous[key] !== value) changed += 1;
  return { strings: sortedStrings(next), changed, dropped };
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
