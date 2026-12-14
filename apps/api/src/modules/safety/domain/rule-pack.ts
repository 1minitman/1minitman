import { checkRulePattern, type AbuseSurface } from '@1minitman/contracts';
import { createHash } from 'node:crypto';

/**
 * The client abuse-rule pack (MOD-09-API-02b, P-0489; GAP-MOD09-12, TRX-035, TRX-281): the active
 * `block_inline` keyword and regex rules, which the app runs for instant feedback on what is
 * typed. The server runs the same rules again on every write, so the pack only ever spares a
 * round trip. `flag`, `warn_receiver` and `auto_restrict` rules, and `velocity` and `classifier`
 * rules, never leave the server; nor does a rule id, name or threshold.
 */

/** An active rule as the pack's source reads it. */
export interface PackSourceRule {
  id: string;
  key: string;
  kind: 'keyword' | 'regex';
  pattern: string;
  appliesTo: AbuseSurface[];
  locales: string[];
  version: number;
}

export interface RulePack {
  version: string;
  rules: {
    key: string;
    kind: 'keyword' | 'regex';
    pattern: string;
    applies_to: AbuseSurface[];
    locales: string[];
  }[];
}

/**
 * The pack's version: a hash of the (id, version) of every active `block_inline` text rule, in id
 * order. Any edit of a rule bumps its version (0098's trigger), and a rule made active or inactive
 * enters or leaves the set, so the version, and the ETag that carries it, change with no cache to
 * clear (coordinator, 14 Dec 2026; web-bill-portal's rule writes rely on it).
 */
export const packVersion = (rules: readonly Pick<PackSourceRule, 'id' | 'version'>[]): string =>
  createHash('sha256')
    .update(
      [...rules]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((rule) => `${rule.id}:${rule.version}`)
        .join('\n'),
    )
    .digest('hex')
    .slice(0, 32);

/**
 * The pack: every rule the source gives, by key, except a `regex` rule whose pattern the
 * complexity check refuses (rule 29): the client gets the same safe-pattern guarantee as the
 * server, and the server, which skips that rule too, records it as a failure.
 */
export const buildRulePack = (rules: readonly PackSourceRule[]): RulePack => ({
  version: packVersion(rules),
  rules: [...rules]
    .filter((rule) => rule.kind === 'keyword' || checkRulePattern(rule.pattern).ok)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((rule) => ({
      key: rule.key,
      kind: rule.kind,
      pattern: rule.pattern,
      applies_to: rule.appliesTo,
      locales: rule.locales,
    })),
});

/** The pack's strong ETag. */
export const packEtag = (pack: Pick<RulePack, 'version'>): string => `"${pack.version}"`;
