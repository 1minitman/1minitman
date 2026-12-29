import { createRequestsCalls, daysLeft, perWeek } from './requests';
import { NOW, inbox, pageOf } from './requests.test-support';

// MOD-08-MOB-06 (P-0815): the requests calls against a stand-in client, and their arithmetic.
describe('requests calls', () => {
  const client = { GET: jest.fn(), POST: jest.fn() };
  const calls = createRequestsCalls(client);
  const target = '0190f0f0-0000-7000-8000-0000000000e2';
  beforeEach(() => Object.values(client).forEach((call) => call.mockReset()));

  it('sends a Direct Spec with its idempotency key, the note and no prompt', async () => {
    client.POST.mockResolvedValue({
      data: {
        id: inbox(1).id,
        conversation_id: inbox(1).conversation_id,
        kind: 'direct_spec',
        status: 'pending',
        recipient_id: target,
        note: 'Hello',
        prompt_answer_id: null,
        is_cross_border: false,
        created_at: inbox(1).created_at,
        expires_at: inbox(1).expires_at,
      },
    });
    await expect(
      calls.send({ targetId: target, note: 'Hello', idempotencyKey: 'k1' }),
    ).resolves.toMatchObject({ status: 'pending' });
    expect(client.POST).toHaveBeenCalledWith('/v1/direct-specs', {
      params: { header: { 'idempotency-key': 'k1' } },
      body: { target_id: target, note: 'Hello' },
    });
    // A reply to a prompt answer carries its id (P-0840).
    await calls.send({
      targetId: target,
      note: 'Hi',
      idempotencyKey: 'k2',
      promptAnswerId: inbox(1).id,
    });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/direct-specs', {
      params: { header: { 'idempotency-key': 'k2' } },
      body: { target_id: target, note: 'Hi', prompt_answer_id: inbox(1).id },
    });
  });

  it('lists a list with its cursor; accepts and declines by request id', async () => {
    client.GET.mockResolvedValue({ data: pageOf([inbox(1)]) });
    await calls.list('filtered');
    expect(client.GET).toHaveBeenLastCalledWith('/v1/requests', {
      params: { query: { list: 'filtered' } },
    });
    await calls.list('pending', 'c2');
    expect(client.GET).toHaveBeenLastCalledWith('/v1/requests', {
      params: { query: { list: 'pending', cursor: 'c2' } },
    });
    client.POST.mockResolvedValue({ data: { conversation_id: inbox(1).conversation_id } });
    await expect(calls.accept(inbox(1).id)).resolves.toEqual({
      conversation_id: inbox(1).conversation_id,
    });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/requests/{id}/accept', {
      params: { path: { id: inbox(1).id } },
    });
    client.POST.mockResolvedValue({});
    await calls.decline(inbox(1).id);
    expect(client.POST).toHaveBeenLastCalledWith('/v1/requests/{id}/decline', {
      params: { path: { id: inbox(1).id } },
    });
  });

  it('P-1168: accept and decline send the action’s Idempotency-Key when given one', async () => {
    client.POST.mockResolvedValue({ data: { conversation_id: inbox(1).conversation_id } });
    await calls.accept(inbox(1).id, 'k-accept');
    expect(client.POST).toHaveBeenLastCalledWith('/v1/requests/{id}/accept', {
      params: { path: { id: inbox(1).id }, header: { 'idempotency-key': 'k-accept' } },
    });
    client.POST.mockResolvedValue({});
    await calls.decline(inbox(1).id, 'k-decline');
    expect(client.POST).toHaveBeenLastCalledWith('/v1/requests/{id}/decline', {
      params: { path: { id: inbox(1).id }, header: { 'idempotency-key': 'k-decline' } },
    });
  });

  it('refuses a list that is not the contract’s shape', async () => {
    client.GET.mockResolvedValue({ data: pageOf([{ ...inbox(1), status: 'lost' as never }]) });
    await expect(calls.list('pending')).rejects.toMatchObject({ reason: 'bad_response' });
  });
});

describe('requests arithmetic', () => {
  it('days left round up and never go below 0', () => {
    expect(daysLeft(new Date(NOW + 2 * 86_400_000 + 1).toISOString(), NOW)).toBe(3);
    expect(daysLeft(new Date(NOW + 86_400_000).toISOString(), NOW)).toBe(1);
    expect(daysLeft(new Date(NOW - 1).toISOString(), NOW)).toBe(0);
  });

  it('the weekly allowance is a positive whole number, else none', () => {
    expect(perWeek({ 'direct_specs.per_week': 20 })).toBe(20);
    expect(perWeek({ 'direct_specs.per_week': 0 })).toBeNull();
    expect(perWeek({ 'direct_specs.per_week': true })).toBeNull();
    expect(perWeek({ 'direct_specs.per_week': 2.5 })).toBeNull();
    expect(perWeek({})).toBeNull();
    expect(perWeek(undefined)).toBeNull();
  });
});
