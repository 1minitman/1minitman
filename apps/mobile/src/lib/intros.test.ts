import { ME, NOW, OTHER, SID, message, sessionFixture } from './intros.test-support';
import { AppError } from './errors';
import {
  NOT_ENDED_WAIT_MS,
  clearServerOffsets,
  clock,
  createIntroCalls,
  introMessages,
  noteServerDate,
  ringShare,
  secondsLeft,
  serverNow,
  untilIntroEnded,
} from './intros';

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

// P-1232 (TRX-1006): D6's countdown on the server's clock, and MF3's retry when it is early.
describe('the server clock (P-1232)', () => {
  const OTHER_SESSION = '0190f0f0-0000-7000-8000-0000000000ff';
  const answer = (date: string | null) => ({
    data: sessionFixture(),
    response: { headers: { get: (name: string) => (name === 'date' ? date : null) } },
  });
  beforeEach(() => clearServerOffsets());

  it('open keeps the session’s offset from its Date header; other sessions keep the device clock', async () => {
    const POST = jest.fn().mockResolvedValue(answer('Tue, 22 Dec 2026 12:00:05 GMT'));
    await createIntroCalls({ POST }, () => NOW).open(SID);
    expect(serverNow(SID, NOW)).toBe(NOW + 5_000);
    expect(serverNow(SID, NOW + 1_000)).toBe(NOW + 6_000);
    expect(serverNow(OTHER_SESSION, NOW)).toBe(NOW);
    expect(serverNow(null, NOW)).toBe(NOW);
  });

  it('a server clock behind the device gives a negative offset', () => {
    noteServerDate(SID, 'Tue, 22 Dec 2026 11:59:57 GMT', NOW);
    expect(serverNow(SID, NOW)).toBe(NOW - 3_000);
  });

  it('no Date header, or one that does not parse: the device clock, and any older offset is dropped', async () => {
    noteServerDate(SID, 'Tue, 22 Dec 2026 12:00:05 GMT', NOW);
    const POST = jest.fn().mockResolvedValueOnce(answer(null));
    await createIntroCalls({ POST }, () => NOW).open(SID);
    expect(serverNow(SID, NOW)).toBe(NOW);
    noteServerDate(SID, 'Tue, 22 Dec 2026 12:00:05 GMT', NOW);
    noteServerDate(SID, 'not a date', NOW);
    expect(serverNow(SID, NOW)).toBe(NOW);
    // A client without the response at all (as in the other tests here).
    await createIntroCalls({ POST: jest.fn().mockResolvedValue({ data: sessionFixture() }) }).open(
      SID,
    );
    expect(serverNow(SID, NOW)).toBe(NOW);
  });

  const problem = (reason: string) =>
    new AppError({
      reason,
      status: 409,
      requestId: 'req-1',
      retry: 'backoff',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: null,
    });

  it('409 intro_not_ended is sent again twice, NOT_ENDED_WAIT_MS apart, then succeeds', async () => {
    const send = jest
      .fn()
      .mockRejectedValueOnce(problem('intro_not_ended'))
      .mockRejectedValueOnce(problem('intro_not_ended'))
      .mockResolvedValueOnce('kept');
    const wait = jest.fn(async () => {});
    await expect(untilIntroEnded(send, wait)).resolves.toBe('kept');
    expect(send).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[NOT_ENDED_WAIT_MS], [NOT_ENDED_WAIT_MS]]);
  });

  it('a third intro_not_ended goes to the screen; other errors are not sent again', async () => {
    const notEnded = jest.fn().mockRejectedValue(problem('intro_not_ended'));
    const wait = jest.fn(async () => {});
    await expect(untilIntroEnded(notEnded, wait)).rejects.toMatchObject({
      reason: 'intro_not_ended',
    });
    expect(notEnded).toHaveBeenCalledTimes(3);
    const decided = jest.fn().mockRejectedValue(problem('already_decided'));
    await expect(untilIntroEnded(decided, wait)).rejects.toMatchObject({
      reason: 'already_decided',
    });
    expect(decided).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it('waits on the clock it is given: nothing is sent again before 1.5 s (fake timers)', async () => {
    jest.useFakeTimers();
    try {
      const send = jest
        .fn()
        .mockRejectedValueOnce(problem('intro_not_ended'))
        .mockResolvedValueOnce('kept');
      const result = untilIntroEnded(send);
      await jest.advanceTimersByTimeAsync(NOT_ENDED_WAIT_MS - 1);
      expect(send).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toBe('kept');
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
