import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Linking } from 'react-native';
import { VoicePlayer, VoiceRecorder, clockMs } from '@/components/chat/voice-note';
import { useConfigStore } from '@/lib/config';
import { uploadMedia } from '@/lib/media-upload';

// P-0863: the voice note's recorder and player against a stand-in recorder, player and upload.
const mockRecorder = {
  phase: 'idle' as 'idle' | 'primer' | 'denied' | 'recording' | 'recorded',
  recording: null as { uri: string; durationMs: number } | null,
  elapsedMs: 0,
  start: jest.fn(),
  allow: jest.fn(),
  notNow: jest.fn(),
  stop: jest.fn(),
  discard: jest.fn(),
};
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/voice-recorder', () => ({ useVoiceRecorder: () => mockRecorder }));
const mockPlayer = { play: jest.fn(), pause: jest.fn(), seekTo: jest.fn(async () => {}) };
const mockStatus = { playing: false };
jest.mock('expo-audio', () => ({
  useAudioPlayer: () => mockPlayer,
  useAudioPlayerStatus: () => mockStatus,
}));
jest.mock('@/lib/media-upload', () => ({
  ...jest.requireActual('@/lib/media-upload'),
  uploadMedia: jest.fn(),
}));
jest.mock('@/lib/media-upload-ports', () => ({ uploadPorts: {} }));

const upload = jest.mocked(uploadMedia);
const LIMITS = {
  'media.upload.mime_types': {
    photo: ['image/jpeg'],
    clip: ['video/mp4'],
    chat_voice: ['audio/mp4'],
  },
  'media.upload.max_bytes': { photo: 1, clip: 1, chat_voice: 2_097_152 },
};
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const show = async (ui: ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};
const onUploaded = jest.fn();
const onCancel = jest.fn();
const recorder = (online = true) => (
  <VoiceRecorder
    kind="chat_voice"
    capMs={60_000}
    online={online}
    testID="v"
    onUploaded={onUploaded}
    onCancel={onCancel}
  />
);

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockRecorder, { phase: 'idle', recording: null, elapsedMs: 0 });
  mockStatus.playing = false;
  useConfigStore.setState({ config: { config: LIMITS } as never });
});

