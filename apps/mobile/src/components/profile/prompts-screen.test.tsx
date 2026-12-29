import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import Prompts from '@/app/profile/prompts';
import { useNetworkStore } from '@/lib/network';
import { promptCalls, type PromptAnswer } from '@/lib/prompts';
import { refused } from '@/components/sign-up/test-errors';
import type { AppError } from '@/lib/errors';

// PM8 (P-0799) with mocked calls. Synthetic data only.
const mockRouter = { back: jest.fn(), push: jest.fn(), replace: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/haptics', () => ({ useHaptic: () => () => undefined }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
// P-1190: the saved voice answer's player.
const mockPlayer = { play: jest.fn(), pause: jest.fn(), seekTo: jest.fn(async () => {}) };
const mockAudioSources: unknown[] = [];
let mockPlaying = false;
jest.mock('expo-audio', () => ({
  useAudioPlayer: (source: unknown) => {
    mockAudioSources.push(source);
    return mockPlayer;
  },
  useAudioPlayerStatus: () => ({ playing: mockPlaying }),
}));
// The voice answer has its own test (P-0800): here, what PM8 hands it.
let mockVoiceProps: Record<string, unknown> | null = null;
jest.mock('@/components/profile/voice-answer', () => ({
  VoiceAnswer: (props: Record<string, unknown>) => {
    mockVoiceProps = props;
    return null;
  },
}));
jest.mock('@/lib/prompts', () => ({
  ...jest.requireActual('@/lib/prompts'),
  promptCalls: {
    catalogue: jest.fn(),
    mine: jest.fn(),
    answerText: jest.fn(),
    remove: jest.fn(),
    restore: jest.fn(),
  },
}));

const calls = jest.mocked(promptCalls);
const CATALOGUE = [
  {
    id: 1,
    key: 'green_flag',
    text_key: 'prompt.green_flag',
    allows_text: true,
    allows_voice: true,
    sort: 1,
  },
  {
    id: 2,
    key: 'get_along_if',
    text_key: 'prompt.get_along_if',
    allows_text: true,
    allows_voice: true,
    sort: 2,
  },
  {
    id: 3,
    key: 'most_lagos_habit',
    text_key: 'prompt.most_lagos_habit',
    allows_text: true,
    allows_voice: false,
    sort: 3,
  },
];
const ANSWER = (over: Partial<PromptAnswer> = {}): PromptAnswer => ({
  position: 1,
  prompt_id: 1,
  kind: 'text',
  text: 'Kindness to waiters',
  media_id: null,
  voice_duration_ms: null,
  voice_url: null,
  voice_url_expires_at: null,
  moderation_status: 'approved',
  updated_at: '2026-12-21T12:00:00.000Z',
  ...over,
});
const mine = (items: PromptAnswer[]) => ({
  items,
  answered: items.length,
  voice: items.filter((item) => item.kind === 'voice').length,
});

const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <Prompts />
    </QueryClientProvider>,
  );
  await screen.findByTestId('pm8.slot.1');
};
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));
const later = () => new Date(Date.now() + 60_000).toISOString();

beforeEach(() => {
  jest.clearAllMocks();
  for (const fn of Object.values(calls)) fn.mockReset();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  calls.catalogue.mockResolvedValue(CATALOGUE);
  calls.mine.mockResolvedValue(mine([ANSWER()]));
});

test('three slots: the answered one with its prompt; the others to answer', async () => {
  await show();
  expect(screen.getByText('A green flag I look for…')).toBeOnTheScreen();
  expect(screen.getByTestId('pm8.answer.1')).toHaveTextContent('Kindness to waiters');
  expect(screen.getByTestId('pm8.add.2')).toBeOnTheScreen();
  expect(screen.getByTestId('pm8.add.3')).toBeOnTheScreen();
});

test('answering a slot: a prompt not used elsewhere, then a trimmed text of at most 150', async () => {
  calls.answerText.mockResolvedValue(ANSWER({ position: 2, prompt_id: 2 }));
  await show();
  await press('pm8.add.2');
  // The prompt used in slot 1 is not offered again.
  expect(screen.queryByTestId('pm8.prompt.green_flag')).toBeNull();
  expect(screen.getByTestId('pm8.save').props.accessibilityState?.disabled).toBe(true);
  await press('pm8.prompt.get_along_if');
  await act(async () => fireEvent.changeText(screen.getByTestId('pm8.text'), 'x'.repeat(151)));
  expect(screen.getByTestId('pm8.save').props.accessibilityState?.disabled).toBe(true);
  await act(async () =>
    fireEvent.changeText(screen.getByTestId('pm8.text'), '  We both hate lateness  '),
  );
  await press('pm8.save');
  expect(calls.answerText).toHaveBeenCalledWith(2, 2, '  We both hate lateness  ');
  expect(screen.queryByTestId('pm8.editor')).toBeNull();
});

