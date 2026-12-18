import { describe, expect, test } from 'bun:test';
import {
  AdminGroupsQuerySchema,
  CreateGroupRequestSchema,
  GROUPS_SERVER_EVENTS,
  GroupInviteResultSchema,
  GroupReactionRequestSchema,
  GroupsQuerySchema,
  PatchGroupRequestSchema,
  SendGroupMessageRequestSchema,
} from './groups';

// MOD-12-API-01 (P-0533; TRX-318): the request bounds are the database ceilings, the owner's
// lists are not in the contract, and the events carry what the rulings allow.

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('Groups request schemas', () => {
  test('create: name 3–40, description ≤ 140, up to 5 rules of 3–80, the guidelines confirmed', () => {
    const base = { name: 'Lagos walkers', guidelines_accepted: true as const };
    expect(CreateGroupRequestSchema.parse(base)).toEqual({
      ...base,
      topic: 'other',
      join_rule: 'public',
      post_rule: 'premium_plus',
      rules: [],
    });
    expect([
      ok(CreateGroupRequestSchema, { ...base, name: 'ab' }),
      ok(CreateGroupRequestSchema, { ...base, name: 'a'.repeat(40) }),
      ok(CreateGroupRequestSchema, { ...base, name: 'a'.repeat(41) }),
      ok(CreateGroupRequestSchema, { ...base, description: 'd'.repeat(140) }),
      ok(CreateGroupRequestSchema, { ...base, description: 'd'.repeat(141) }),
      ok(CreateGroupRequestSchema, { ...base, rules: Array(5).fill('Be kind') }),
      ok(CreateGroupRequestSchema, { ...base, rules: Array(6).fill('Be kind') }),
      ok(CreateGroupRequestSchema, { ...base, rules: ['ok'] }),
      ok(CreateGroupRequestSchema, { ...base, rules: ['r'.repeat(81)] }),
      ok(CreateGroupRequestSchema, { ...base, guidelines_accepted: false }),
      ok(CreateGroupRequestSchema, { name: base.name }),
      ok(CreateGroupRequestSchema, { ...base, icon_key: 'books_open' }),
      ok(CreateGroupRequestSchema, { ...base, icon_key: 'Books' }),
      ok(CreateGroupRequestSchema, { ...base, topic: 'politics' }),
      ok(CreateGroupRequestSchema, { ...base, extra: 1 }),
    ]).toEqual([
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
      true,
      false,
      false,
      false,
    ]);
  });

  test('patch: something to change; status only between active and paused', () => {
    expect([
      ok(PatchGroupRequestSchema, {}),
      ok(PatchGroupRequestSchema, { name: 'New name' }),
      ok(PatchGroupRequestSchema, { description: null }),
      ok(PatchGroupRequestSchema, { status: 'paused' }),
      ok(PatchGroupRequestSchema, { status: 'active' }),
      ok(PatchGroupRequestSchema, { status: 'deleted' }),
      ok(PatchGroupRequestSchema, { status: 'pending_review' }),
      ok(PatchGroupRequestSchema, { status: 'removed' }),
      ok(PatchGroupRequestSchema, { status: 'closed' }),
    ]).toEqual([false, true, true, true, true, false, false, false, false]);
  });

  test('a message: a client id, a body of 1–2,000; an emoji of 1–16, no fixed set', () => {
    const id = '0190a5a0-0000-7000-8000-000000000000';
    expect([
      ok(SendGroupMessageRequestSchema, { client_msg_id: id, body: 'hi' }),
      ok(SendGroupMessageRequestSchema, { client_msg_id: id, body: 'b'.repeat(2000) }),
      ok(SendGroupMessageRequestSchema, { client_msg_id: id, body: 'b'.repeat(2001) }),
      ok(SendGroupMessageRequestSchema, { client_msg_id: id, body: '' }),
      ok(SendGroupMessageRequestSchema, { body: 'hi' }),
      ok(GroupReactionRequestSchema, { emoji: '🙌' }),
      ok(GroupReactionRequestSchema, { emoji: 'e'.repeat(17) }),
    ]).toEqual([true, true, false, false, false, true, false]);
  });

  test('list queries: flags are true or false; the admin list defaults to pending_review', () => {
    expect(GroupsQuerySchema.parse({ near: 'true', mine: 'false', topic: 'music' })).toEqual({
      near: true,
      mine: false,
      topic: 'music',
    });
    expect(ok(GroupsQuerySchema, { near: 'yes' })).toBe(false);
    expect(AdminGroupsQuerySchema.parse({})).toEqual({ status: 'pending_review' });
    expect(AdminGroupsQuerySchema.parse({ has_reports: 'true', city_id: '12' })).toMatchObject({
      has_reports: true,
      city_id: 12,
    });
  });

  test('an invite result names each skipped id with a ruled reason, never "blocked" (GAP-MOD12-18)', () => {
    const user_id = '0190a5a0-0000-7000-8000-000000000001';
    expect(
      [
        'not_connected',
        'already_member',
        'already_invited',
        'over_batch',
        'unavailable',
        'declined_recently',
        'blocked',
      ].map((reason) =>
        ok(GroupInviteResultSchema, { created: [], skipped: [{ user_id, reason }] }),
      ),
    ).toEqual([true, true, true, true, true, true, false]);
  });
});

describe('Groups events', () => {
  test('the four server events; a reaction event carries a summary and no reactor (GAP-MOD12-19)', () => {
    expect(Object.keys(GROUPS_SERVER_EVENTS)).toEqual([
      'group.message.new',
      'group.message.reaction',
      'group.message.deleted',
      'group.updated',
    ]);
    const reaction = GROUPS_SERVER_EVENTS['group.message.reaction'];
    const base = {
      group_id: '0190a5a0-0000-7000-8000-000000000000',
      message_id: '0190a5a0-0000-7000-8000-000000000001',
    };
    expect([
      ok(reaction, { ...base, reactions: [{ emoji: '🙌', count: 2 }] }),
      ok(reaction, { ...base, reactions: [], user_id: base.group_id }),
      ok(reaction, { ...base, reactions: [{ emoji: '🙌', count: 2, user_ids: [] }] }),
    ]).toEqual([true, false, false]);
  });
});
