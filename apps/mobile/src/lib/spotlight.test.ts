import {
  createSpotlightCalls,
  turnState,
  type SpotlightClient,
  type SpotlightTurn,
} from './spotlight';

// MOD-07-MOB-09 (P-0910): the Spotlight calls and what MF6 shows for a turn.
const turn = (status: SpotlightTurn['status']): SpotlightTurn => ({
  id: '0190f0f0-0000-7000-8000-00000000f501',
  status,
  starts_at: '2026-12-23T18:00:00.000Z',
  ends_at: '2026-12-23T19:00:00.000Z',
  impressions: 120,
  likes_received: 8,
  somewhats_received: 3,
});

test('the view and the opt-out on their paths', async () => {
  const client = {
    GET: jest.fn(async () => ({ data: { turn: turn('live'), opt_out: false } })),
    PUT: jest.fn(async () => ({ data: { opt_out: true } })),
  };
  const calls = createSpotlightCalls(client as unknown as SpotlightClient);
  await expect(calls.view()).resolves.toMatchObject({ opt_out: false });
  expect(client.GET).toHaveBeenCalledWith('/v1/spotlight');
  await expect(calls.setOptOut(true)).resolves.toBe(true);
  expect(client.PUT).toHaveBeenCalledWith('/v1/me/spotlight', { body: { opt_out: true } });
});

test('live, the next turn scheduled, or none planned', () => {
  expect(turnState(turn('live'))).toBe('live');
  expect(turnState(turn('scheduled'))).toBe('scheduled');
  for (const status of ['done', 'skipped', 'cancelled'] as const) {
    expect(turnState(turn(status))).toBe('none');
  }
  expect(turnState(null)).toBe('none');
});
