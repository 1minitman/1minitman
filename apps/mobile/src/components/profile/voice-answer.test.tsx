import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Linking } from 'react-native';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { uploadMedia } from '@/lib/media-upload';
import { saveVoiceAnswer } from '@/lib/prompts';
import { useVoiceRecorder } from '@/lib/voice-recorder';
import { VoiceAnswer } from './voice-answer';

// PM8's voice answer (P-0800): the recorder and the upload are mocked; the screen's rules are under
// test (a visible recording state, upload as voice_prompt, then the slot's answer).
jest.mock('expo-audio', () => ({
  useAudioPlayer: () => ({ play: jest.fn(), seekTo: jest.fn(async () => undefined) }),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/media-upload-ports', () => ({ uploadPorts: {} }));
jest.mock('@/lib/voice-recorder', () => ({
  ...jest.requireActual('@/lib/voice-recorder'),
  useVoiceRecorder: jest.fn(),
}));
jest.mock('@/lib/media-upload', () => ({
  ...jest.requireActual('@/lib/media-upload'),
  uploadMedia: jest.fn(),
}));
jest.mock('@/lib/prompts', () => ({
  ...jest.requireActual('@/lib/prompts'),
  saveVoiceAnswer: jest.fn(),
}));

const recorder = jest.mocked(useVoiceRecorder);
const upload = jest.mocked(uploadMedia);
const save = jest.mocked(saveVoiceAnswer);
const MEDIA = '0190f0f0-0000-7000-8000-0000000000v1';
const controls = {
  start: jest.fn(),
  allow: jest.fn(),
  notNow: jest.fn(),
  stop: jest.fn(),
  discard: jest.fn(),
};
const as = (state: Partial<ReturnType<typeof useVoiceRecorder>>) =>
  recorder.mockReturnValue({
    phase: 'idle',
    recording: null,
    elapsedMs: 0,
    ...controls,
    ...state,
  } as ReturnType<typeof useVoiceRecorder>);

const show = async (onSaved = jest.fn(), online = true) => {
  await render(
    <VoiceAnswer position={2} promptId={7} capMs={20_000} online={online} onSaved={onSaved} />,
  );
  return onSaved;
};
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useConfigStore.setState({
    config: CONFIG({
      config: {
        'media.upload.mime_types': {
          photo: ['image/jpeg'],
          clip: ['video/mp4'],
          voice_prompt: ['audio/mp4'],
        },
        'media.upload.max_bytes': { photo: 10, clip: 10, voice_prompt: 2_097_152 },
      },
    }),
  });
});

test('before: the cap and Start; offline, Start is off', async () => {
  as({});
  await show();
  expect(screen.getByText('Up to 20 seconds. You can listen before you save.')).toBeOnTheScreen();
  await press('pm8.voice.record');
  expect(controls.start).toHaveBeenCalled();
  await screen.unmount();
  await show(jest.fn(), false);
  expect(screen.getByTestId('pm8.voice.record').props.accessibilityState?.disabled).toBe(true);
});

test('while recording: a visible state with the timer against the cap, and Stop', async () => {
  as({ phase: 'recording', elapsedMs: 7_900 });
  await show();
  expect(screen.getByTestId('pm8.voice.timer')).toHaveTextContent('Recording · 7 of 20 s');
  expect(screen.queryByTestId('pm8.voice.record')).toBeNull();
  await press('pm8.voice.stop');
  expect(controls.stop).toHaveBeenCalled();
});

test('recorded: saved as a voice_prompt upload, then the slot answer', async () => {
  as({ phase: 'recorded', recording: { uri: 'file:///answer.m4a', durationMs: 12_000 } });
  upload.mockResolvedValue({ phase: 'done', asset: { media_id: MEDIA } as never });
  save.mockResolvedValue({} as never);
  const onSaved = await show();
  expect(screen.getByText('Voice answer · 12 s')).toBeOnTheScreen();
  await press('pm8.voice.save');
  expect(upload).toHaveBeenCalledWith(
    { uri: 'file:///answer.m4a', kind: 'voice_prompt', mimeType: 'audio/mp4', durationMs: 12_000 },
    expect.objectContaining({
      mimeTypes: expect.objectContaining({ voice_prompt: ['audio/mp4'] }),
    }),
    {},
    expect.any(Function),
  );
  expect(save).toHaveBeenCalledWith(2, 7, MEDIA);
  expect(onSaved).toHaveBeenCalled();
});

test('a refused upload says why and saves nothing; Record again discards the take', async () => {
  as({ phase: 'recorded', recording: { uri: 'file:///answer.m4a', durationMs: 12_000 } });
  upload.mockResolvedValue({
    phase: 'refused',
    refusal: { reason: 'too_large', limit: 2_000_000 },
  });
  await show();
  await press('pm8.voice.save');
  expect(screen.getByTestId('pm8.voice.error')).toHaveTextContent(/too big/);
  expect(save).not.toHaveBeenCalled();
  await press('pm8.voice.again');
  expect(controls.discard).toHaveBeenCalled();
});

// P-1192 (TRX-966, store S17): before the system prompt, the primer.
test('never asked: the primer instead of Record; Allow asks, Not now goes back', async () => {
  as({ phase: 'primer' });
  await show();
  expect(screen.getByTestId('pm8.voice.primer.body')).toHaveTextContent(
    /uses the microphone only while you record/,
  );
  expect(screen.queryByTestId('pm8.voice.record')).toBeNull();
  await press('pm8.voice.primer.allow');
  expect(controls.allow).toHaveBeenCalledTimes(1);
  await press('pm8.voice.primer.notNow');
  expect(controls.notNow).toHaveBeenCalledTimes(1);
});

test('microphone access denied: it says so and opens Settings', async () => {
  as({ phase: 'denied' });
  const settings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
  await show();
  expect(screen.getByTestId('pm8.voice.denied')).toHaveTextContent(/Microphone access is off/);
  await press('pm8.voice.settings');
  expect(settings).toHaveBeenCalled();
});
