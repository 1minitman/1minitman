import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import { breakGlassLink } from '@1minitman/db';

// P-1105 (TRX-879): every link a bell notice carries (`admin_notifications.link`) opens a real
// console page. The bell hands the link to the router as `to` (apps/admin/src/shell/
// notice-list.tsx), so a link is a plain path; a page that does not exist lands on the console's
// catch-all placeholder (`/$`), which therefore never counts. The console's pages come from the
// admin app's generated route tree, checked here against the route files so a stale tree fails.
// The links come from where they are written: ADMIN_NOTICE_LINKS (API and worker), break-glass
// (packages/db) and the SQL functions of migrations; a writer that spells a path itself fails
// the last test.

const ROOT = join(import.meta.dir, '../../../..');
const ADMIN = join(ROOT, 'apps/admin/src');
const SAMPLE = '00000000-0000-4000-8000-000000000001';
const CATCH_ALL = '/$';

/** The full paths of the console's routes, as the router generator wrote them. */
const treePaths = (): string[] => {
  const text = readFileSync(join(ADMIN, 'routeTree.gen.ts'), 'utf8');
  const block = /export interface FileRoutesByFullPath \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? '';
  return [...block.matchAll(/^\s*'([^']+)':/gm)].map((match) => match[1]!);
};

/**
 * A route file's full path (TanStack Router flat file routes): dots separate segments, `index`
 * is its parent's path (kept with a trailing slash, as the tree spells it), `[x]` escapes, and a
 * trailing `_` leaves the parent's layout without changing the path.
 */
const fileRoutePath = (file: string): string =>
  `/${file
    .replace(/\.tsx$/, '')
    .split('.')
    .map((segment) =>
      segment === 'index' ? '' : segment.replace(/\[(.)\]/g, '$1').replace(/_$/, ''),
    )
    .join('/')}`;

const filePaths = (): string[] =>
  readdirSync(join(ADMIN, 'routes'))
    .filter((file) => file.endsWith('.tsx') && !file.startsWith('__') && !file.includes('.test.'))
    .map(fileRoutePath);

const segmentsOf = (path: string): string[] => path.replace(/\/$/, '').split('/').slice(1);

/**
 * The route a link opens, or undefined: a plain in-console path (no query, no fragment, no other
 * host) whose segments equal a route's, a `$param` taking any one segment. The catch-all never
 * counts. A route with no parameter wins over one with parameters, as in the router.
 */
const routeOf = (link: string, routes: readonly string[]): string | undefined => {
  if (!/^\/(?![/\\])[^?#\s]*$/.test(link)) return undefined;
  const parts = segmentsOf(link);
  const matching = routes.filter((route) => {
    if (route === CATCH_ALL) return false;
    const segments = segmentsOf(route);
    return (
      segments.length === parts.length &&
      segments.every((segment, i) =>
        segment.startsWith('$') ? parts[i]!.length > 0 : segment === parts[i],
      )
    );
  });
  const params = (route: string) => segmentsOf(route).filter((s) => s.startsWith('$')).length;
  return matching.sort((a, b) => params(a) - params(b))[0];
};

const routes = treePaths();

interface Written {
  link: string;
  /** Where it is written. */
  from: string;
}

/** The links SQL functions in migrations write: each literal, a concatenated id as SAMPLE. */
const migrationLinks = (): { links: Written[]; unreadable: string[] } => {
  const dir = join(ROOT, 'packages/db/migrations');
  const links: Written[] = [];
  const unreadable: string[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.sql'))) {
    const text = readFileSync(join(dir, file), 'utf8').replace(/--[^\n]*/g, '');
    for (const match of text.matchAll(/INSERT INTO admin_notifications\s*\(([^)]*)\)([^;]*)/gi)) {
      if (!/\blink\b/.test(match[1]!)) continue;
      const found = [...match[2]!.matchAll(/'(\/[^']*)'(\s*\|\|)?/g)].map((literal) => ({
        link: literal[2] ? `${literal[1]}${SAMPLE}` : literal[1]!,
        from: `packages/db/migrations/${file}`,
      }));
      if (found.length === 0) unreadable.push(file);
      links.push(...found);
    }
  }
  return { links, unreadable };
};

const written = (): Written[] => [
  ...Object.entries(ADMIN_NOTICE_LINKS).map(([key, build]) => ({
    link: build(SAMPLE),
    from: `ADMIN_NOTICE_LINKS.${key}`,
  })),
  { link: breakGlassLink(SAMPLE), from: 'packages/db breakGlassLink' },
  ...migrationLinks().links,
];

/**
 * Links to console pages not built yet (the admin nav lists them as later milestones); each
 * still fails to resolve, else this entry must go and the link is checked like the rest.
 */
