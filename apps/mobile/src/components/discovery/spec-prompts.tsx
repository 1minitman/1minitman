import type { SpecProfilePromptSchema } from '@1minitman/contracts';
import type { MessageKey } from '@1minitman/i18n';
import { Button, Text } from '@1minitman/ui-native';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { View } from 'react-native';
import type { z } from 'zod';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';

type SpecProfilePrompt = z.infer<typeof SpecProfilePromptSchema>;

/** Whole seconds of a recording, rounded up so a short answer never reads "0 s". */
export const voiceSeconds = (durationMs: number | null): number | null =>
  durationMs === null ? null : Math.max(1, Math.ceil(durationMs / 1000));

/** A voice answer's player: Play and Stop, named for the prompt; nothing plays by itself. */
const VoicePlayer = ({ prompt, words }: { prompt: SpecProfilePrompt; words: string }) => {
  const t = useTranslate();
  const player = useAudioPlayer(prompt.voice_url);
  const status = useAudioPlayerStatus(player);
  const seconds = voiceSeconds(prompt.voice_duration_ms);
  const playing = status.playing;
  return (
    <View className="flex-row items-center gap-3">
      <Text muted className="flex-1" testID={`spec.prompt.voice.${prompt.position}`}>
        {seconds === null
          ? t('spec.prompt.voice')
          : fillMessage(t('spec.prompt.voiceSeconds'), { seconds })}
      </Text>
      {prompt.voice_url ? (
        <Button
          label={t(playing ? 'spec.prompt.stop' : 'spec.prompt.play')}
          accessibilityLabel={fillMessage(
            t(playing ? 'spec.prompt.stopAnswer' : 'spec.prompt.playAnswer'),
            { prompt: words },
          )}
          variant="secondary"
          testID={`spec.prompt.play.${prompt.position}`}
          onPress={() => {
            if (playing) {
              player.pause();
              return;
            }
            void player.seekTo(0);
            player.play();
          }}
        />
      ) : null}
    </View>
  );
};

/**
 * D4's prompt answers (P-0860, GAP-MOD07-12): the approved answers in position order, each with
 * the prompt's words from the catalogue (`text_key`, as the member's own PM8 shows them) and the
 * answer: the text, or "Voice answer, n s" with Play and Stop (expo-audio, never automatic). The
 * clip waits for P-0861 (a video player). With Gold, each answer can be replied to with a Direct
 * Spec (`onReply`, P-0840); without it there is no reply (GAP-MOD07-37).
 */
export const SpecPrompts = ({
  prompts,
  onReply,
}: {
  prompts: readonly SpecProfilePrompt[];
  onReply?: (prompt: SpecProfilePrompt) => void;
}) => {
  const t = useTranslate();
  if (prompts.length === 0) return null;
  const ordered = [...prompts].sort((a, b) => a.position - b.position);
  return (
    <View className="gap-3" testID="spec.prompts">
      {ordered.map((prompt) => {
        const words = messageOr(t, prompt.text_key as MessageKey, 'pm8.prompt');
        return (
          <View
            key={prompt.id}
            className="gap-1 rounded border border-border p-3"
            testID={`spec.prompt.${prompt.position}`}
          >
            <Text variant="label" muted>
              {words}
            </Text>
            {prompt.kind === 'text' ? (
              <Text testID={`spec.prompt.text.${prompt.position}`}>{prompt.text ?? ''}</Text>
            ) : (
              <VoicePlayer prompt={prompt} words={words} />
            )}
            {onReply ? (
              <Button
                label={t('spec.prompt.reply')}
                accessibilityLabel={fillMessage(t('spec.prompt.replyTo'), { prompt: words })}
                variant="ghost"
                testID={`spec.prompt.reply.${prompt.position}`}
                onPress={() => onReply(prompt)}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
};
