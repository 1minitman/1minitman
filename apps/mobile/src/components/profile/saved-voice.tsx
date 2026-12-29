import { Button } from '@1minitman/ui-native';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';

/**
 * PM8's playback of the member's own saved voice answer (P-1190, GAP-MOD04-52): Play and Stop, as
 * D4 offers them (the same words), on the `voice_url` `GET /v1/me/prompts` signs for its owner,
 * pending moderation included (P-0806). Nothing plays by itself.
 */
export const SavedVoicePlayer = ({
  url,
  words,
  testID,
}: {
  url: string;
  words: string;
  testID: string;
}) => {
  const t = useTranslate();
  const player = useAudioPlayer(url);
  const playing = useAudioPlayerStatus(player).playing;
  return (
    <Button
      label={t(playing ? 'spec.prompt.stop' : 'spec.prompt.play')}
      accessibilityLabel={fillMessage(
        t(playing ? 'spec.prompt.stopAnswer' : 'spec.prompt.playAnswer'),
        { prompt: words },
      )}
      variant="secondary"
      testID={testID}
      onPress={() => {
        if (playing) {
          player.pause();
          return;
        }
        void player.seekTo(0);
        player.play();
      }}
    />
  );
};
