import { AbuseRulePackSchema, compileRulePattern, type AbuseSurface } from '@1minitman/contracts';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * The client abuse-rule pack (GAP-MOD09-12, TRX-035; P-1194): `GET /v1/abuse-rules/pack` serves the
 * active `block_inline` keyword and regex rules, so a field can say at once that the server will
 * refuse what is typed. It only spares a round trip: the server runs the same rules again on every
 * write, and without the pack (not yet read, offline, an error) a field simply says nothing early.
 * The patterns compile with the API's own `compileRulePattern`; one this engine cannot compile is
 * skipped. The pack is the same for every member and the API caches it for a minute.
 */

export type AbuseRulePack = z.infer<typeof AbuseRulePackSchema>;

export const ABUSE_RULE_PACK_KEY = ['abuse-rules', 'pack'] as const;
const PACK_FRESH_MS = 60_000;

/** The field codes a refusal carries, as the API sends them for the same rules. */
export type RuleRefusal = 'reserved' | 'contact_details' | 'not_allowed';

/** The member surfaces checked here; the server's evaluator checks each one too. */
export type PackSurface = Extract<AbuseSurface, 'nickname' | 'bio' | 'dm_note'>;

/** The calls, so tests can pass their own. */
export interface RulePackClient {
  GET: (path: '/v1/abuse-rules/pack') => Promise<{ data?: unknown }>;
}

export const createRulePackCalls = (client: RulePackClient) => ({
  /** `GET /v1/abuse-rules/pack`. */
  pack: async (): Promise<AbuseRulePack> =>
    parseResponse(AbuseRulePackSchema, (await client.GET('/v1/abuse-rules/pack')).data),
});

export const rulePackCalls = createRulePackCalls(api as unknown as RulePackClient);

interface CompiledPackRule {
  key: string;
  regex: RegExp;
  appliesTo: readonly AbuseSurface[];
  locales: readonly string[];
}

/** The pack's rules compiled once; a rule that will not compile here is left to the server. */
export const compilePack = (pack: AbuseRulePack): CompiledPackRule[] =>
  pack.rules.flatMap((rule) => {
    try {
      const compiled = compileRulePattern(rule);
      return compiled.ok
        ? [
            {
              key: rule.key,
              regex: compiled.regex,
              appliesTo: rule.applies_to,
              locales: rule.locales,
            },
          ]
        : [];
    } catch {
      return [];
    }
  });

/** The longest text the API checks (`MAX_CHECKED_TEXT`); longer input is refused for length. */
const MAX_CHECKED_TEXT = 2000;

/**
 * The refusal the API would give `text` on `surface` in `locale`, or null. The codes follow the
 * API: a name (nickname) says `reserved` for the seeded `reserved_names` rule, and every surface
 * says `contact_details` for that seeded rule, before `not_allowed` for any other.
 */
export const ruleRefusal = (
  rules: readonly CompiledPackRule[],
  surface: PackSurface,
  locale: string,
  text: string,
): RuleRefusal | null => {
  if (text.trim() === '') return null;
  const checked = text.slice(0, MAX_CHECKED_TEXT);
  const keys = rules
    .filter(
      (rule) =>
        rule.appliesTo.includes(surface) &&
        (rule.locales.length === 0 || rule.locales.includes(locale)),
    )
    .filter((rule) => rule.regex.test(checked))
    .map((rule) => rule.key);
  if (keys.length === 0) return null;
  if (surface === 'nickname' && keys.includes('reserved_names')) return 'reserved';
  if (keys.includes('contact_details')) return 'contact_details';
  return 'not_allowed';
};

/**
 * A check for one surface in the member's language: `(text) => refusal | null`. Until the pack is
 * read, or when it cannot be, every text passes here and the server decides.
 */
export const useRuleCheck = (surface: PackSurface): ((text: string) => RuleRefusal | null) => {
  const locale = usePreferencesStore((state) => state.locale);
  const pack = useQuery({
    queryKey: ABUSE_RULE_PACK_KEY,
    queryFn: () => rulePackCalls.pack(),
    staleTime: PACK_FRESH_MS,
    retry: false,
  });
  const rules = useMemo(() => (pack.data ? compilePack(pack.data) : []), [pack.data]);
  return (text) => ruleRefusal(rules, surface, locale, text);
};
