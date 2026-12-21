import {
  createPromptCalls,
  promptsFor,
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
