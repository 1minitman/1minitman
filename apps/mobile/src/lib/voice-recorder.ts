import {
  getRecordingPermissionsAsync,
  PermissionStatus,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

/**
 * PM8's voice answer recorder (P-0800, TRX-575). Rules (coordinator, 21 Dec 2026): the microphone
 * is used only while the member records, with a visible recording state (the screen shows the
 * timer and Stop while `phase` is `recording`); recording stops when the app leaves the foreground;
 * and it stops at the cap, `intro.voice_max_seconds` (the server's own limit for voice prompts, at
 * most the schema's 20 s). AAC in MPEG-4 (`audio/mp4`), one of `media.upload.mime_types`' types.
 *
 * P-1192 (TRX-966, store S17): the system prompt never comes first. While the member has not been
 * asked, Record shows a primer (`primer`) that says when the microphone is used; its Allow asks
 * the system, and Not now goes back to `idle` without asking. Once asked, Record asks directly
 * (a refusal is `denied`, where the screens link to Settings).
 */

export type RecorderPhase = 'idle' | 'primer' | 'denied' | 'recording' | 'recorded';

export interface Recording {
  uri: string;
  durationMs: number;
}

export const useVoiceRecorder = (capMs: number) => {
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const state = useAudioRecorderState(recorder, 250);
  const [phase, setPhase] = useState<RecorderPhase>('idle');
  const [recording, setRecording] = useState<Recording | null>(null);
  const stopping = useRef(false);

  const stop = useCallback(async () => {
    if (stopping.current) return;
    stopping.current = true;
    try {
      const elapsed = recorder.getStatus().durationMillis;
      await recorder.stop();
      await setAudioModeAsync({ allowsRecording: false });
      const uri = recorder.uri;
      if (uri) {
        setRecording({ uri, durationMs: Math.min(capMs, Math.round(elapsed)) });
        setPhase('recorded');
      } else {
        setPhase('idle');
      }
    } finally {
      stopping.current = false;
    }
  }, [recorder, capMs]);

  const record = useCallback(async () => {
    const permission = await requestRecordingPermissionsAsync();
    if (!permission.granted) {
      setPhase('denied');
      return;
    }
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    await recorder.prepareToRecordAsync();
    setRecording(null);
    recorder.record({ forDuration: capMs / 1000 });
    setPhase('recording');
  }, [recorder, capMs]);

  /** Record: the primer first while the system has never asked, otherwise straight on. */
  const start = useCallback(async () => {
    const current = await getRecordingPermissionsAsync();
    if (!current.granted && current.status === PermissionStatus.UNDETERMINED) {
      setPhase('primer');
      return;
    }
    await record();
  }, [record]);

  /** The primer's Not now: back to Record, and the system is not asked. */
  const notNow = useCallback(() => setPhase('idle'), []);

  // At the cap, stop (the native side stops too; this records the result).
  useEffect(() => {
    if (phase === 'recording' && state.durationMillis >= capMs) void stop();
  }, [phase, state.durationMillis, capMs, stop]);

  // Never record in the background: leaving the foreground stops it.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active' && phase === 'recording') void stop();
    });
    return () => subscription.remove();
  }, [phase, stop]);

  const discard = useCallback(() => {
    setRecording(null);
    setPhase('idle');
  }, []);

  return {
    phase,
    recording,
    elapsedMs: phase === 'recording' ? Math.min(capMs, state.durationMillis) : 0,
    start,
    allow: record,
    notNow,
    stop,
    discard,
  };
};
