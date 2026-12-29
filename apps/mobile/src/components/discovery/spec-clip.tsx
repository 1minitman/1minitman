import type { SpecProfileClipSchema } from '@1minitman/contracts';
import { Text } from '@1minitman/ui-native';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import type { z } from 'zod';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { voiceSeconds } from './spec-prompts';

type SpecProfileClip = z.infer<typeof SpecProfileClipSchema>;

/**
 * D4's clip (P-0861, GAP-MOD07-12): the member's first shown clip, as `GET /v1/specs/{userId}`
 * signs it. It never plays by itself, with or without reduced motion (coordinator, 22 Dec 2026):
 * the player starts paused and muted, and the member taps the native controls to play it and turn
 * the sound on. It is labelled with its length. P-1186 (TRX-960): with data saver on (`held`), no
 * player exists until the member taps the clip's frame, so nothing of it is fetched before then.
 */
export const SpecClip = ({
  clip,
  name,
  held = false,
}: {
  clip: SpecProfileClip;
  name: string;
  held?: boolean;
}) => {
  const t = useTranslate();
  const [asked, setAsked] = useState(false);
  const seconds = voiceSeconds(clip.duration_ms);
  const label =
    seconds === null
      ? fillMessage(t('spec.clip'), { name })
      : fillMessage(t('spec.clipSeconds'), { name, seconds });
  return (
    <View className="gap-1" testID="spec.clip">
      {held && !asked ? (
        <Pressable
          className="items-center justify-center bg-border"
          style={{ width: '100%', aspectRatio: 3 / 4 }}
          accessibilityRole="button"
          accessibilityLabel={`${label}, ${t('chat.image.tapToLoad')}`}
          onPress={() => setAsked(true)}
          testID="spec.clip.load"
        >
          <Text variant="caption">{t('chat.image.tapToLoad')}</Text>
        </Pressable>
      ) : (
        <ClipPlayer url={clip.url} label={label} />
      )}
      <Text variant="caption" muted testID="spec.clip.label">
        {label}
      </Text>
    </View>
  );
};

/** The player itself: made only when it is shown. */
const ClipPlayer = ({ url, label }: { url: string; label: string }) => {
  const player = useVideoPlayer(url, (created) => {
    created.muted = true;
    created.loop = false;
  });
  return (
    <VideoView
      player={player}
      nativeControls
      allowsPictureInPicture={false}
      contentFit="cover"
      accessibilityLabel={label}
      style={{ width: '100%', aspectRatio: 3 / 4 }}
      testID="spec.clip.video"
    />
  );
};
