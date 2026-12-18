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

/** Report evidence and member chats: the tables the inbox must never read. */
const EVIDENCE_AND_CHATS = [
  'report_evidence',
  'reports',
  'appeal_evidence',
  'conversations',
  'messages',
  'groups',
  'group_messages',
  'calls',
];

describe('the support inbox never reaches report evidence or member chats (rule 10)', () => {
  test('no SQL in the support module names an evidence or chat table', () => {
    const named = new Set<string>();
    for (const file of sources(MODULE)) {
      for (const m of readFileSync(file, 'utf8').matchAll(
        /\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)\b/g,
      )) {
        named.add(m[1]!);
      }
    }
    expect(named.size).toBeGreaterThan(0);
    expect([...named].filter((table) => EVIDENCE_AND_CHATS.includes(table))).toEqual([]);
  });

  test('no support route path leads to evidence, a report, a conversation or a chat', () => {
    const paths = sources(join(MODULE, 'http')).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/'(\/(?:me\/)?support[^']*)'/g)].map((m) => m[1]!),
    );
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => /evidence|report|conversation|chat/.test(path))).toEqual([]);
  });
});
