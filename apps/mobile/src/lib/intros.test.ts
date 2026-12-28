import { ME, NOW, OTHER, SID, message, sessionFixture } from './intros.test-support';
import { clock, createIntroCalls, introMessages, ringShare, secondsLeft } from './intros';

// MOD-08-MOB-02 (P-0812): the intro calls and the ring's arithmetic, against a stand-in client.
describe('intro calls', () => {
  const POST = jest.fn();
  const calls = createIntroCalls({ POST });
  beforeEach(() => POST.mockReset());

  it('open reads the session through the safe-to-repeat open', async () => {
    POST.mockResolvedValue({ data: sessionFixture() });
    await expect(calls.open(SID)).resolves.toMatchObject({ id: SID, status: 'live' });
    expect(POST).toHaveBeenCalledWith('/v1/intros/{id}/open', { params: { path: { id: SID } } });
  });

  it('sends one text message, the decision and the skip', async () => {
    POST.mockResolvedValueOnce({ data: message(ME, 'Hi there') });
    await calls.sendText(SID, 'Hi there');
    expect(POST).toHaveBeenLastCalledWith('/v1/intros/{id}/message', {
      params: { path: { id: SID } },
      body: { kind: 'text', body: 'Hi there' },
    });
    POST.mockResolvedValueOnce({
      data: { ...message(ME, ''), kind: 'voice', body: null, media_id: SID, duration_ms: 4000 },
    });
    await calls.sendVoice(SID, SID);
    expect(POST).toHaveBeenLastCalledWith('/v1/intros/{id}/message', {
      params: { path: { id: SID } },
      body: { kind: 'voice', media_id: SID },
    });
    POST.mockResolvedValueOnce({ data: { outcome: 'waiting' } });
    await expect(calls.decide(SID, 'keep')).resolves.toEqual({ outcome: 'waiting' });
    expect(POST).toHaveBeenLastCalledWith('/v1/intros/{id}/decision', {
      params: { path: { id: SID } },
      body: { decision: 'keep' },
    });
    const conversation = '0190f0f0-0000-7000-8000-0000000000c1';
    POST.mockResolvedValueOnce({
      data: { outcome: 'skipped_to_chat', conversation_id: conversation },
    });
    await expect(calls.skip(SID)).resolves.toMatchObject({ conversation_id: conversation });
    expect(POST).toHaveBeenLastCalledWith('/v1/intros/{id}/skip', {
      params: { path: { id: SID } },
    });
  });

  it('P-1168: message, decision and skip send the action’s Idempotency-Key when given one', async () => {
    const header = (key: string) => ({ path: { id: SID }, header: { 'idempotency-key': key } });
    POST.mockResolvedValueOnce({ data: message(ME, 'Hi there') });
    await calls.sendText(SID, 'Hi there', 'k1');
    expect(POST).toHaveBeenLastCalledWith('/v1/intros/{id}/message', {
      params: header('k1'),
      body: { kind: 'text', body: 'Hi there' },
    });
    POST.mockResolvedValueOnce({
      data: { ...message(ME, ''), kind: 'voice', body: null, media_id: SID, duration_ms: 4000 },
    });
    await calls.sendVoice(SID, SID, 'k2');
    expect(POST).toHaveBeenLastCalledWith('/v1/intros/{id}/message', {
      params: header('k2'),
      body: { kind: 'voice', media_id: SID },
    });
    POST.mockResolvedValueOnce({ data: { outcome: 'waiting' } });
    await calls.decide(SID, 'keep', 'k3');
    expect(POST).toHaveBeenLastCalledWith('/v1/intros/{id}/decision', {
      params: header('k3'),
      body: { decision: 'keep' },
    });
    POST.mockResolvedValueOnce({
      data: { outcome: 'skipped_to_chat', conversation_id: '0190f0f0-0000-7000-8000-0000000000c1' },
    });
    await calls.skip(SID, 'k4');
    expect(POST).toHaveBeenLastCalledWith('/v1/intros/{id}/skip', { params: header('k4') });
  });

  it('refuses a session that is not the contract’s shape', async () => {
    POST.mockResolvedValue({ data: { ...sessionFixture(), status: 'paused' } });
    await expect(calls.open(SID)).rejects.toMatchObject({ reason: 'bad_response' });
  });
});

describe('the ring and the clock', () => {
  it('counts whole seconds left, never below 0, and none without an end', () => {
    expect(secondsLeft('2026-12-22T12:00:30.000Z', NOW)).toBe(30);
    expect(secondsLeft('2026-12-22T12:00:29.200Z', NOW)).toBe(30);
    expect(secondsLeft('2026-12-22T11:59:00.000Z', NOW)).toBe(0);
    expect(secondsLeft(null, NOW)).toBeNull();
  });

  it('empties each second, or in 10 s steps with reduced motion', () => {
    expect(ringShare(60, 60, false)).toBe(1);
    expect(ringShare(45, 60, false)).toBe(0.75);
    expect(ringShare(0, 60, false)).toBe(0);
    // Reduced motion: full until the first 10 s have gone, then a step each 10 s.
    expect(ringShare(55, 60, true)).toBe(1);
    expect(ringShare(50, 60, true)).toBeCloseTo(50 / 60);
    expect(ringShare(41, 60, true)).toBeCloseTo(50 / 60);
    expect(ringShare(1, 60, true)).toBeCloseTo(10 / 60);
    expect(ringShare(0, 60, true)).toBe(0);
    expect(ringShare(90, 60, false)).toBe(1);
  });

  it('reads the time left as m:ss', () => {
    expect(clock(60)).toBe('1:00');
    expect(clock(9)).toBe('0:09');
    expect(clock(125)).toBe('2:05');
  });
});

it('tells my message from theirs by the other member’s id', () => {
  expect(introMessages(sessionFixture(), OTHER)).toEqual({ mine: null, theirs: null });
  const both = sessionFixture({ messages: [message(OTHER, 'Hello'), message(ME, 'Hey')] });
  expect(introMessages(both, OTHER)).toEqual({
    mine: expect.objectContaining({ body: 'Hey' }),
    theirs: expect.objectContaining({ body: 'Hello' }),
  });
});
