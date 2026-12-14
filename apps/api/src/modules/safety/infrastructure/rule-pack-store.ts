import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { buildRulePack, type PackSourceRule, type RulePack } from '../domain/rule-pack';

// PostgreSQL side of the client rule pack (MOD-09-API-02b, P-0489): the active `block_inline`
// keyword and regex rules, with the columns the pack names and the version that makes its ETag.

export interface RulePackSource {
  pack(): Promise<RulePack>;
}

export const postgresRulePackSource = (database: Database): RulePackSource => ({
  async pack() {
    const rows = await database.db.execute<{
      id: string;
      key: string;
      kind: PackSourceRule['kind'];
      pattern: string;
      applies_to: PackSourceRule['appliesTo'];
      locales: string[];
      version: number;
    }>(sql`
      SELECT id::text AS id, key, kind::text AS kind, pattern, applies_to,
             locales::text[] AS locales, version
        FROM abuse_rules
       WHERE is_active AND action = 'block_inline' AND kind IN ('keyword', 'regex')
         AND pattern IS NOT NULL`);
    return buildRulePack(
      rows.map((row) => ({
        id: row.id,
        key: row.key,
        kind: row.kind,
        pattern: row.pattern,
        appliesTo: row.applies_to,
        locales: row.locales,
        version: row.version,
      })),
    );
  },
});
