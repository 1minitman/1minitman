import { hasAnalyticsConsent, type Tx } from '@1minitman/db';
import { analyticsEvents, devices, sessions, users } from '@1minitman/db/schema';
import { eq } from 'drizzle-orm';
import type { ScreenedEvent } from '../domain/events';
import type { EventStore, MemberEventContext } from '../domain/ports';

// `analytics_events` on the member's transaction. Insert only (rule 9): this store has no update
// or delete; the partitioned parent routes each row by `occurred_at`, a month with no partition
// landing in `analytics_events_default` (MOD-18-DB-01's coverage check reports it).

const NO_CONTEXT: MemberEventContext = {
  platform: null,
  appVersion: null,
  locale: null,
  country: null,
  plan: null,
};

export const createPostgresEventStore = (): EventStore => ({
  hasConsent: (tx, memberId) => hasAnalyticsConsent(tx, memberId),

  async contextOf(tx, memberId, sessionId) {
    // Rule 7: platform and app version from the session's device; locale, country and plan from
    // the member. A session with no device row gives null platform and version.
    const [row] = await tx
      .select({
        platform: devices.platform,
        appVersion: devices.appVersion,
        locale: users.locale,
        country: users.country,
        plan: users.plan,
      })
      .from(users)
      .leftJoin(sessions, eq(sessions.id, sessionId))
      .leftJoin(devices, eq(devices.id, sessions.deviceId))
      .where(eq(users.id, memberId))
      .limit(1);
    if (!row) return NO_CONTEXT;
    return {
      platform: row.platform ?? null,
      appVersion: row.appVersion ?? null,
      locale: row.locale ?? null,
      country: row.country ?? null,
      plan: row.plan ?? null,
    };
  },

  async insert(
    tx: Tx,
    memberId: string,
    context: MemberEventContext,
    events: readonly ScreenedEvent[],
  ) {
    if (events.length === 0) return 0;
    const rows = await tx
      .insert(analyticsEvents)
      .values(
        events.map((event) => ({
          occurredAt: event.occurredAt,
          userId: memberId,
          sessionId: event.sessionId,
          eventName: event.name,
          screenCode: event.screenCode,
          platform: context.platform,
          appVersion: context.appVersion,
          locale: context.locale as never,
          country: context.country,
          plan: context.plan,
          properties: event.properties,
        })),
      )
      .returning({ id: analyticsEvents.id });
    return rows.length;
  },
});
