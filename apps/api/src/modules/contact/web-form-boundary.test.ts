import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

/*
 * MOD-14 rule 19 (plan §4.3; [WEB §5.6]): a website form never changes an account and never
 * releases data. The API side is proved here on the three modules behind every public form route:
 * the form pipeline, the contact and safety-report submissions, and the website uploads. Their SQL
 * names only their own two tables, they import no module that holds accounts, members' data or
 * privacy requests, and storage is used only to presign an upload, never a download. What a
 * submission opens elsewhere (a support ticket, a trust-and-safety case) goes through the ports
 * main.ts wires, which create rows of their own and change no account. The website side (W33, W34)
 * is the website gate's (P-0638; coordinator ruling, 18 Dec 2026).
 */

const MODULES = ['public-forms', 'contact', 'web-uploads'] as const;
const ROOT = join(import.meta.dirname, '..');

/** A module's own source files, tests left out. */
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });

const files = MODULES.flatMap((name) => sources(join(ROOT, name)));
const text = (file: string) => readFileSync(file, 'utf8');

describe('a website form never changes an account or releases data (rule 19)', () => {
  test('the form modules write and read only their own tables: contact_submissions and web_uploads', () => {
    const named = new Set<string>();
    for (const file of files) {
      for (const m of text(file).matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)\b/g)) {
        named.add(m[1]!);
      }
    }
    expect([...named].sort()).toEqual(['contact_submissions', 'web_uploads']);
  });

  test('the form modules import no other module but the form pipeline and the site settings', () => {
    const others = new Set<string>();
    for (const file of files) {
      for (const m of text(file).matchAll(/from '((?:\.\.\/)+)([a-z-]+)(?:\/[^']*)?'/g)) {
        // A path that climbs out of its own module to `modules/<name>`.
        const target = join(file, '..', m[1]!, m[2]!);
        if (target.startsWith(ROOT) && !MODULES.some((name) => target === join(ROOT, name))) {
          if (join(target, '..') === ROOT) others.add(m[2]!);
        }
      }
    }
    expect([...others].sort()).toEqual(['platform-config']);
  });

  test('storage only presigns an upload: no download, read or signed link to a stored object', () => {
    const calls = files.flatMap((file) =>
      [...text(file).matchAll(/\b(presign[A-Za-z]*|getObject|signedUrl[A-Za-z]*)\s*\(/g)].map(
        (m) => m[1]!,
      ),
    );
    expect(calls.length).toBeGreaterThan(0);
    expect([...new Set(calls)]).toEqual(['presignUpload']);
  });
});
