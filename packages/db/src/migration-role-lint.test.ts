import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { executableText, roleFindings } from './migration-role-lint';

// The migration role lint (P-0639, TRX-423; coordinator, 16 Dec 2026). CI migrates before it
// creates the app roles, so a migration statement naming one fails there (#550, #498). Every
// migration is read; an app role named in a statement that runs at migrate time fails the test with
// its file and line, unless the statement sits in a DO block that consults `pg_roles` first.

const DIR = join(import.meta.dir, '..', 'migrations');

/**
 * Migrations already applied that would fail: none today (the merged ones guard their grants, as
 * 0042 and 0095 do). Shrink-only: an entry here must still offend, and nothing may be added; a new
 * migration fixes its statement instead.
 * Each reason reads "applied; guarded by order on live DBs".
 */
const BASELINE: Readonly<Record<string, string>> = {};

describe('the scanner', () => {
  test('a statement naming an app role is found, with its line', () => {
    expect(roleFindings('SELECT 1;\nGRANT SELECT ON t TO app_api;\n')).toEqual([
      { line: 2, role: 'app_api' },
    ]);
    expect(
      roleFindings('CREATE POLICY p ON t FOR SELECT\n  TO app_admin_api, app_worker USING (true);'),
    ).toEqual([
      { line: 2, role: 'app_admin_api' },
      { line: 2, role: 'app_worker' },
    ]);
    expect(
      roleFindings('ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO app_readonly;'),
    ).toEqual([{ line: 1, role: 'app_readonly' }]);
  });

  test('comments and string literals are not statements', () => {
    expect(roleFindings("COMMENT ON TABLE t IS 'read by app_admin_api only';")).toEqual([]);
    expect(roleFindings("COMMENT ON TABLE t IS 'it''s app_api''s';")).toEqual([]);
    expect(roleFindings('-- GRANT SELECT ON t TO app_api;\nSELECT 1;')).toEqual([]);
    expect(roleFindings('/* GRANT\n SELECT ON t TO app_worker; */ SELECT 1;')).toEqual([]);
  });

  test('a function body runs when called, never at migrate time', () => {
    expect(
      roleFindings(
        "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$\nBEGIN PERFORM pg_has_role('app_api', 'MEMBER'); EXECUTE 'SET ROLE app_api'; END $$;",
      ),
    ).toEqual([]);
    expect(
      roleFindings(
        'CREATE FUNCTION g() RETURNS text LANGUAGE sql AS $body$ SELECT app_api $body$;',
      ),
    ).toEqual([]);
  });

  test('a DO block that consults pg_roles is guarded; one that does not is not', () => {
    const guarded = `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    GRANT SELECT ON t TO app_api;
  END IF;
END $$;`;
    expect(roleFindings(guarded)).toEqual([]);
    const bare = `SELECT 1;
DO $$
BEGIN
  -- app_worker in a comment is fine
  GRANT SELECT ON t TO app_queue;
END $$;`;
    expect(roleFindings(bare)).toEqual([{ line: 5, role: 'app_queue' }]);
  });

  // The review of 81328472 (reviewer-agent): four ways a statement slipped through.
  test('DO LANGUAGE plpgsql $$ … $$ is a DO block, not a function body', () => {
    expect(
      roleFindings('DO LANGUAGE plpgsql $$\nBEGIN\n  GRANT SELECT ON t TO app_api;\nEND $$;'),
    ).toEqual([{ line: 3, role: 'app_api' }]);
  });

  test('pg_roles only in a comment or a string inside the DO is no guard', () => {
    const commented = `DO $$
BEGIN
  -- would check pg_roles here
  GRANT SELECT ON t TO app_worker;
END $$;`;
    expect(roleFindings(commented)).toEqual([{ line: 4, role: 'app_worker' }]);
    const quoted = "DO $$ BEGIN RAISE NOTICE 'pg_roles'; GRANT SELECT ON t TO app_backup; END $$;";
    expect(roleFindings(quoted)).toEqual([{ line: 1, role: 'app_backup' }]);
  });

  test('an app role in upper or mixed case is still a role', () => {
    expect(roleFindings('GRANT SELECT ON t TO APP_API;\nGRANT SELECT ON t TO App_Worker;')).toEqual(
      [
        { line: 1, role: 'app_api' },
        { line: 2, role: 'app_worker' },
      ],
    );
  });

  test("an E'…' string ends at its own quote, not at a backslash-escaped one", () => {
    expect(roleFindings("SELECT E'it\\'s app_api'; GRANT SELECT ON t TO app_queue;")).toEqual([
      { line: 1, role: 'app_queue' },
    ]);
    // A plain string keeps backslashes literal: 'a\' ends after the backslash.
    expect(roleFindings("SELECT 'a\\'; GRANT SELECT ON t TO app_readonly;")).toEqual([
      { line: 1, role: 'app_readonly' },
    ]);
  });

  // Not caught, by design (a note of the review): a grant after the guarded IF in the same DO block
  // counts as guarded. The block consults pg_roles, which is the form the migrations use.

  test('a role name inside a longer word is not a role', () => {
    expect(roleFindings('CREATE TABLE app_api_tokens (id int);')).toEqual([]);
  });

  test('blanking keeps every line where it was', () => {
    const sql = "SELECT 'a\nb'; -- c\n/* d\ne */ SELECT 1;";
    expect(executableText(sql).split('\n')).toHaveLength(sql.split('\n').length);
    expect(executableText(sql)).toHaveLength(sql.length);
  });
});

describe('every migration', () => {
  const files = readdirSync(DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  const offending = Object.fromEntries(
    files
      .map((name) => [name, roleFindings(readFileSync(join(DIR, name), 'utf8'))] as const)
      .filter(([, found]) => found.length > 0)
      .map(([name, found]) => [name, found.map((f) => `line ${f.line}: ${f.role}`)]),
  );

  test('the migrations are read (the folder is where it should be)', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  test('no migration names an app role outside a pg_roles-guarded DO block (roles.sql grants them)', () => {
    const fresh = Object.fromEntries(
      Object.entries(offending).filter(([name]) => !(name in BASELINE)),
    );
    expect(fresh).toEqual({});
  });

  test('the baseline only shrinks: every entry still offends', () => {
    expect(Object.keys(BASELINE).filter((name) => !(name in offending))).toEqual([]);
    for (const reason of Object.values(BASELINE)) {
      expect(reason).toBe('applied; guarded by order on live DBs');
    }
  });
});
