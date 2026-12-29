import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

/*
 * MOD-14 rule 10 (plan §4.3; [ADM A27]): an agent cannot open report evidence or a member's chats
 * from the support inbox. The support module (member and admin sides) neither reads those tables
 * nor routes to them: whatever an agent needs from trust and safety goes through MOD-09's case
 * port (escalate), never through the inbox (P-0638).
 */

const MODULE = import.meta.dirname;

/** The module's own source files, tests left out. */
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });

/**
 * Every table and view the support module names, and nothing else: a new one (report evidence, a
 * chat, a conversation) fails this test, so that adding it is a reviewed choice.
 */
const SUPPORT_TABLES = [
  'admin_users',
  // P-1208 (GAP-MOD14-63, coordinator 28 Dec 2026): a ticket opened from a help article marks the
  // member's own No vote on it as followed by a chat. A help vote, not evidence, a chat or a
  // conversation.
  'help_article_votes',
  // P-1201 (TRX-975, TRX-108): a ticket's help article is checked to be a member article (a staff
  // article is refused as a missing one). Not evidence, a chat or a conversation.
  'help_articles',
  'open_support_ticket',
  // P-0761 (GAP-MOD14-62, coordinator 21 Dec 2026): the ticket member's nickname, for a reply
  // macro, read only for a ticket already in the admin's scope. Not evidence, a chat or a
  // conversation.
  'profiles',
  'support_messages',
  'support_ticket_messages',
  'support_tickets',
  'users',
  'v_admin_effective_permissions',
];

/** The other modules the support module may import: admin access (staff, scopes) and notifications. */
const SUPPORT_IMPORTS = ['admin-access', 'notifications'];

describe('the support inbox never reaches report evidence or member chats (rule 10)', () => {
  test('the support module names only its own tables: no evidence, chat or conversation table', () => {
    const named = new Set<string>();
    for (const file of sources(MODULE)) {
      for (const m of readFileSync(file, 'utf8').matchAll(
        /(?<!DISTINCT )\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)\b/g,
      )) {
        named.add(m[1]!);
      }
    }
    expect([...named].sort()).toEqual(SUPPORT_TABLES);
  });

  test('profiles is read for the nickname only (P-0761, coordinator 21 Dec 2026): no other column, no *', () => {
    const used = new Set<string>();
    let aliases = 0;
    for (const file of sources(MODULE)) {
      const text = readFileSync(file, 'utf8');
      for (const join of text.matchAll(/\bprofiles\s+(?:AS\s+)?([a-z_]+)\b/g)) {
        const alias = join[1]!;
        // A one-letter alias could be another table's elsewhere in the file: the read names its own.
        expect({ file, alias, distinct: alias.length > 1 }).toEqual({
          file,
          alias,
          distinct: true,
        });
        aliases += 1;
        for (const column of text.matchAll(new RegExp(`\\b${alias}\\.([a-z_]+|\\*)`, 'g'))) {
          used.add(column[1]!);
        }
      }
      // An unaliased read would escape the check above.
      expect({ file, bare: /\bprofiles\.[a-z_*]/.test(text) }).toEqual({ file, bare: false });
    }
    expect(aliases).toBeGreaterThan(0);
    expect([...used].sort()).toEqual(['nickname', 'user_id']);
  });

  test('the support module imports no other module but admin access and notifications', () => {
    const modules = join(MODULE, '..');
    const others = new Set<string>();
    for (const file of sources(MODULE)) {
      for (const m of readFileSync(file, 'utf8').matchAll(
        /from '((?:\.\.\/)+)([a-z-]+)(?:\/[^']*)?'/g,
      )) {
        const target = join(file, '..', m[1]!, m[2]!);
        if (join(target, '..') === modules && target !== MODULE) others.add(m[2]!);
      }
    }
    expect([...others].sort()).toEqual(SUPPORT_IMPORTS);
  });

  test('no support route path leads to evidence, a report, a conversation or a chat', () => {
    const paths = sources(join(MODULE, 'http')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/'(\/(?:me\/)?support[^']*)'/g)].map((m) => m[1]!),
    );
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => /evidence|report|conversation|chat/.test(path))).toEqual([]);
  });
});
