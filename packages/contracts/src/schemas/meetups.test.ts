import { describe, expect, test } from 'bun:test';
import { z } from '@hono/zod-openapi';
import { MEETUP_ADMIN_ROUTES } from '../routes/admin-meetups';
import { MEETUP_MEMBER_ROUTES, MEETUP_PUBLIC_ROUTES } from '../routes/meetups';
import {
  AdminEscalationRevealRequestSchema,
  AdminEscalationStepSchema,
  AdminVenueCreateSchema,
  AdminVenuePatchSchema,
  CreateMeetupRequestSchema,
  MeetupCheckinRequestSchema,
  MeetupCheckinSnoozeRequestSchema,
  MEETUP_TITLE_MAX,
  PublicShareSchema,
  SafetyHelpRequestSchema,
  VenuesQuerySchema,
  MEETUPS_SERVER_EVENTS,
} from './meetups';

// MOD-13-API-01 (P-0548): the request rules of plan §4.3 that a schema can hold, and rule 20's
// location rule over every member and public schema.

const id = '0190a5a0-0000-7000-8000-000000000001';
const reason = 'Synthetic reason for the test';
const date = {
  kind: 'date',
  title: 'Coffee',
  venue_id: id,
  starts_at: '2027-01-02T10:00:00+01:00',
  conversation_id: id,
};

describe('create a meet-up (rules 2, 4)', () => {
  test('a date names its conversation, a group event its group, never both', () => {
    expect(CreateMeetupRequestSchema.safeParse(date).success).toBe(true);
    expect(CreateMeetupRequestSchema.parse(date).share_with_trusted).toBe(true);
    expect(CreateMeetupRequestSchema.safeParse({ ...date, group_id: id }).success).toBe(false);
    const { conversation_id: _c, ...noConversation } = date;
    expect(CreateMeetupRequestSchema.safeParse(noConversation).success).toBe(false);
    expect(
      CreateMeetupRequestSchema.safeParse({ ...noConversation, kind: 'group', group_id: id })
        .success,
    ).toBe(true);
  });
  test('capacity and join rule only on a group event; capacity 2–500', () => {
    expect(CreateMeetupRequestSchema.safeParse({ ...date, capacity: 10 }).success).toBe(false);
    const { conversation_id: _c, ...rest } = date;
    const group = { ...rest, kind: 'group', group_id: id };
    expect(CreateMeetupRequestSchema.safeParse({ ...group, capacity: 1 }).success).toBe(false);
    expect(CreateMeetupRequestSchema.safeParse({ ...group, capacity: 501 }).success).toBe(false);
    expect(
      CreateMeetupRequestSchema.safeParse({ ...group, capacity: 500, join_rule: 'approve' })
        .success,
    ).toBe(true);
  });
  test('ends after it starts; the title within 2–60', () => {
    expect(
      CreateMeetupRequestSchema.safeParse({ ...date, ends_at: '2027-01-02T09:00:00+01:00' })
        .success,
    ).toBe(false);
    // The same instant (another offset) is not after it: refused.
    expect(
      CreateMeetupRequestSchema.safeParse({ ...date, ends_at: '2027-01-02T09:00:00Z' }).success,
    ).toBe(false);
    expect(
      CreateMeetupRequestSchema.safeParse({ ...date, ends_at: '2027-01-02T09:00:01Z' }).success,
    ).toBe(true);
    expect(CreateMeetupRequestSchema.safeParse({ ...date, title: 'x' }).success).toBe(false);
    expect(
      CreateMeetupRequestSchema.safeParse({ ...date, title: 'x'.repeat(MEETUP_TITLE_MAX + 1) })
        .success,
    ).toBe(false);
    expect(CreateMeetupRequestSchema.safeParse({ ...date, address: 'home' }).success).toBe(false);
  });
});

