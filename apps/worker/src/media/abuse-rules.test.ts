import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  blocksInline,
  compileRule,
  matchRules,
  parseVelocityThreshold,
  type AbuseRule,
} from './abuse-rules';

// The worker's copy must stay the API's matcher, byte for byte below each file's header (TRX-207).
const MARKER =
  '/** `abuse_rules.applies_to`, `rule_kind_t` and `rule_action_t` [SQL], shared with the contracts. */';
const below = (path: string) => {
  const text = readFileSync(path, 'utf8');
  const at = text.indexOf(MARKER);
  if (at < 0) throw new Error(`${path} lost its marker line`);
  return text.slice(at);
};

const rule = (values: Partial<AbuseRule>): AbuseRule => ({
  id: '0190a000-0000-7000-8000-000000000391',
  key: 'contact_details',
  kind: 'keyword',
  pattern: 'whatsapp',
  action: 'flag',
  ...values,
});

describe('the worker copy of matchRules', () => {
  test('is identical to the API copy below the header', () => {
    const api = join(import.meta.dir, '../../../api/src/modules/safety/domain/abuse-rules.ts');
    expect(below(join(import.meta.dir, 'abuse-rules.ts'))).toBe(below(api));
  });

  test('matches keywords on word edges, regexes, and skips bad patterns and non-text kinds', () => {
    const bad: [string, string][] = [];
    const matches = matchRules(
      [
        rule({}),
        rule({ key: 'digits', kind: 'regex', pattern: '\\d{7,}', action: 'block_inline' }),
        rule({ key: 'broken', kind: 'regex', pattern: '(' }),
        rule({ key: 'velocity', kind: 'velocity', pattern: null }),
        rule({ key: 'word', pattern: 'admin' }),
        // Rule 29: a pattern the complexity check refuses (here a repeat over 20) never runs on a
        // transcript.
        rule({ key: 'too_large', kind: 'regex', pattern: 'x{1,30}' }),
      ],
      'Text me on WhatsApp 08012345678, I play badminton',
      (r, reason) => bad.push([r.key, reason]),
    );
    expect(matches.map((m) => m.key)).toEqual(['contact_details', 'digits']);
    expect(bad).toEqual([
      ['broken', 'compile'],
      ['too_large', 'complexity'],
    ]);
    expect(blocksInline(matches)).toBe(true);
    expect(blocksInline(matches.slice(0, 1))).toBe(false);
  });

  test('compiles only rules that pass the check, and reads a velocity threshold', () => {
    expect(compileRule({ kind: 'keyword', pattern: 'whatsapp' })?.test('WhatsApp')).toBe(true);
    expect(compileRule({ kind: 'regex', pattern: 'x{1,30}' })).toBeNull();
    expect(parseVelocityThreshold({ window_seconds: 60, count: 3 })).toEqual({
      windowSeconds: 60,
      count: 3,
    });
    expect(parseVelocityThreshold({ window_seconds: 0, count: 3 })).toBeNull();
  });
});
