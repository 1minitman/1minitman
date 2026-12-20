import { describe, expect, test } from 'bun:test';
import * as adminInvite from './dev-admin-invite';
import {
  appEnvRefusal,
  isExampleTestAddress,
  isTestAddress,
  nonLocalDatabase,
  reportedEnvRefusal,
} from './local-only';

// The guards moved here from dev-admin-invite (P-0667). dev-admin-invite's own tests run
// unchanged; these pin that it still uses these very functions and prints the same words.

describe('local-only guards (P-0667)', () => {
  test('dev-admin-invite still exports the same guards', () => {
    expect(adminInvite.isTestAddress).toBe(isTestAddress);
    expect(adminInvite.nonLocalDatabase).toBe(nonLocalDatabase);
    expect(adminInvite.reportedEnvRefusal).toBe(reportedEnvRefusal);
  });

  test("dev-admin-invite's messages are word for word what it printed before the move", () => {
    expect(nonLocalDatabase('postgres://u:p@db.example.com:5432/db')).toBe(
      'ADMIN_DATABASE_URL points at db.example.com; only localhost or 127.0.0.1',
    );
    expect(reportedEnvRefusal('staging')).toBe(
      'refused: the database reports app_env() = staging; only development or local',
    );
    expect(reportedEnvRefusal('')).toBe(
      'refused: the database reports app_env() = nothing; only development or local',
    );
    expect(appEnvRefusal('production')).toBe(
      'refused: APP_ENV is production; this tool runs only with APP_ENV=local',
    );
    expect(appEnvRefusal(undefined)).toBe(
      'refused: APP_ENV is unset; this tool runs only with APP_ENV=local',
    );
    expect(appEnvRefusal(' local ')).toBeNull();
  });

  test('a database URL names this machine only as localhost or 127.0.0.1', () => {
    expect(nonLocalDatabase('postgres://u:p@localhost:5432/db', 'DATABASE_URL')).toBeNull();
    expect(nonLocalDatabase('postgres://u:p@127.0.0.1:5432/db', 'DATABASE_URL')).toBeNull();
    for (const host of ['10.0.0.5', 'db.internal', 'localhost.evil.io', '[::1]'])
      expect(nonLocalDatabase(`postgres://u:p@${host}:5432/db`, 'DATABASE_URL')).toStartWith(
        'DATABASE_URL points at',
      );
  });

  test('a seeded member is under @example.test and nothing else', () => {
    for (const ok of ['dev.member@example.test', 'A@EXAMPLE.TEST'])
      expect(isExampleTestAddress(ok)).toBe(true);
    for (const no of [
      'dev@console.test',
      'a@example.com',
      'a@sub.example.test',
      'a@example.test.evil.io',
      'someone@gmail.com',
      'example.test',
      '',
    ])
      expect(isExampleTestAddress(no)).toBe(false);
  });
});