test('a 422 on the answer shows on its field, and editing the text clears it (P-1012)', async () => {
  calls.answerText.mockRejectedValue(
    refused('validation', {
      fields: [{ path: 'text', code: 'contact_details', message: 'x' }] as AppError['fields'],
    }),
  );
  await show();
  await press('pm8.add.2');
  await press('pm8.prompt.get_along_if');
  await act(async () => fireEvent.changeText(screen.getByTestId('pm8.text'), 'Call 0800'));
  await press('pm8.save');
  expect(screen.getByTestId('pm8.text.error')).toBeOnTheScreen();
  await act(async () => fireEvent.changeText(screen.getByTestId('pm8.text'), 'Kindness'));
  expect(screen.queryByTestId('pm8.text.error')).toBeNull();
});

test('edit keeps the prompt and the text; remove offers Undo, which restores', async () => {
  calls.remove.mockResolvedValue({ undo_until: later() });
  calls.restore.mockResolvedValue(ANSWER());
  await show();
  await press('pm8.edit.1');
  expect(screen.getByTestId('pm8.text').props.value).toBe('Kindness to waiters');
  await press('pm8.cancel');
  await press('pm8.remove.1');
  expect(calls.remove).toHaveBeenCalledWith(1);
  expect(screen.getByTestId('pm8.toast.message')).toHaveTextContent('Prompt removed');
  await press('pm8.toast.undo');
  expect(calls.restore).toHaveBeenCalledWith(1);
  expect(screen.queryByTestId('pm8.toast')).toBeNull();
});

test('moderation: pending is being checked, rejected says so; a voice answer shows its length', async () => {
  calls.mine.mockResolvedValue(
    mine([
      ANSWER({ moderation_status: 'pending' }),
      ANSWER({ position: 2, prompt_id: 2, moderation_status: 'rejected' }),
      ANSWER({
        position: 3,
        prompt_id: 2,
        kind: 'voice',
        text: null,
        media_id: '0190f0f0-0000-7000-8000-0000000000v1',
        voice_duration_ms: 12_400,
      }),
    ]),
  );
  await show();
  expect(screen.getByTestId('pm8.pending.1')).toHaveTextContent(/Being checked/);
  expect(screen.getByTestId('pm8.rejected.2')).toHaveTextContent(/review removed/);
  expect(screen.getByTestId('pm8.answer.3')).toHaveTextContent('Voice answer · 12 s');
  // Voice answers are not edited as text (recording is P-0800).
  expect(screen.queryByTestId('pm8.edit.3')).toBeNull();
  // No signed URL: nothing to play.
  expect(screen.queryByTestId('pm8.play.3')).toBeNull();
});

test('P-1190: a saved voice answer plays back from its signed URL, never by itself', async () => {
  mockPlaying = false;
  mockAudioSources.length = 0;
  calls.mine.mockResolvedValue(
    mine([
      ANSWER({
        position: 3,
        prompt_id: 2,
        kind: 'voice',
        text: null,
        media_id: '0190f0f0-0000-7000-8000-0000000000v1',
        voice_duration_ms: 12_400,
        voice_url: 'https://media.example.test/v1.m4a',
      }),
    ]),
  );
  await show();
  expect(mockAudioSources).toContain('https://media.example.test/v1.m4a');
  expect(mockPlayer.play).not.toHaveBeenCalled();
  const play = screen.getByTestId('pm8.play.3');
  expect(play).toHaveTextContent('Play');
  await fireEvent.press(play);
  expect(mockPlayer.seekTo).toHaveBeenCalledWith(0);
  expect(mockPlayer.play).toHaveBeenCalled();
});

test('offline: readable, the buttons are off', async () => {
  useNetworkStore.setState({ online: false });
  await show();
  expect(screen.getByTestId('pm8.offline')).toBeOnTheScreen();
  expect(screen.getByTestId('pm8.add.2').props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByTestId('pm8.remove.1').props.accessibilityState?.disabled).toBe(true);
});

test('Record: only prompts that take voice; the voice answer gets the slot, prompt and config cap (P-0800)', async () => {
  const { useConfigStore } = jest.requireActual<{
    useConfigStore: { setState: (s: unknown) => void };
  }>('@/lib/config');
  const { CONFIG } = jest.requireActual<{ CONFIG: (over: unknown) => unknown }>(
    '@/lib/config.test-support',
  );
  useConfigStore.setState({ config: CONFIG({ config: { 'intro.voice_max_seconds': 15 } }) });
  calls.mine.mockResolvedValue(mine([]));
  try {
    await show();
    await press('pm8.add.1');
    await press('pm8.mode.voice');
    expect(screen.queryByTestId('pm8.prompt.most_lagos_habit')).toBeNull();
    expect(screen.queryByTestId('pm8.save')).toBeNull();
    await press('pm8.prompt.green_flag');
    expect(mockVoiceProps).toMatchObject({ position: 1, promptId: 1, capMs: 15_000, online: true });
    await press('pm8.mode.text');
    expect(screen.getByTestId('pm8.prompt.most_lagos_habit')).toBeOnTheScreen();
  } finally {
    useConfigStore.setState({ config: null });
  }
});