const PENDING = new Map<string, string>([
  [ADMIN_NOTICE_LINKS.escalation(SAMPLE), 'safety desk (A15, M4): no escalation page yet'],
  [ADMIN_NOTICE_LINKS.escalations(), 'safety desk (A15, M4): no escalation page yet'],
  [ADMIN_NOTICE_LINKS.detections(), 'network (A32, M7): no network pages yet'],
  [ADMIN_NOTICE_LINKS.legalHold(SAMPLE), 'privacy (A36, M8): no legal hold page yet'],
  [`/privacy/requests/${SAMPLE}`, 'privacy (A36, M8): migration 0212, no request page yet'],
]);

describe('bell notice links open console pages (P-1105)', () => {
  test('the route tree is the route files, and has the pages the fixed links need', () => {
    expect([...routes].sort()).toEqual(filePaths().sort());
    expect(routes.length).toBeGreaterThan(50);
    for (const page of ['/platform/vendors', '/access/audit/chain', '/revenue/drift', CATCH_ALL])
      expect(routes).toContain(page);
  });

  test('the matcher: controls', () => {
    // The catch-all would take this; a page that does not exist never resolves.
    expect(routeOf('/no-such-page', routes)).toBeUndefined();
    expect(routeOf('/platform/vendors', routes)).toBe('/platform/vendors');
    expect(routeOf('/comms/translations', routes)).toBe('/comms/translations/');
    expect(routeOf(`/access/admins/${SAMPLE}`, routes)).toBe('/access/admins/$adminId');
    expect(routeOf('/access/admins/invite', routes)).toBe('/access/admins/invite');
    expect(routeOf('/access/admins/', routes)).toBe('/access/admins/');
    // No key page, a query string, another host, a fragment: no route.
    expect(routeOf('/platform/vendors/termii', routes)).toBeUndefined();
    expect(routeOf('/platform/remote-config?key=x', routes)).toBeUndefined();
    expect(routeOf('//evil.example/platform/vendors', routes)).toBeUndefined();
    expect(routeOf('/platform/vendors#top', routes)).toBeUndefined();
    // The links fixed in P-1105, as they were.
    expect(routeOf('/audit', routes)).toBeUndefined();
    expect(routeOf('/billing', routes)).toBeUndefined();
  });

  test('every link written resolves to a console route, or is a listed pending page', () => {
    const links = written();
    expect(links.length).toBeGreaterThan(15);
    expect(links.map((item) => item.link)).toEqual(
      expect.arrayContaining(['/access/audit/chain', '/revenue/drift']),
    );
    const unresolved = links
      .filter((item) => !PENDING.has(item.link) && routeOf(item.link, routes) === undefined)
      .map((item) => `${item.from}: ${item.link}`);
    expect(unresolved).toEqual([]);
    // A pending entry that now resolves, or that nothing writes any more, must go.
    for (const [link, why] of PENDING) {
      expect({ link, why, route: routeOf(link, routes) }).toEqual({ link, why, route: undefined });
      expect(links.map((item) => item.link)).toContain(link);
    }
  });

  test('every migration bell link is a literal the test can read', () => {
    const { links, unreadable } = migrationLinks();
    expect(unreadable).toEqual([]);
    expect(links.map((item) => item.from)).toEqual(
      expect.arrayContaining([
        'packages/db/migrations/0178_age_check_member.sql',
        'packages/db/migrations/0212_privacy_request_register.sql',
      ]),
    );
  });

  test('no writer of a bell notice spells a console path itself', () => {
    const sources = ['apps/worker/src', 'apps/api/src', 'packages/db/src'].flatMap((dir) =>
      walk(join(ROOT, dir)),
    );
    const writers = sources.filter((file) =>
      /INSERT INTO admin_notifications|\.insert\(adminNotifications\)|notifySuperAdmins\(/.test(
        readFileSync(file, 'utf8'),
      ),
    );
    const names = writers.map((file) => relative(ROOT, file));
    expect(names).toEqual(
      expect.arrayContaining([
        'apps/worker/src/jobs/audit-verify-chain.ts',
        'apps/worker/src/billing/entitlements-reconcile.ts',
        'apps/worker/src/platform/super-admins.ts',
        'apps/api/src/modules/platform-config/infrastructure/admin-sql.ts',
        'apps/api/src/modules/admin-access/infrastructure/alerts-repository.ts',
        'packages/db/src/break-glass.ts',
      ]),
    );
    const spelled = writers.flatMap((file) =>
      [...codeOf(file).matchAll(/(['"`])\/[a-z][\w\-/]*/g)].map(
        (match) => `${relative(ROOT, file)}: ${match[0]}`,
      ),
    );
    expect(spelled).toEqual([]);
  });
});

/** Every non-test TypeScript file under a directory. */
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : walk(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });

/** A file without its comments, and without break-glass's own link builder (checked above). */
const codeOf = (file: string): string =>
  readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    .replace(
      /export const breakGlassLink = \(adminId: string\) => `\/access\/admins\/\$\{adminId\}`;/,
      '',
    );
