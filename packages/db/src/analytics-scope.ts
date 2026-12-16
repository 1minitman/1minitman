import { type SQL, sql } from 'drizzle-orm';

// MOD-18-API-04 (P-0606): admin scope on the analytics reads (MOD-01 rule 2; coordinator, 16 Dec
// 2026). A member is in scope by `users.country` (a country grant) or `profiles.city_id` (a city
// grant, which names the city by id); a global grant covers everyone. A queue or own grant covers
// no member, so an admin holding `analytics.read` only that way reads empty aggregates: the same
// shape as the admin list reads (`appealScopeSql`), where a grant that does not apply adds nothing
// and no applying grant is `false`.

export interface AnalyticsScope {
  kind: 'global' | 'country' | 'city' | 'queue' | 'own';
  value: string | null;
}

/** The scope as a predicate over `users u LEFT JOIN profiles p ON p.user_id = u.id`. */
export const memberScopeSql = (scopes: readonly AnalyticsScope[]): SQL => {
  const parts: SQL[] = [];
  for (const scope of scopes) {
    switch (scope.kind) {
      case 'global':
        return sql`true`;
      case 'country':
        if (scope.value) parts.push(sql`u.country = ${scope.value}`);
        break;
      case 'city':
        if (scope.value && /^[0-9]+$/.test(scope.value)) {
          parts.push(sql`p.city_id = ${Number(scope.value)}`);
        }
        break;
      case 'queue':
      case 'own':
        break;
    }
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};

/** Narrowing beyond scope, by the member's attributes (`ZZ`: no country). */
export interface MemberFilter {
  country?: string;
  signupPath?: string;
  locale?: string;
  /** The first device's platform, or `unknown` (see `firstPlatformSql`). */
  platform?: string;
}

/**
 * A member's platform for the funnel (coordinator, 16 Dec 2026): the platform of the member's first
 * device, the `devices` row with the earliest `first_seen_at`, ties broken by `id`; `unknown` when
 * the member has no device row, so no member drops out of the funnel. Over `users u`.
 */
export const firstPlatformSql = sql`coalesce((
  SELECT d.platform::text FROM devices d WHERE d.user_id = u.id
   ORDER BY d.first_seen_at, d.id LIMIT 1), 'unknown')`;

/**
 * The scoped members as a CTE body, one row each: `id`, `created_at`, `onboarding_completed_at`,
 * `verified_at`, `country`, `signup_path`, `locale`, `platform`. `where` narrows it further (a
 * cohort), before the per-member platform is looked up.
 */
export const scopedMembersSql = (
  scopes: readonly AnalyticsScope[],
  filter: MemberFilter = {},
  where: SQL = sql`true`,
): SQL => sql`
  SELECT * FROM (
    SELECT u.id, u.created_at, u.onboarding_completed_at, u.verified_at,
           coalesce(u.country::text, 'ZZ') AS country, u.signup_path::text AS signup_path,
           u.locale::text AS locale, ${firstPlatformSql} AS platform
      FROM users u LEFT JOIN profiles p ON p.user_id = u.id
     WHERE ${memberScopeSql(scopes)} AND ${where}
       ${filter.country ? sql`AND coalesce(u.country::text, 'ZZ') = ${filter.country}` : sql``}
       ${filter.signupPath ? sql`AND u.signup_path::text = ${filter.signupPath}` : sql``}
       ${filter.locale ? sql`AND u.locale::text = ${filter.locale}` : sql``}
  ) scoped
  ${filter.platform ? sql`WHERE scoped.platform = ${filter.platform}` : sql``}`;

/** The first instant (UTC) of an ISO day, and of the day after one. */
export const dayStart = (day: string): SQL => sql`(${day}::date)::timestamp AT TIME ZONE 'UTC'`;
export const dayAfter = (day: string): SQL => sql`(${day}::date + 1)::timestamp AT TIME ZONE 'UTC'`;
