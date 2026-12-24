import {
  createPromptCalls,
  promptsFor,
  saveVoiceAnswer,
  textLength,
  type Prompt,
  type PromptAnswer,
} from './prompts';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// PM8's calls (P-0799), against a mocked HTTP layer. Synthetic data.
const prompt = (id: number, key: string, over: Partial<Prompt> = {}): Prompt => ({
  id,
  key,
  text_key: `prompt.${key}`,
  allows_text: true,
  allows_voice: true,
  sort: id,
  ...over,
});
const answer = (position: number, promptId: number): PromptAnswer => ({
  position,
  prompt_id: promptId,
  kind: 'text',
  text: 'Jollof debates',
  media_id: null,
  voice_duration_ms: null,
  voice_url: null,
  voice_url_expires_at: null,
  moderation_status: 'pending',
  updated_at: '2026-12-21T12:00:00.000Z',
});

test('the catalogue in order; a text answer trimmed into its slot; remove and restore by slot', async () => {
  const client = {
    GET: jest.fn(async () => ({ data: { items: [prompt(2, 'b'), prompt(1, 'a')] } })),
    PUT: jest.fn(async () => ({ data: answer(2, 1) })),
    POST: jest.fn(async () => ({ data: answer(2, 1) })),
    DELETE: jest.fn(async () => ({ data: { undo_until: '2026-12-21T12:00:10.000Z' } })),
  };
  const calls = createPromptCalls(client);
  expect((await calls.catalogue()).map((p) => p.key)).toEqual(['a', 'b']);
  await calls.answerText(2, 1, '  Jollof debates  ');
  expect(client.PUT).toHaveBeenCalledWith('/v1/me/prompts/{position}', {
    params: { path: { position: '2' } },
    body: { prompt_id: 1, kind: 'text', text: 'Jollof debates' },
  });
  await expect(calls.remove(2)).resolves.toEqual({ undo_until: '2026-12-21T12:00:10.000Z' });
  expect(client.DELETE).toHaveBeenCalledWith('/v1/me/prompts/{position}', {
    params: { path: { position: '2' } },
  });
  await calls.restore(2);
  expect(client.POST).toHaveBeenCalledWith('/v1/me/prompts/{position}/restore', {
    params: { path: { position: '2' } },
  });
});

test('a slot offers text prompts not answered in another slot (its own stays)', () => {
  const catalogue = [
    prompt(1, 'a'),
    prompt(2, 'b'),
    prompt(3, 'voice_only', { allows_text: false }),
  ];
  const answers = [answer(1, 1), answer(2, 2)];
  expect(promptsFor(catalogue, answers, 3).map((p) => p.key)).toEqual([]);
  expect(promptsFor(catalogue, answers, 2).map((p) => p.key)).toEqual(['b']);
  expect(promptsFor(catalogue, [], 1).map((p) => p.key)).toEqual(['a', 'b']);
});

test('the length is counted in code points, trimmed', () => {
  expect(textLength('  🙂🙂  ')).toBe(2);
});

describe('voice answers (P-0800)', () => {
  const notReady = Object.assign(new Error('not ready'), { reason: 'media_not_ready' });
  const MEDIA = '0190f0f0-0000-7000-8000-0000000000v1';

  test('a voice answer names the upload; prompts offered for voice allow voice', async () => {
    const client = {
      GET: jest.fn(),
      PUT: jest.fn(async () => ({ data: answer(1, 1) })),
      POST: jest.fn(),
      DELETE: jest.fn(),
    };
    await createPromptCalls(client).answerVoice(1, 1, MEDIA);
    expect(client.PUT).toHaveBeenCalledWith('/v1/me/prompts/{position}', {
      params: { path: { position: '1' } },
      body: { prompt_id: 1, kind: 'voice', media_id: MEDIA },
    });
    const catalogue = [prompt(1, 'a', { allows_voice: false }), prompt(2, 'b')];
    expect(promptsFor(catalogue, [], 1, 'voice').map((p) => p.key)).toEqual(['b']);
  });

  test('still processing: tried again after 2, 4 and 8 s with the same upload, then given up', async () => {
    const sleep = jest.fn(async () => undefined);
    const ok = { answerVoice: jest.fn() };
    ok.answerVoice.mockRejectedValueOnce(notReady).mockResolvedValueOnce(answer(1, 1));
    await saveVoiceAnswer(1, 1, MEDIA, ok, sleep);
    expect(ok.answerVoice).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls).toEqual([[2000]]);
    const never = { answerVoice: jest.fn().mockRejectedValue(notReady) };
    await expect(saveVoiceAnswer(1, 1, MEDIA, never, sleep)).rejects.toBe(notReady);
    expect(never.answerVoice).toHaveBeenCalledTimes(4);
    const other = { answerVoice: jest.fn().mockRejectedValue(new Error('refused')) };
    await expect(saveVoiceAnswer(1, 1, MEDIA, other, sleep)).rejects.toThrow('refused');
    expect(other.answerVoice).toHaveBeenCalledTimes(1);
  });
});
