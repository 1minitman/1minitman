import { describe, expect, test } from 'bun:test';
import { createTranslations, type TranslationsRepository } from './application/translations';
import { serializeCatalogue, sha256Hex, snapshotKey } from './domain/catalogue';
import { createMemorySnapshotStore } from './infrastructure/snapshot-store';

// P-1273 (TRX-1047): `pending` is the count `publish` itself would change, per locale, so the
// console's Publish shows exactly when a publish would not be refused as `nothing_to_publish`.

type Row = { key: string; value: string; status: 'reviewed' | 'published' | 'draft' | 'machine' };

/** A repository with only what `pending` reads: per locale, its newest publish and rows. */
const repositoryWith = (
  locales: Partial<
    Record<
      'en' | 'pcm' | 'fr',
      { previous?: { version: number; strings: Record<string, string> }; rows: Row[] }
    >
  >,
  snapshots: ReturnType<typeof createMemorySnapshotStore>,
) =>
  ({
    publishInputs: async (locale: 'en' | 'pcm' | 'fr') => {
      const state = locales[locale] ?? { rows: [] };
      let previous = null;
      if (state.previous) {
        const body = serializeCatalogue(locale, state.previous.version, state.previous.strings);
        const sha256 = sha256Hex(body);
        const storageKey = snapshotKey(locale, state.previous.version, sha256);
        await snapshots.put(storageKey, body);
        previous = { version: state.previous.version, storageKey, sha256 };
      }
      return {
        previous,
        rows: state.rows
          .filter((row) => row.status === 'reviewed' || row.status === 'published')
          .map((row) => ({ ...row, status: row.status as 'reviewed' | 'published' })),
        existingKeys: new Set(state.rows.map((row) => row.key)),
      };
    },
  }) as unknown as TranslationsRepository;

describe('pending (P-1273)', () => {
  test('a fresh import, no snapshot yet: every published row counts; drafts do not', async () => {
    const snapshots = createMemorySnapshotStore();
    const service = createTranslations({
      repository: repositoryWith(
        {
          en: {
            rows: [
              { key: 'a', value: 'A', status: 'published' },
              { key: 'b', value: 'B', status: 'published' },
            ],
          },
          pcm: { rows: [{ key: 'a', value: 'A', status: 'draft' }] },
        },
        snapshots,
      ),
      snapshots,
    });
    expect(await service.pending()).toEqual({ en: 2, pcm: 0, fr: 0 });
  });

  test('a snapshot that holds everything: 0; a mixed state counts each change', async () => {
    const snapshots = createMemorySnapshotStore();
    const service = createTranslations({
      repository: repositoryWith(
        {
          en: {
            previous: { version: 3, strings: { a: 'A', b: 'B' } },
            rows: [
              { key: 'a', value: 'A', status: 'published' },
              { key: 'b', value: 'B', status: 'published' },
            ],
          },
          fr: {
            // b changed and reviewed, c imported, d retired (no row left), e still a draft.
            previous: { version: 1, strings: { a: 'A', b: 'B', d: 'D' } },
            rows: [
              { key: 'a', value: 'A', status: 'published' },
              { key: 'b', value: 'B2', status: 'reviewed' },
              { key: 'c', value: 'C', status: 'published' },
              { key: 'e', value: 'E', status: 'draft' },
            ],
          },
        },
        snapshots,
      ),
      snapshots,
    });
    expect(await service.pending()).toEqual({ en: 0, pcm: 0, fr: 3 });
  });

  test('a live snapshot that cannot be read: null for that locale, the others still counted', async () => {
    const snapshots = createMemorySnapshotStore();
    const service = createTranslations({
      repository: repositoryWith(
        {
          en: { rows: [{ key: 'a', value: 'A', status: 'published' }] },
          fr: { previous: { version: 2, strings: { a: 'A' } }, rows: [] },
        },
        snapshots,
      ),
      snapshots: { ...snapshots, get: () => Promise.resolve(null) },
    });
    expect(await service.pending()).toEqual({ en: 1, pcm: 0, fr: null });
  });
});
