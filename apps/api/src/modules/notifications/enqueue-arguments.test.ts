import { afterAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { TEMPLATE_COPY, type TemplateCode } from '@1minitman/i18n';
import postgres from 'postgres';
import ts from 'typescript';

// P-0307 (MOD-01-API-followup-invite-copy-args): every place that queues a template passes the
// arguments its copy takes (TRX-176: "The enqueuer passes exactly these in the outbox row's
// params"). Delivery fails a row whose copy names an argument the row does not supply
// (`render_failed:<name>`, terminal), so a missing one loses the message. N37, the staff invite,
// was queued without `name` and `hours` and every invite e-mail failed.
//
// The check reads the source: each call that queues a template (`enqueueNotification(tx, {...})`
// or `outbox.enqueue(tx, {...})`), its `templateCode` (a string or a constant of the same file)
// and the keys of its `params` object. A sealed `<name>_enc` param supplies `<name>`. `link` is
// supplied by delivery when the template's deep link is a web path whose `:values` the row
// carries, as `notifications.deliver` builds it. A call this cannot read (a spread, params built
// elsewhere) fails the check, so a new enqueuer is never skipped silently.

const SOURCES = [
  join(import.meta.dir, '../../..', 'src'),
  join(import.meta.dir, '../../../..', 'worker', 'src'),
];
const REPO = join(import.meta.dir, '../../../../..');

/**
 * Enqueuers known to miss arguments, each with its gap. The test fails when one starts passing,
 * so the entry is removed with the fix.
 */
const KNOWN_MISSING: Record<string, { missing: string[]; gap: string }> = {
  'apps/api/src/modules/member-identity/infrastructure/onboarding-store.ts N11': {
    missing: ['name'],
    gap: 'GAP-MOD03-88',
  },
  'apps/api/src/modules/member-identity/infrastructure/sign-in-store.ts N18': {
    missing: ['device'],
    gap: 'GAP-MOD03-89',
  },
};

type Site = { where: string; code: string | null; params: string[] | null; line: number };

const filesOf = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : filesOf(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });

const propertyName = (node: ts.ObjectLiteralElementLike): string | null =>
  (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
  (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
    ? node.name.text
    : null;

/** The string constants a file declares (`const INVITE_TEMPLATE = 'N37'`). */
const constantsOf = (file: ts.SourceFile) => {
  const found = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isStringLiteralLike(node.initializer)
    ) {
      found.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
};

const isEnqueue = (call: ts.CallExpression) => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text === 'enqueueNotification';
  return ts.isPropertyAccessExpression(callee) && callee.name.text === 'enqueue';
};

const sitesOf = (path: string): Site[] => {
  const text = readFileSync(path, 'utf8');
  if (!text.includes('templateCode')) return [];
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const constants = constantsOf(file);
  const sites: Site[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && isEnqueue(node)) {
      const input = node.arguments.find(ts.isObjectLiteralExpression);
      const props = input?.properties ?? [];
      const templateCode = props.find((p) => propertyName(p) === 'templateCode');
      if (input && templateCode) {
        let code: string | null = null;
        if (ts.isPropertyAssignment(templateCode)) {
          const value = templateCode.initializer;
          if (ts.isStringLiteralLike(value)) code = value.text;
          else if (ts.isIdentifier(value)) code = constants.get(value.text) ?? null;
        }
        const paramsProp = props.find((p) => propertyName(p) === 'params');
        let params: string[] | null = [];
        if (paramsProp) {
          params =
            ts.isPropertyAssignment(paramsProp) &&
            ts.isObjectLiteralExpression(paramsProp.initializer) &&
            paramsProp.initializer.properties.every((p) => propertyName(p) !== null)
              ? paramsProp.initializer.properties.map((p) => propertyName(p) as string)
              : null;
        }
        sites.push({
          where: relative(REPO, path),
          code,
          params,
          line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return sites;
};

const sites = SOURCES.flatMap(filesOf).flatMap(sitesOf);

/** The arguments a row with these params supplies, `link` as delivery builds it. */
const supplied = (params: string[], deepLink: string | null) => {
  const names = new Set(params.map((name) => name.replace(/_enc$/, '')));
  if (deepLink?.startsWith('/')) {
    const needs = [...deepLink.matchAll(/:([a-z_]+)/g)].map((match) => match[1] as string);
    if (needs.every((name) => names.has(name))) names.add('link');
  }
  return names;
};

const url = process.env.DATABASE_MIGRATION_URL;

describe('every enqueuer passes its template’s arguments (TRX-176)', () => {
  test('the enqueuers are found and each one is readable', () => {
    // invite, alert, onboarding, password change, reset, new-device sign-in
    expect(sites.length).toBeGreaterThanOrEqual(6);
    const unreadable = sites.filter((site) => site.code === null || site.params === null);
    expect(unreadable.map((site) => `${site.where}:${site.line}`)).toEqual([]);
    const unknown = sites.filter((site) => !Object.hasOwn(TEMPLATE_COPY, site.code ?? ''));
    expect(unknown.map((site) => `${site.where}:${site.line} ${site.code}`)).toEqual([]);
  });

  describe.skipIf(!url)('against the template rows', () => {
    const sql = postgres(url ?? '', { max: 1, onnotice: () => {} });
    afterAll(async () => {
      await sql.end();
    });

    test('no enqueuer leaves an argument out, apart from the known gaps', async () => {
      const links = new Map(
        (
          await sql<{ code: string; deep_link: string | null }[]>`
            SELECT code, deep_link FROM notification_templates`
        ).map((row) => [row.code, row.deep_link]),
      );
      const missing: Record<string, string[]> = {};
      for (const site of sites) {
        const code = site.code as TemplateCode;
        const has = supplied(site.params ?? [], links.get(code) ?? null);
        const lacks = (TEMPLATE_COPY[code]?.arguments ?? []).filter((name) => !has.has(name));
        if (lacks.length > 0) missing[`${site.where} ${code}`] = lacks;
      }
      const known = Object.fromEntries(
        Object.entries(KNOWN_MISSING).map(([key, entry]) => [key, entry.missing]),
      );
      expect(missing).toEqual(known);
    });
  });
});
