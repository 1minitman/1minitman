import { Button, Text } from '@1minitman/ui-native';
import { useAudioPlayer } from 'expo-audio';
import { useState } from 'react';
import { Linking, View } from 'react-native';
import { ErrorText } from '@/components/feedback';
import { MicrophonePrimer } from '@/components/microphone-primer';
import { refusalText } from '@/components/profile/upload-status';
import { useConfigStore } from '@/lib/config';
import { isAppError, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { limitsFromConfig, uploadMedia, type UploadState } from '@/lib/media-upload';
import { uploadPorts } from '@/lib/media-upload-ports';
import { saveVoiceAnswer, type PromptPosition } from '@/lib/prompts';
import { useVoiceRecorder } from '@/lib/voice-recorder';

const seconds = (ms: number) => Math.floor(ms / 1000);

/**
 * PM8's voice answer (P-0800). Record shows a visible recording state (a live timer against the cap
 * and Stop) for as long as the microphone is in use; leaving the app stops it. Then Play, Record
 * again or Save: the recording is uploaded as `voice_prompt` and saved as the slot's answer,
 * trying again while the upload is still being processed. Denied access says how to allow it.
 * P-1192 (TRX-966): before the system prompt, the microphone primer.
 */
export const VoiceAnswer = ({
  position,
  promptId,
  capMs,
  online,
  onSaved,
}: {
  position: PromptPosition;
  promptId: number;
  capMs: number;
  online: boolean;
  onSaved: () => void;
}) => {
  const t = useTranslate();
  const recorder = useVoiceRecorder(capMs);
  const player = useAudioPlayer(recorder.recording?.uri ?? null);
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const recording = recorder.recording;
    if (!recording || saving) return;
    setSaving(true);
    setError(null);
    try {
      const config = useConfigStore.getState().config;
      const limits = config ? limitsFromConfig(config.config) : null;
      if (!limits) {
        setError(refusalText(t, { reason: 'unavailable' }));
        return;
      }
      const last = await uploadMedia(
        {
          uri: recording.uri,
          kind: 'voice_prompt',
          mimeType: 'audio/mp4',
          durationMs: recording.durationMs,
        },
        limits,
        uploadPorts,
        setUpload,
      );
      if (last.phase === 'refused') {
        setError(refusalText(t, last.refusal));
        return;
      }
      if (last.phase === 'failed') {
        setError(errorText(t, last.error));
        return;
      }
      if (last.phase !== 'done') return;
      await saveVoiceAnswer(position, promptId, last.asset.media_id);
      onSaved();
    } catch (thrown) {
      setError(
        isAppError(thrown) && thrown.reason === 'media_not_ready'
          ? t('pm8.voice.pending')
          : errorText(t, toAppError(thrown)),
      );
    } finally {
      setSaving(false);
    }
  };

  const cap = seconds(capMs);
  return (
    <View className="gap-2" testID="pm8.voice">
      {recorder.phase === 'primer' ? (
        <MicrophonePrimer
          testID="pm8.voice.primer"
          onAllow={() => void recorder.allow()}
          onNotNow={recorder.notNow}
        />
      ) : recorder.phase === 'recording' ? (
        <View
          className="flex-row items-center gap-3 rounded bg-surface p-3"
          accessibilityLiveRegion="polite"
          testID="pm8.voice.recording"
        >
          <Text className="flex-1" testID="pm8.voice.timer">
            {fillMessage(t('pm8.voice.recordingTimer'), {
              elapsed: seconds(recorder.elapsedMs),
              cap,
            })}
          </Text>
          <Button
            label={t('pm8.voice.stop')}
            onPress={() => void recorder.stop()}
            testID="pm8.voice.stop"
          />
        </View>
      ) : recorder.phase === 'recorded' && recorder.recording ? (
        <View className="gap-2" testID="pm8.voice.recorded">
          <Text>
            {fillMessage(t('pm8.voice'), { seconds: seconds(recorder.recording.durationMs) })}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={t('pm8.voice.play')}
              variant="secondary"
              onPress={() => {
                void player.seekTo(0);
                player.play();
              }}
              testID="pm8.voice.play"
            />
            <Button
              label={t('pm8.voice.again')}
              variant="ghost"
              onPress={() => {
                recorder.discard();
                setUpload(null);
              }}
              disabled={saving}
              testID="pm8.voice.again"
            />
          </View>
          {upload && saving ? (
            <Text muted testID="pm8.voice.uploading">
              {t('pm8.voice.uploading')}
            </Text>
          ) : null}
          <Button
            label={t('pm8.save')}
            onPress={() => void save()}
            disabled={saving || !online}
            testID="pm8.voice.save"
          />
        </View>
      ) : (
        <View className="gap-2">
          <Text variant="caption" muted>
            {fillMessage(t('pm8.voice.hint'), { cap })}
          </Text>
          <Button
            label={t('pm8.voice.record')}
            variant="secondary"
            onPress={() => void recorder.start()}
            disabled={!online}
            testID="pm8.voice.record"
          />
          {recorder.phase === 'denied' ? (
            <View className="gap-1" testID="pm8.voice.denied">
              <Text muted>{t('pm8.voice.denied')}</Text>
              <Button
                label={t('pm8.voice.settings')}
                variant="ghost"
                onPress={() => void Linking.openSettings()}
                testID="pm8.voice.settings"
              />
            </View>
          ) : null}
        </View>
      )}
      {error ? <ErrorText testID="pm8.voice.error">{error}</ErrorText> : null}
    </View>
  );
};
