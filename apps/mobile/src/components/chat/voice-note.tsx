import { Button, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { useRef, useState } from 'react';
import { Linking, View } from 'react-native';
import { MicrophonePrimer } from '@/components/microphone-primer';
import { UploadStatus } from '@/components/profile/upload-status';
import { useConfigStore } from '@/lib/config';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { limitsFromConfig, uploadMedia, type UploadState } from '@/lib/media-upload';
import { uploadPorts } from '@/lib/media-upload-ports';
import { UPLOAD_LIMITS_KEY, fetchUploadLimits } from '@/lib/use-media-upload';
import { useVoiceRecorder } from '@/lib/voice-recorder';

/** "m:ss" for a length in ms (whole seconds, rounded up so a short note never reads 0:00). */
export const clockMs = (ms: number) => {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/**
 * A voice note's recorder (P-0863), for D9 (`chat_voice`, up to `chat.voice_max_seconds`) and MF2
 * (`voice_intro`, up to `intro.voice_max_seconds`), with PM8's rules: the microphone is used only
 * while recording, which is visible (the time and the cap, and Stop); it stops at the cap and when
 * the app leaves the foreground. Then the member plays it back, records again or uses it; using it
 * uploads it as recorded (AAC in MPEG-4) and hands the media id on. Without the microphone it says
 * so, and "Type instead" goes back to text. P-1192 (TRX-966): the microphone primer comes before
 * the system prompt, and a refusal links to this app's page in Settings.
 */
export const VoiceRecorder = ({
  kind,
  capMs,
  online,
  onUploaded,
  onCancel,
  testID,
}: {
  kind: 'chat_voice' | 'voice_intro';
  capMs: number;
  online: boolean;
  onUploaded: (mediaId: string, durationMs: number) => void;
  onCancel: () => void;
  testID: string;
}) => {
  const t = useTranslate();
  const queryClient = useQueryClient();
  const recorder = useVoiceRecorder(capMs);
  const player = useAudioPlayer(recorder.recording?.uri ?? null);
  const [upload, setUpload] = useState<UploadState | null>(null);
  // P-1185 (TRX-959): the upload under way, so Cancel can stop it.
  const running = useRef<AbortController | null>(null);
  const uploading =
    upload?.phase === 'preparing' || upload?.phase === 'uploading' || upload?.phase === 'finishing';

  const use = async () => {
    const recording = recorder.recording;
    if (!recording || uploading) return;
    setUpload({ phase: 'preparing' });
    const config = useConfigStore.getState().config;
    const limits = config
      ? limitsFromConfig(config.config)
      : await queryClient
          .fetchQuery({
            queryKey: UPLOAD_LIMITS_KEY,
            queryFn: fetchUploadLimits,
            staleTime: Infinity,
          })
          .catch(() => null);
    if (!limits) {
      setUpload({ phase: 'refused', refusal: { reason: 'unavailable' } });
      return;
    }
    const run = new AbortController();
    running.current = run;
    const last = await uploadMedia(
      { uri: recording.uri, kind, mimeType: 'audio/mp4', durationMs: recording.durationMs },
      limits,
      uploadPorts,
      setUpload,
      undefined,
      run.signal,
    );
    if (running.current === run) running.current = null;
    if (run.signal.aborted) return;
    if (last.phase === 'done') {
      setUpload(null);
      onUploaded(last.asset.media_id, recording.durationMs);
      recorder.discard();
    }
  };

  if (recorder.phase === 'primer') {
    return (
      <MicrophonePrimer
        testID={`${testID}.primer`}
        onAllow={() => void recorder.allow()}
        onNotNow={recorder.notNow}
      />
    );
  }
  if (recorder.phase === 'denied') {
    return (
      <View className="gap-2" testID={testID}>
        <Text testID={`${testID}.denied`}>{t('voice.denied')}</Text>
        <Button
          label={t('voice.openSettings')}
          testID={`${testID}.settings`}
          onPress={() => void Linking.openSettings().catch(() => undefined)}
        />
        <Button
          label={t('voice.typeInstead')}
          variant="secondary"
          testID={`${testID}.type`}
          onPress={onCancel}
        />
      </View>
    );
  }
  if (recorder.phase === 'recording') {
    return (
      <View className="gap-2" testID={testID}>
        <Text accessibilityLiveRegion="polite" testID={`${testID}.recording`}>
          {fillMessage(t('voice.recording'), {
            time: clockMs(recorder.elapsedMs),
            cap: clockMs(capMs),
          })}
        </Text>
        <Button
          label={t('voice.stop')}
          testID={`${testID}.stop`}
          onPress={() => void recorder.stop()}
        />
      </View>
    );
  }
  if (recorder.phase === 'recorded' && recorder.recording) {
    return (
      <View className="gap-2" testID={testID}>
        <Text testID={`${testID}.recorded`}>
          {fillMessage(t('voice.recorded'), { time: clockMs(recorder.recording.durationMs) })}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          <Button
            label={t('voice.play')}
            variant="secondary"
            testID={`${testID}.preview`}
            disabled={uploading}
            onPress={() => {
              void player.seekTo(0);
              player.play();
            }}
          />
          <Button
            label={t('voice.again')}
            variant="secondary"
            testID={`${testID}.again`}
            disabled={uploading}
            onPress={() => {
              setUpload(null);
              recorder.discard();
            }}
          />
          <Button
            label={t('voice.use')}
            testID={`${testID}.use`}
            disabled={uploading || !online}
            onPress={() => void use()}
          />
        </View>
        {upload ? (
          <UploadStatus
            state={upload}
            onDismiss={() => setUpload(null)}
            onCancel={() => {
              running.current?.abort();
              running.current = null;
              setUpload(null);
            }}
          />
        ) : null}
      </View>
    );
  }
  return (
    <View className="flex-row flex-wrap gap-2" testID={testID}>
      <Button
        label={t('voice.record')}
        testID={`${testID}.record`}
        disabled={!online}
        onPress={() => void recorder.start()}
      />
      <Button
        label={t('voice.typeInstead')}
        variant="ghost"
        testID={`${testID}.type`}
        onPress={onCancel}
      />
    </View>
  );
};

/**
 * A voice note to play (P-0863): Play and Stop, never by itself; its length when known (an intro
 * note's `duration_ms`, or a chat note attachment's since P-0862). No address (not ready, or removed) says so.
 */
export const VoicePlayer = ({
  url,
  durationMs,
  label,
  testID,
}: {
  url: string | null;
  durationMs: number | null;
  label: string;
  testID: string;
}) => {
  const t = useTranslate();
  const player = useAudioPlayer(url);
  const status = useAudioPlayerStatus(player);
  const playing = status.playing;
  const line =
    durationMs === null
      ? t('voice.note')
      : fillMessage(t('voice.noteLength'), { time: clockMs(durationMs) });
  if (!url) {
    return (
      <Text muted testID={`${testID}.none`}>
        {`${line} · ${t('voice.unavailable')}`}
      </Text>
    );
  }
  return (
    <View className="flex-row items-center gap-3" testID={testID}>
      <Text className="flex-1">{line}</Text>
      <Button
        label={t(playing ? 'voice.stop' : 'voice.play')}
        accessibilityLabel={fillMessage(t(playing ? 'voice.stopNamed' : 'voice.playNamed'), {
          label,
        })}
        variant="secondary"
        testID={`${testID}.play`}
        onPress={() => {
          if (playing) {
            player.pause();
            return;
          }
          void player.seekTo(0);
          player.play();
        }}
      />
    </View>
  );
};
