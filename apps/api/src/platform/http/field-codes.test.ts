import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIELD_CODES } from '@1minitman/contracts';
import { contentIssue } from '../../modules/cms';

/*
 * Every field code a route can send is one the registry names (P-0631, TRX-415): the API's field
 * errors are `FieldErrorSchema`'s, whose `code` is the `FIELD_CODES` enum. A static check over the
 * source, so an ad-hoc code is caught where it is written, not only when a test happens to send it.
 */

const SRC = join(import.meta.dirname, '../..');

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.includes('test-support')
      ? [path]
      : [];
  });

/** Each match of `pattern` in the source, as `file:line` and its first group. */
const matches = (pattern: RegExp) =>
  sourceFiles(SRC).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    return [...text.matchAll(pattern)].map((match) => ({
      where: `${file.slice(SRC.length + 1)}:${text.slice(0, match.index).split('\n').length}`,
      value: match[1]!,
      text: match[0],
    }));
  });

const isFieldCode = (code: string) => (FIELD_CODES as readonly string[]).includes(code);

describe('field codes (P-0631)', () => {
  test('every field error written in the source uses a registry field code', () => {
    // `{ path: …, code: '…' }`, on one line or over several.
    const written = matches(/\bpath:\s*[^\s,}][^,}]*,\s*code:\s*'([a-z_]+)'/g);
    expect(written.length).toBeGreaterThan(50);
    expect(
      written.filter((m) => !isFieldCode(m.value)).map((m) => `${m.where} ${m.value}`),
    ).toEqual([]);
  });

  test('every field error written in the source carries a message', () => {
    const bare = matches(/\{\s*path:\s*[^\s,}][^,}]*,\s*code:\s*'([a-z_]+)'\s*\}/g);
    expect(bare.map((m) => `${m.where} ${m.text}`)).toEqual([]);
  });

  test('every reason the CMS issue helpers name maps to a registry field code', () => {
    const reasons = [
      ...matches(/\bissue\(\s*\d+,\s*[^\s,][^,]*,\s*'([a-z_]+)'/g),
      ...matches(/\bcontentIssue\(\s*[^\s,][^,]*,\s*'([a-z_]+)'/g),
    ];
    expect(reasons.length).toBeGreaterThan(15);
    const unmapped = reasons.filter((m) => !isFieldCode(contentIssue('x', m.value, 'm').code));
    expect(unmapped.map((m) => `${m.where} ${m.value}`)).toEqual([]);
    // The reason stays readable in the message, and the code is the registry's.
    expect(contentIssue('sections', 'too_many_ink_bands', 'At most 2')).toEqual({
      path: 'sections',
      code: 'out_of_range',
      reason: 'too_many_ink_bands',
      message: 'At most 2 [too_many_ink_bands]',
    });
  });
});
