import { afterAll, describe, expect, test } from 'bun:test';
import { createDatabase } from '@1minitman/db';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AdminCheckInput } from '../../platform/auth/admin';
import { buildOpenApiDocument } from '../../app';
import { documentedAdminPermission, REASON_EXEMPT_ROUTES } from '../../platform/auth/reason-exempt';
import { testAppDeps } from '../../platform/observability/test-support';
import { createPipelinePorts } from './infrastructure/pipeline-ports';

// P-1042 (TRX-818; survey P-1040, coordinator ruling 11): the admin guard asks every write of a
// `requires_reason` permission for a non-empty body `reason`, except the routes on
// REASON_EXEMPT_ROUTES. This proves the check itself, and keeps the exemption list exact against
// the admin OpenAPI document and the seeded flags: a new flagged write without a `reason` fails here
// until it takes one or is listed with why.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ready = Boolean(adminUrl);
const database = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 1 })
  : null;
afterAll(() => database?.close());

type Schema = {
  $ref?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  allOf?: Schema[];
  anyOf?: Schema[];
  oneOf?: Schema[];
};
// Building the admin document registers every admin route, which notes each one's permission.
const built = buildOpenApiDocument(testAppDeps(), 'admin');
const OPENAPI = join(import.meta.dir, '../../../../../packages/contracts/openapi/admin');
const docs = readdirSync(OPENAPI)
  .filter((file) => file.endsWith('.json'))
  .map((file) => JSON.parse(readFileSync(join(OPENAPI, file), 'utf8')) as Record<string, unknown>);
const schemas: Record<string, Schema> = Object.assign(
  {},
  ...docs.map((doc) => (doc.components as { schemas?: object } | undefined)?.schemas ?? {}),
);
const resolve = (schema: Schema | undefined): Schema => {
  let at = schema ?? {};
  for (let hops = 0; at.$ref && hops < 10; hops += 1) at = schemas[at.$ref.split('/').pop()!] ?? {};
  return at;
};
/** The body requires `reason`: on itself, in one part of an allOf, or in every variant of a union. */
const takesReason = (schema: Schema | undefined, depth = 0): boolean => {
  const at = resolve(schema);
  if (at.properties && 'reason' in at.properties && (at.required ?? []).includes('reason'))
    return true;
  if (depth >= 5) return false;
  if ((at.allOf ?? []).some((part) => takesReason(part, depth + 1))) return true;
  const union = at.anyOf ?? at.oneOf;
  return union !== undefined && union.length > 0 && union.every((v) => takesReason(v, depth + 1));
};
const WRITES = ['post', 'put', 'patch', 'delete'];

/** Every admin write operation: `METHOD path`, its permission, whether its body takes `reason`. */
const writes = docs.flatMap((doc) =>
  Object.entries(
    (doc.paths ?? {}) as Record<string, Record<string, Record<string, unknown>>>,
  ).flatMap(([path, operations]) =>
    Object.entries(operations)
      .filter(
        ([method, op]) => WRITES.includes(method) && typeof op['x-admin-permission'] === 'string',
      )
      .map(([method, op]) => {
        const body = (
          op.requestBody as { content?: Record<string, { schema?: Schema }> } | undefined
        )?.content?.['application/json']?.schema;
        return {
          route: `${method.toUpperCase()} ${path}`,
          permission: op['x-admin-permission'] as string,
          reason: takesReason(body),
        };
      }),
  ),
);

const input = (
  permission: string,
  method: string,
  route: string,
  body: unknown,
): AdminCheckInput => ({
  principal: { adminId: '00000000-0000-4000-8000-000000000001', sessionId: 's' } as never,
  permission,
  scoped: false,
  request: {
    method,
    path: route.split(' ')[1]!,
    headers: new Headers(),
    ip: '192.0.2.1',
    route,
    readJson: () => Promise.resolve(body),
  },
});

describe.skipIf(!ready)('the requires_reason guard check (P-1042)', () => {
  test('the exemption list is exactly the flagged writes that do not require a reason (positive control: the rest do)', async () => {
    const flagged = new Set(
      (
        await database!.sql<{ key: string }[]>`
          SELECT key FROM admin_permissions WHERE requires_reason`
      ).map((row) => row.key),
    );
    const flaggedWrites = writes.filter((write) => flagged.has(write.permission));
    // Positive control: the scan reads the document and the flags (hundreds of flagged writes).
    expect(flaggedWrites.filter((write) => write.reason).length).toBeGreaterThan(250);
    const without = flaggedWrites.filter((write) => !write.reason).map((write) => write.route);
    expect(without.sort()).toEqual(Object.keys(REASON_EXEMPT_ROUTES).sort());
  });

  test('a flagged write without a reason is refused before the handler; with one it passes', async () => {
    const { reason } = createPipelinePorts(database!);
    const route = 'POST /admin/v1/members/{id}/restrictions';
    const refused = await reason(input('users.restrict', 'POST', route, { scope: ['discovery'] }));
    expect(refused).toEqual({
      allow: false,
      code: 'validation',
      details: { errors: [{ path: 'reason', code: 'required', message: 'A reason is required.' }] },
    });
    expect(await reason(input('users.restrict', 'POST', route, { reason: '   ' }))).toMatchObject({
      allow: false,
    });
    expect(await reason(input('users.restrict', 'POST', route, { reason: 'Spam' }))).toEqual({
      allow: true,
    });
    // Not JSON (a multipart upload): no body to read, so a flagged write is refused.
    expect(await reason(input('users.restrict', 'POST', route, undefined))).toMatchObject({
      allow: false,
    });
  });

  test('reads, exempt routes and permissions without the flag are never asked', async () => {
    const { reason } = createPipelinePorts(database!);
    const allow = { allow: true } as const;
    expect(
      await reason(
        input('users.restrict', 'GET', 'GET /admin/v1/members/{id}/sanction-options', {}),
      ),
    ).toEqual(allow);
    const exempt = 'POST /admin/v1/badges/{id}/claim';
    expect(REASON_EXEMPT_ROUTES[exempt]).toBeDefined();
    expect(await reason(input('badges.review', 'POST', exempt, {}))).toEqual(allow);
    expect(await reason(input('users.read', 'POST', 'POST /admin/v1/members/search', {}))).toEqual(
      allow,
    );
    // A probe of another permission on a flagged route is not the route's act (a ban asked from a
    // badge decision, an export's own permission on its download link): never asked.
    const route = 'POST /admin/v1/members/{id}/restrictions';
    expect(await reason(input('users.ban', 'POST', route, {}))).toEqual(allow);
    // A route the document does not know is never asked.
    expect(await reason(input('users.restrict', 'POST', 'POST /admin/v1/x', {}))).toEqual(allow);
  });

  test('the router notes every admin route with its documented permission', () => {
    const operations = Object.entries(
      (built.paths ?? {}) as Record<string, Record<string, Record<string, unknown>>>,
    ).flatMap(([path, item]) =>
      Object.entries(item)
        .filter(([, op]) => typeof op?.['x-admin-permission'] === 'string')
        .map(([method, op]) => ({
          route: `${method.toUpperCase()} ${path}`,
          permission: op['x-admin-permission'] as string,
        })),
    );
    // Positive control: hundreds of operations name a permission.
    expect(operations.length).toBeGreaterThan(500);
    const wrong = operations.filter(
      ({ route, permission }) => documentedAdminPermission(route) !== permission,
    );
    expect(wrong).toEqual([]);
  });
});