test('help: need_help or emergency_call with a client id; no location (GAP-MOD13-04, -03)', () => {
  expect(SafetyHelpRequestSchema.safeParse({ kind: 'need_help', client_id: id }).success).toBe(
    true,
  );
  expect(SafetyHelpRequestSchema.safeParse({ kind: 'need_help' }).success).toBe(false);
  expect(SafetyHelpRequestSchema.safeParse({ kind: 'missed_checkin', client_id: id }).success).toBe(
    false,
  );
  // P-1431 (rule 11): an optional coarse area, snapped by the server; a bad one is refused.
  expect(
    SafetyHelpRequestSchema.safeParse({
      kind: 'need_help',
      client_id: id,
      coarse_location: { latitude: 6.4, longitude: 3.4 },
    }).success,
  ).toBe(true);
  expect(
    SafetyHelpRequestSchema.safeParse({
      kind: 'need_help',
      client_id: id,
      coarse_location: { latitude: 91, longitude: 3.4 },
    }).success,
  ).toBe(false);
  expect(
    MeetupCheckinRequestSchema.safeParse({
      response: 'need_help',
      coarse_location: { latitude: 6.43, longitude: 3.42 },
    }).success,
  ).toBe(true);
  expect(MeetupCheckinSnoozeRequestSchema.safeParse({}).success).toBe(true);
  expect(
    MeetupCheckinSnoozeRequestSchema.safeParse({ coarse_location: { latitude: 6.43 } }).success,
  ).toBe(false);
});

test('venues: near is a flag, never a position', () => {
  expect(VenuesQuerySchema.parse({ near: 'true' }).near).toBe(true);
  expect(VenuesQuerySchema.safeParse({ near: '6.4,3.4' }).success).toBe(false);
});

describe('A15 timeline steps (rule 23) and reveals (rule 24)', () => {
  test('authorities need who and when; resolve needs an outcome and a note; false alarm a note', () => {
    const step = (b: Record<string, unknown>) =>
      AdminEscalationStepSchema.safeParse({ reason, ...b }).success;
    expect(step({ kind: 'contacted_authorities', authority_name: 'Lekki police' })).toBe(false);
    expect(
      step({
        kind: 'contacted_authorities',
        authority_name: 'Lekki police',
        contacted_at: '2027-01-02T10:00:00Z',
      }),
    ).toBe(true);
    expect(step({ kind: 'resolved', note: 'Safe at home' })).toBe(false);
    expect(step({ kind: 'resolved', note: 'Safe at home', outcome: 'member_safe' })).toBe(true);
    expect(step({ kind: 'false_alarm' })).toBe(false);
    expect(step({ kind: 'note', note: 'Called twice' })).toBe(true);
    expect(step({ kind: 'reveal_phone' })).toBe(false);
    expect(AdminEscalationStepSchema.safeParse({ kind: 'note', note: 'x' }).success).toBe(false);
  });
  test('a contact reveal names the contact; a reason always', () => {
    const reveal = (b: Record<string, unknown>) =>
      AdminEscalationRevealRequestSchema.safeParse(b).success;
    expect(reveal({ kind: 'contact_phone', reason })).toBe(false);
    expect(reveal({ kind: 'contact_phone', trusted_contact_id: id, reason })).toBe(true);
    expect(reveal({ kind: 'member_phone', trusted_contact_id: id, reason })).toBe(false);
    expect(reveal({ kind: 'coarse_area' })).toBe(false);
  });
});

test('venue writes can never say a venue is not a public place (rule 27)', () => {
  const venue = {
    name: 'Cafe',
    category: 'cafe',
    location: { latitude: 6.4, longitude: 3.4 },
    reason,
  };
  expect(AdminVenueCreateSchema.safeParse(venue).success).toBe(true);
  expect(AdminVenueCreateSchema.safeParse({ ...venue, is_public_place: false }).success).toBe(
    false,
  );
  expect(AdminVenuePatchSchema.safeParse({ reason, is_public_place: false }).success).toBe(false);
});