describe('the voice recorder', () => {
  it('idle: Record (off offline) or Type instead', async () => {
    await show(recorder());
    await fireEvent.press(screen.getByTestId('v.record'));
    expect(mockRecorder.start).toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('v.type'));
    expect(onCancel).toHaveBeenCalled();
    await screen.unmount();
    await show(recorder(false));
    expect(screen.getByTestId('v.record')).toBeDisabled();
  });

  it('recording is visible: the time against the cap, and Stop', async () => {
    Object.assign(mockRecorder, { phase: 'recording', elapsedMs: 5_200 });
    await show(recorder());
    expect(screen.getByTestId('v.recording')).toHaveTextContent('Recording 0:06 of 1:00');
    await fireEvent.press(screen.getByTestId('v.stop'));
    expect(mockRecorder.stop).toHaveBeenCalled();
  });

  it('without the microphone it says so and offers text', async () => {
    mockRecorder.phase = 'denied';
    await show(recorder());
    expect(screen.getByTestId('v.denied')).toHaveTextContent(/Allow the microphone/);
    await fireEvent.press(screen.getByTestId('v.type'));
    expect(onCancel).toHaveBeenCalled();
  });

  // P-1192 (TRX-966, store S17).
  it('without the microphone, Open Settings opens the app’s page; a failure changes nothing', async () => {
    mockRecorder.phase = 'denied';
    const settings = jest
      .spyOn(Linking, 'openSettings')
      .mockRejectedValue(new Error('no settings'));
    await show(recorder());
    await fireEvent.press(screen.getByRole('button', { name: 'Open Settings' }));
    expect(settings).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('v.denied')).toBeOnTheScreen();
  });

  it('never asked: the primer, whose Allow asks and Not now goes back', async () => {
    mockRecorder.phase = 'primer';
    await show(recorder());
    expect(screen.getByTestId('v.primer.body')).toHaveTextContent(
      /uses the microphone only while you record/,
    );
    expect(screen.queryByTestId('v.record')).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Allow microphone' }));
    expect(mockRecorder.allow).toHaveBeenCalledTimes(1);
    expect(mockRecorder.notNow).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: 'Not now' }));
    expect(mockRecorder.notNow).toHaveBeenCalledTimes(1);
  });

  it('recorded: play it back, record again, or send: uploaded as recorded, then handed on', async () => {
    Object.assign(mockRecorder, {
      phase: 'recorded',
      recording: { uri: 'file:///n.m4a', durationMs: 7_000 },
    });
    upload.mockResolvedValue({ phase: 'done', asset: { media_id: 'v1' } } as never);
    await show(recorder());
    expect(screen.getByTestId('v.recorded')).toHaveTextContent('Voice note, 0:07');
    await fireEvent.press(screen.getByTestId('v.preview'));
    expect(mockPlayer.seekTo).toHaveBeenCalledWith(0);
    expect(mockPlayer.play).toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('v.use'));
    await flush();
    expect(upload).toHaveBeenCalledWith(
      { uri: 'file:///n.m4a', kind: 'chat_voice', mimeType: 'audio/mp4', durationMs: 7_000 },
      expect.objectContaining({ maxBytes: expect.objectContaining({ chat_voice: 2_097_152 }) }),
      expect.anything(),
      expect.any(Function),
      undefined,
      expect.any(AbortSignal),
    );
    expect(onUploaded).toHaveBeenCalledWith('v1', 7_000);
    expect(mockRecorder.discard).toHaveBeenCalled();
  });

  it('P-1185: Cancel stops an upload under way, clears its row, and hands nothing on', async () => {
    Object.assign(mockRecorder, {
      phase: 'recorded',
      recording: { uri: 'file:///n.m4a', durationMs: 7_000 },
    });
    let signal: AbortSignal | undefined;
    upload.mockImplementation(
      (_file, _limits, _ports, onState, _plan, given) =>
        new Promise((resolve) => {
          signal = given;
          onState?.({ phase: 'uploading', progress: 0.5 });
          given?.addEventListener('abort', () => resolve({ phase: 'failed', error: {} } as never));
        }),
    );
    await show(recorder());
    await fireEvent.press(screen.getByTestId('v.use'));
    await flush();
    await fireEvent.press(screen.getByTestId('pm1.upload.cancel'));
    await flush();
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByTestId('pm1.upload.uploading')).toBeNull();
    expect(screen.queryByTestId('pm1.upload.error')).toBeNull();
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it('a refused upload says why and hands nothing on', async () => {
    Object.assign(mockRecorder, {
      phase: 'recorded',
      recording: { uri: 'file:///n.m4a', durationMs: 7_000 },
    });
    upload.mockImplementation(async (_file, _limits, _ports, onState) => {
      const refused = {
        phase: 'refused' as const,
        refusal: { reason: 'too_large' as const, limit: 2_000_000 },
      };
      onState?.(refused);
      return refused;
    });
    await show(recorder());
    await fireEvent.press(screen.getByTestId('v.use'));
    await flush();
    expect(screen.getByTestId('pm1.upload.refusal')).toBeOnTheScreen();
    expect(onUploaded).not.toHaveBeenCalled();
  });

  it('record again throws the note away; offline it cannot be sent', async () => {
    Object.assign(mockRecorder, {
      phase: 'recorded',
      recording: { uri: 'file:///n.m4a', durationMs: 7_000 },
    });
    await show(recorder(false));
    expect(screen.getByTestId('v.use')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('v.again'));
    expect(mockRecorder.discard).toHaveBeenCalled();
  });
});

describe('the voice player', () => {
  it('plays from the start on press, Stop while playing, its length when known', async () => {
    await show(
      <VoicePlayer
        url="https://m.example.test/n.m4a"
        durationMs={4_200}
        label="Amaka's voice note"
        testID="p"
      />,
    );
    expect(screen.getByTestId('p')).toHaveTextContent(/Voice note, 0:05/);
    const play = screen.getByTestId('p.play');
    expect(play.props.accessibilityLabel).toBe("Play Amaka's voice note");
    expect(mockPlayer.play).not.toHaveBeenCalled();
    await fireEvent.press(play);
    expect(mockPlayer.seekTo).toHaveBeenCalledWith(0);
    expect(mockPlayer.play).toHaveBeenCalledTimes(1);
    await screen.unmount();
    mockStatus.playing = true;
    await show(
      <VoicePlayer url="https://m.example.test/n.m4a" durationMs={null} label="x" testID="p" />,
    );
    expect(screen.getByTestId('p')).toHaveTextContent(/^Voice note/);
    await fireEvent.press(screen.getByTestId('p.play'));
    expect(mockPlayer.pause).toHaveBeenCalled();
  });

  it('with no address it says it is not available', async () => {
    await show(<VoicePlayer url={null} durationMs={null} label="x" testID="p" />);
    expect(screen.getByTestId('p.none')).toHaveTextContent('Voice note · not available');
  });

  it('clock rounds up', () => {
    expect(clockMs(200)).toBe('0:01');
    expect(clockMs(60_000)).toBe('1:00');
    expect(clockMs(61_001)).toBe('1:02');
  });
});
