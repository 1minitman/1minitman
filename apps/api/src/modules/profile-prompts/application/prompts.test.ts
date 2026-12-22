import { describe, expect, test } from 'bun:test';
import { ProblemError } from '../../../platform/errors';
import type { AnswerRow, PromptRow, PromptStore, VoiceMedia } from './prompt-ports';
import { createPrompts } from './prompts';

// PM8's rules that the seeded catalogue cannot reach (MOD-04-API-03): a prompt that takes only one
// kind, a voice note over the configured length, and the profile-strength hook.

const ANSWER: AnswerRow = {
  position: 1,
  prompt_id: 1,
  kind: 'text',
  text: 'Hi',
  media_id: null,
  voice_duration_ms: null,
  voice_url: null,
  voice_url_expires_at: null,
  moderation_status: 'pending',
  updated_at: '2026-12-12T10:00:00.000Z',
};
const prompt = (over: Partial<PromptRow> = {}): PromptRow => ({
  id: 1,
  key: 'k',
  text_key: 'prompt.k',
  allows_text: true,
  allows_voice: true,
  sort: 1,
  ...over,
});

const service = (over: {
  prompt?: PromptRow | null;
  media?: VoiceMedia | null;
  voiceMax?: number;
  store?: Partial<PromptStore>;
}) => {
  const changed: string[] = [];
  const store: PromptStore = {
    catalogue: () => Promise.resolve([prompt()]),
    memberLocale: () => Promise.resolve('en'),
    prompt: () => Promise.resolve(over.prompt === undefined ? prompt() : over.prompt),
    voiceMedia: () =>
      Promise.resolve(
        over.media === undefined
          ? { kind: 'voice_prompt', status: 'active', duration_ms: 9000 }
          : over.media,
      ),
    answers: () => Promise.resolve([ANSWER]),
    put: () => Promise.resolve(ANSWER),
    remove: () => Promise.resolve('2026-12-12T10:00:10.000Z'),
    restore: () => Promise.resolve(ANSWER),
    ...over.store,
  };
  const prompts = createPrompts({
    store,
    abuse: { evaluate: () => Promise.resolve({ matches: [], blocked: false }) },
    undoSeconds: () => Promise.resolve(10),
    voiceMaxSeconds: () => Promise.resolve(over.voiceMax ?? 20),
    onProfileChanged: (id) => {
      changed.push(id);
      return Promise.resolve();
    },
  });
  return { prompts, changed };
};

const code = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    return error instanceof ProblemError
      ? [
          error.code,
          ...((error.details?.errors as { code: string }[] | undefined) ?? []).map((e) => e.code),
        ]
      : ['other'];
  }
  return ['none'];
};

describe('PM8 prompts: what the schema cannot see', () => {
  test('a prompt taking only voice refuses text, and one taking only text refuses voice', async () => {
    const voiceOnly = service({ prompt: prompt({ allows_text: false }) });
    expect(
      await code(voiceOnly.prompts.put('m', 1, { prompt_id: 1, kind: 'text', text: 'Hi' })),
    ).toEqual(['validation', 'not_allowed']);
    const textOnly = service({ prompt: prompt({ allows_voice: false }) });
    expect(
      await code(
        textOnly.prompts.put('m', 1, {
          prompt_id: 1,
          kind: 'voice',
          media_id: '00000000-0000-4000-8000-000000000001',
        }),
      ),
    ).toEqual(['validation', 'not_allowed']);
  });

  test('a voice note longer than intro.voice_max_seconds is refused; the schema caps it at 20 s', async () => {
    const short = service({ voiceMax: 5 });
    const body = {
      prompt_id: 1,
      kind: 'voice' as const,
      media_id: '00000000-0000-4000-8000-000000000001',
    };
    expect(await code(short.prompts.put('m', 1, body))).toEqual(['validation', 'too_long']);
    const capped = service({
      voiceMax: 60,
      media: { kind: 'voice_prompt', status: 'active', duration_ms: 21000 },
    });
    expect(await code(capped.prompts.put('m', 1, body))).toEqual(['validation', 'too_long']);
    const noLength = service({
      media: { kind: 'voice_prompt', status: 'active', duration_ms: null },
    });
    expect(await code(noLength.prompts.put('m', 1, body))).toEqual(['media_not_ready']);
  });

  test('profile strength is told of every change, and of no refusal', async () => {
    const { prompts, changed } = service({});
    await prompts.put('m1', 1, { prompt_id: 1, kind: 'text', text: 'Hi' });
    await prompts.remove('m1', 1);
    await prompts.restore('m1', 1);
    expect(changed).toEqual(['m1', 'm1', 'm1']);
    const refused = service({ store: { put: () => Promise.resolve('prompt_in_use' as const) } });
    expect(
      await code(refused.prompts.put('m2', 1, { prompt_id: 1, kind: 'text', text: 'Hi' })),
    ).toEqual(['prompt_already_used']);
    expect(refused.changed).toEqual([]);
  });

  test("restore names the clash: the answer's prompt is live elsewhere", async () => {
    const clash = service({ store: { restore: () => Promise.resolve('prompt_in_use' as const) } });
    expect(await code(clash.prompts.restore('m', 1))).toEqual(['prompt_already_used']);
    expect(clash.changed).toEqual([]);
  });

  test('without the hook (API-01 not wired yet) a change still succeeds', async () => {
    const prompts = createPrompts({
      store: {
        catalogue: () => Promise.resolve([]),
        memberLocale: () => Promise.resolve('en'),
        prompt: () => Promise.resolve(prompt()),
        voiceMedia: () => Promise.resolve(null),
        answers: () => Promise.resolve([]),
        put: () => Promise.resolve(ANSWER),
        remove: () => Promise.resolve(null),
        restore: () => Promise.resolve('none'),
      },
      abuse: { evaluate: () => Promise.resolve({ matches: [], blocked: false }) },
      undoSeconds: () => Promise.resolve(10),
      voiceMaxSeconds: () => Promise.resolve(20),
    });
    await expect(prompts.put('m', 1, { prompt_id: 1, kind: 'text', text: 'Hi' })).resolves.toEqual(
      ANSWER,
    );
    expect(await code(prompts.remove('m', 1))).toEqual(['not_found']);
    expect(await code(prompts.restore('m', 1))).toEqual(['not_found']);
    expect(await prompts.catalogue()).toEqual([]);
  });
});