describe('rule 20: no member location in a member or public schema', () => {
  /** Every property path of a JSON schema, as dotted names. */
  const paths = (schema: unknown, prefix = ''): string[] => {
    const node = schema as {
      properties?: Record<string, unknown>;
      items?: unknown;
      anyOf?: unknown[];
      oneOf?: unknown[];
      allOf?: unknown[];
    };
    const out: string[] = [];
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      out.push(`${prefix}${key}`, ...paths(child, `${prefix}${key}.`));
    }
    if (node.items) out.push(...paths(node.items, prefix));
    for (const list of [node.anyOf, node.oneOf, node.allOf]) {
      for (const child of list ?? []) out.push(...paths(child, prefix));
    }
    return out;
  };
  const schemasOf = (route: unknown) => {
    const r = route as {
      request?: { body?: { content: Record<string, { schema: z.ZodType }> }; query?: z.ZodType };
      responses: Record<string, { content?: Record<string, { schema: z.ZodType }> }>;
    };
    return [
      ...Object.values(r.request?.body?.content ?? {}).map((c) => c.schema),
      ...(r.request?.query ? [r.request.query] : []),
      ...Object.values(r.responses).flatMap((res) =>
        Object.values(res.content ?? {}).map((c) => c.schema),
      ),
    ];
  };
  const located = (routes: readonly unknown[]) =>
    routes
      .flatMap(schemasOf)
      .flatMap((schema) => paths(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })))
      .filter((p) => /latitude|longitude|location|coarse/.test(p));

  test('member routes: a venue’s public point, and the member’s own coarse area as input only (P-1431)', () => {
    expect([...new Set(located(MEETUP_MEMBER_ROUTES))].sort()).toEqual(
      [
        'items.location',
        'items.location.latitude',
        'items.location.longitude',
        'venue.location',
        'venue.location.latitude',
        'venue.location.longitude',
        // Rule 11: the check-in, snooze and help bodies may carry it; the server snaps it to about
        // 1 km before it is kept (0382), so rule 20 holds wherever it is stored or shown.
        'coarse_location',
        'coarse_location.latitude',
        'coarse_location.longitude',
      ].sort(),
    );
    // Never answered back to a member.
    const answered = MEETUP_MEMBER_ROUTES.flatMap((route) =>
      Object.values(
        (
          route as {
            responses: Record<string, { content?: Record<string, { schema: z.ZodType }> }>;
          }
        ).responses,
      ).flatMap((res) => Object.values(res.content ?? {}).map((c) => c.schema)),
    )
      .flatMap((schema) => paths(z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' })))
      .filter((p) => /coarse/.test(p));
    expect(answered).toEqual([]);
  });
  test('the public page: the venue’s point and the alert-only coarse area', () => {
    expect([...new Set(located(MEETUP_PUBLIC_ROUTES))].sort()).toEqual(
      [
        'venue.location',
        'venue.location.latitude',
        'venue.location.longitude',
        'coarse_area',
        'coarse_area.latitude',
        'coarse_area.longitude',
      ].sort(),
    );
    const shape = PublicShareSchema.shape;
    // P-1366: the country's emergency number and its verified flag are not a location.
    expect(Object.keys(shape).sort()).toEqual(
      [
        'kind',
        'meetup',
        'venue',
        'match',
        'member_phone',
        'coarse_area',
        'emergency_country',
        'emergency_number',
        'emergency_number_verified',
      ].sort(),
    );
  });
  test('13 admin routes in the package', () => {
    expect(MEETUP_ADMIN_ROUTES).toHaveLength(13);
  });
});

describe('MOD-13 server events (P-1365, TRX-034)', () => {
  const ID = '0190a5a0-0000-7000-8000-000000000000';
  test('meetup.updated and trusted_contact.updated: an id and a status, nothing else', () => {
    expect(Object.keys(MEETUPS_SERVER_EVENTS)).toEqual([
      'meetup.updated',
      'trusted_contact.updated',
    ]);
    const meetup = MEETUPS_SERVER_EVENTS['meetup.updated'];
    const contact = MEETUPS_SERVER_EVENTS['trusted_contact.updated'];
    expect([
      meetup.safeParse({ meetup_id: ID, status: 'cancelled' }).success,
      meetup.safeParse({ meetup_id: ID, status: 'gone' }).success,
      meetup.safeParse({ meetup_id: ID, status: 'cancelled', reason: 'blocked' }).success,
      meetup.safeParse({ meetup_id: ID, status: 'cancelled', user_id: ID }).success,
      contact.safeParse({ id: ID, status: 'active' }).success,
      contact.safeParse({ id: ID, status: 'active', phone: '+2348000000001' }).success,
      contact.safeParse({ id: ID, status: 'confirmed' }).success,
    ]).toEqual([true, false, false, false, true, false, false]);
  });
});
