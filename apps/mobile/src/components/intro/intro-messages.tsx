import { Text } from '@1minitman/ui-native';
import { View } from 'react-native';
import { VoicePlayer } from '@/components/chat/voice-note';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import type { IntroMessage } from '@/lib/intros';

/**
 * The other member's intro message, text or voice, or that none came yet. D6 shows it while the
 * minute runs; MF3 (P-1232) shows it again, since no socket event carries a message
 * (GAP-MOD08-19) and D6 hands over at 0. `prefix` names the test ids (`intro`, `decide`).
 */
export function TheirIntroMessage({
  message,
  name,
  prefix,
}: {
  message: IntroMessage | null;
  name: string;
  prefix: string;
}) {
  const t = useTranslate();
  return (
    <View className="w-full gap-2">
      <Text muted>{fillMessage(t('intro.theirs'), { name })}</Text>
      {message?.kind === 'voice' ? (
        <VoicePlayer
          url={message.url}
          durationMs={message.duration_ms}
          label={fillMessage(t('intro.voice.theirs'), { name })}
          testID={`${prefix}.theirVoice`}
        />
      ) : (
        <Text accessibilityLiveRegion="polite" testID={`${prefix}.theirMessage`}>
          {message?.body ?? fillMessage(t('intro.theirsPending'), { name })}
        </Text>
      )}
    </View>
  );
}

/** The member's own intro message, once sent (text or voice). */
export function MyIntroMessage({ message, prefix }: { message: IntroMessage; prefix: string }) {
  const t = useTranslate();
  return (
    <View className="w-full gap-2">
      <Text muted>{t('intro.yours')}</Text>
      {message.kind === 'voice' ? (
        <VoicePlayer
          url={message.url}
          durationMs={message.duration_ms}
          label={t('intro.voice.mine')}
          testID={`${prefix}.myVoice`}
        />
      ) : (
        <Text testID={`${prefix}.myMessage`}>{message.body}</Text>
      )}
    </View>
  );
}
