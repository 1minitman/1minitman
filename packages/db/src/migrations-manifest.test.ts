import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LATEST_MIGRATION } from './generated/migrations';
import { migrationNames, renderMigrationsManifest } from './migrations-manifest';

// P-1087 (TRX-863): the committed src/generated/migrations.ts must be what
// `pnpm db:migrations-manifest` writes from the migrations folder, so a new migration fails here
// until the command is run, and the API's readiness never asks for an older name than the code
// ships with. No database.

const GENERATED = new URL('./generated/migrations.ts', import.meta.url);

describe('the migrations manifest', () => {
  test('the committed file equals what the folder renders', () => {
    expect(readFileSync(GENERATED, 'utf8')).toBe(renderMigrationsManifest(migrationNames()));
  });

  test('LATEST_MIGRATION is the last file in the runner order', () => {
    const names = migrationNames();
    expect(names.length).toBeGreaterThan(250);
    expect(LATEST_MIGRATION).toBe(names.at(-1)!);
    expect(names.every((name) => name <= LATEST_MIGRATION)).toBe(true);
  });

  test('the renderer names the newest of the names it is given', () => {
    const text = renderMigrationsManifest(['0001_a.sql', '0002_b.sql']);
    expect(text).toContain("export const LATEST_MIGRATION = '0002_b.sql';");
    expect(text).not.toContain('0001_a.sql');
  });

  test('a folder with no migration, or a name that would break the literal, is refused', () => {
    expect(() => renderMigrationsManifest([])).toThrow('no migration files');
    expect(() => renderMigrationsManifest(["0001_it's.sql"])).toThrow('quote or backslash');
  });
});
