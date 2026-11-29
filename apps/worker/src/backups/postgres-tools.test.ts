import { afterAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import {
  assertSameMajor,
  childEnv,
  connectionEnv,
  PostgresToolError,
  serverMajor,
  toolMajor,
} from './postgres-tools';
import { fakePgDump, versionOnlyDatabase } from './test-support';

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

describe('connectionEnv', () => {
  test('maps a URL to libpq variables, decoding user, password and database', () => {
    expect(
      connectionEnv(
        'postgres://dump%40er:p%40ss%2Fw@db.example.invalid:6543/mini%2Dtman?sslmode=require&channel_binding=require',
      ),
    ).toEqual({
      PGHOST: 'db.example.invalid',
      PGPORT: '6543',
      PGUSER: 'dump@er',
      PGPASSWORD: 'p@ss/w',
      PGDATABASE: 'mini-tman',
      PGSSLMODE: 'require',
      PGCHANNELBINDING: 'require',
    });
    expect(connectionEnv('postgresql://u@h/d')).toEqual({
      PGHOST: 'h',
      PGPORT: '5432',
      PGUSER: 'u',
      PGDATABASE: 'd',
    });
  });

  test('refuses bad URLs without quoting them', () => {
    const secret = 'pw-not-to-leak';
    for (const url of [
      `not a url ${secret}`,
      `mysql://u:${secret}@h/d`,
      `postgres://u:${secret}@h/`,
      `postgres://u:${secret}@h/d?sslpassword=${secret}`,
    ]) {
      const error = (() => {
        try {
          connectionEnv(url);
        } catch (caught) {
          return caught as Error;
        }
      })();
      expect(error).toBeInstanceOf(PostgresToolError);
      expect(error?.message).not.toContain(secret);
    }
  });

  test("the child's environment is the connection and PATH, nothing else of the worker's", () => {
    const env = childEnv({ PGHOST: 'h' });
    expect(Object.keys(env).sort()).toEqual(['PATH', 'PGHOST']);
  });
});

describe('client and server versions', () => {
  test('reads the major version of a client program', async () => {
    const fake = await fakePgDump({ major: 15 });
    dirs.push(fake.dir);
    expect(await toolMajor(fake.path, childEnv({}))).toBe(15);
  });

  test('a missing program fails with a clear error', async () => {
    const error = await toolMajor('/nonexistent/pg_dump', childEnv({})).then(
      () => new Error('expected a refusal'),
      (caught: unknown) => caught as Error,
    );
    expect(error).toBeInstanceOf(PostgresToolError);
    expect(error.message).toContain('was not found');
    expect(error.message).toContain('postgresql-client');
  });

  test('a different major version is refused, the same one passes', async () => {
    expect(await serverMajor(versionOnlyDatabase(16))).toBe(16);
    expect(() => assertSameMajor('pg_dump', 15, 16)).toThrow(
      'pg_dump is PostgreSQL 15 but the server is 16',
    );
    expect(() => assertSameMajor('pg_dump', 17, 16)).toThrow(PostgresToolError);
    expect(() => assertSameMajor('pg_dump', 16, 16)).not.toThrow();
  });
});
