import { act, renderHook } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';
import { voiceCapMs } from './prompts';
import { useVoiceRecorder } from './voice-recorder';

// PM8's recorder (P-0800) over a stand-in expo-audio: the rules are what is under test.
const mockRecorder = {
  uri: 'file:///answer.m4a' as string | null,
  prepareToRecordAsync: jest.fn(async () => undefined),
  record: jest.fn(),
  stop: jest.fn(async () => undefined),
  getStatus: jest.fn(() => ({ durationMillis: 7_400 })),
};
let mockDuration = 0;
const mockPermission = jest.fn(async () => ({ granted: true }));
// What the system answered so far (P-1192): asked already unless a test says otherwise.
const mockCurrent = jest.fn(async () => ({ granted: false, status: 'denied' }));
const mockMode = jest.fn(async (_mode: unknown) => undefined);
jest.mock('expo-audio', () => ({
  RecordingPresets: { HIGH_QUALITY: {} },
  PermissionStatus: { UNDETERMINED: 'undetermined', GRANTED: 'granted', DENIED: 'denied' },
  getRecordingPermissionsAsync: () => mockCurrent(),
  requestRecordingPermissionsAsync: () => mockPermission(),
  setAudioModeAsync: (mode: unknown) => mockMode(mode),
  useAudioRecorder: () => mockRecorder,
  useAudioRecorderState: () => ({ durationMillis: mockDuration, isRecording: false }),
}));

let appStateListener: ((state: AppStateStatus) => void) | null = null;
beforeEach(() => {
  jest.clearAllMocks();
  mockDuration = 0;
  mockRecorder.uri = 'file:///answer.m4a';
  mockPermission.mockResolvedValue({ granted: true });
  mockCurrent.mockResolvedValue({ granted: false, status: 'denied' });
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    appStateListener = listener as (state: AppStateStatus) => void;
    return { remove: jest.fn() } as never;
  });
});

test('the cap: the configured seconds, never past 20 s', () => {
  expect(voiceCapMs(15)).toBe(15_000);
  expect(voiceCapMs(45)).toBe(20_000);
  expect(voiceCapMs(0)).toBe(1_000);
});

test('no permission: nothing records, and it says so', async () => {
  mockPermission.mockResolvedValue({ granted: false });
  const { result } = await renderHook(() => useVoiceRecorder(20_000));
  await act(() => result.current.start());
  expect(result.current.phase).toBe('denied');
  expect(mockRecorder.record).not.toHaveBeenCalled();
});

test('recording: allowed for the session, capped natively; Stop keeps the take, within the cap', async () => {
  const { result } = await renderHook(() => useVoiceRecorder(20_000));
  await act(() => result.current.start());
  expect(mockMode).toHaveBeenCalledWith({ allowsRecording: true, playsInSilentMode: true });
  expect(mockRecorder.record).toHaveBeenCalledWith({ forDuration: 20 });
  expect(result.current.phase).toBe('recording');
  await act(() => result.current.stop());
  expect(mockRecorder.stop).toHaveBeenCalled();
  expect(mockMode).toHaveBeenLastCalledWith({ allowsRecording: false });
  expect(result.current.phase).toBe('recorded');
  expect(result.current.recording).toEqual({ uri: 'file:///answer.m4a', durationMs: 7_400 });
});

test('leaving the foreground stops a recording', async () => {
  const { result } = await renderHook(() => useVoiceRecorder(20_000));
  await act(() => result.current.start());
  await act(async () => appStateListener?.('background'));
  expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
  expect(result.current.phase).toBe('recorded');
});

test('at the cap it stops on its own', async () => {
  const { result, rerender } = await renderHook(() => useVoiceRecorder(10_000));
  await act(() => result.current.start());
  mockDuration = 10_000;
  await act(async () => rerender(undefined));
  expect(mockRecorder.stop).toHaveBeenCalled();
});

// P-1192 (TRX-966, store S17): the system prompt never comes first.
test('never asked: Record shows the primer and does not ask the system', async () => {
  mockCurrent.mockResolvedValue({ granted: false, status: 'undetermined' });
  const { result } = await renderHook(() => useVoiceRecorder(20_000));
  await act(() => result.current.start());
  expect(result.current.phase).toBe('primer');
  expect(mockPermission).not.toHaveBeenCalled();
  expect(mockRecorder.record).not.toHaveBeenCalled();
});

test("the primer's Allow asks the system, then records", async () => {
  mockCurrent.mockResolvedValue({ granted: false, status: 'undetermined' });
  const { result } = await renderHook(() => useVoiceRecorder(20_000));
  await act(() => result.current.start());
  await act(() => result.current.allow());
  expect(mockPermission).toHaveBeenCalledTimes(1);
  expect(mockRecorder.record).toHaveBeenCalledWith({ forDuration: 20 });
  expect(result.current.phase).toBe('recording');
});

test("the primer's Allow, refused by the system: denied, nothing records", async () => {
  mockCurrent.mockResolvedValue({ granted: false, status: 'undetermined' });
  mockPermission.mockResolvedValue({ granted: false });
  const { result } = await renderHook(() => useVoiceRecorder(20_000));
  await act(() => result.current.start());
  await act(() => result.current.allow());
  expect(result.current.phase).toBe('denied');
  expect(mockRecorder.record).not.toHaveBeenCalled();
});

test("the primer's Not now goes back to Record without asking", async () => {
  mockCurrent.mockResolvedValue({ granted: false, status: 'undetermined' });
  const { result } = await renderHook(() => useVoiceRecorder(20_000));
  await act(() => result.current.start());
  await act(async () => result.current.notNow());
  expect(result.current.phase).toBe('idle');
  expect(mockPermission).not.toHaveBeenCalled();
});

test('already allowed: Record records with no primer', async () => {
  mockCurrent.mockResolvedValue({ granted: true, status: 'granted' });
  const { result } = await renderHook(() => useVoiceRecorder(20_000));
  await act(() => result.current.start());
  expect(result.current.phase).toBe('recording');
});
