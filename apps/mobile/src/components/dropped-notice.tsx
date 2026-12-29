import type { MessageKey } from '@1minitman/i18n';
import { Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useSegments } from 'expo-router';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Platform, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  clearDropped,
  useDroppedWritesStore,
  type DroppedWrite,
  type DroppedWriteKind,
} from '@/lib/dropped-writes';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useBannerStore } from '@/lib/reconnect';
import { ME_KEY } from '@/lib/settings';

const LINE: Record<DroppedWriteKind, MessageKey> = {
  reaction: 'offline.dropped.reaction',
  feedback: 'offline.dropped.feedback',
  status: 'offline.dropped.status',
};

/** The deck's queries: refetched so a refused reaction's cap or block shows (`deckKey`). */
const DECK_PREFIX = ['discovery', 'deck'] as const;

/**
 * P-1013 (TRX-789; survey X5): tells the member that something they did offline was not sent,
 * with the server's reason when it refused, and puts back what the app showed: the deck is read
 * again (a reaction refused at the cap shows D1's capped state), and so is the member's own
 * status (the chip shows the saved one). Feedback needs nothing put back. P-1184 (TRX-958): it
 * also says how many changes a sign-out deleted unsent. It sits under the network banner and stays
 * until the member closes it.
 */
export const DroppedNotice = () => {
  const dropped = useDroppedWritesStore((state) => state.dropped);
  const unsent = useDroppedWritesStore((state) => state.unsentAtSignOut);
  const bannerShown = useBannerStore((state) => state.banner.status !== 'hidden');
  const segments: readonly string[] = useSegments();
  const insets = useSafeAreaInsets();
  const t = useTranslate();
  const queryClient = useQueryClient();
  const handled = useRef(new Set<string>());

  useEffect(() => {
    const fresh = dropped.filter((write) => !handled.current.has(write.id));
    for (const write of fresh) handled.current.add(write.id);
    if (fresh.some((write) => write.kind === 'reaction')) {
      void queryClient.invalidateQueries({ queryKey: DECK_PREFIX });
    }
    if (fresh.some((write) => write.kind === 'status')) {
      void queryClient.invalidateQueries({ queryKey: ME_KEY });
    }
  }, [dropped, queryClient]);

  const lines = [
    // P-1184 (TRX-958): what a sign-out could not send before it deleted it.
    ...(unsent > 0 ? [fillMessage(t('offline.dropped.signOut'), { count: unsent })] : []),
    ...linesOf(dropped, t),
  ];
  const shown = lines.length > 0 && segments.length > 0;
  const said = lines.join(' ');

  useEffect(() => {
    if (shown && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(said);
  }, [shown, said]);

  if (!shown) return null;
  return (
    <View
      testID="dropped"
      role="alert"
      accessibilityLiveRegion="polite"
      // Under the network banner, which already covers the status bar when it shows.
      style={{ paddingTop: bannerShown ? 0 : insets.top }}
      className="bg-surface"
    >
      <View className="min-h-touch flex-row items-center gap-2 px-4 py-2">
        <Text variant="body-sm" className="flex-1 text-error" testID="dropped.message">
          {said}
        </Text>
        <Pressable
          testID="dropped.close"
          accessibilityRole="button"
          accessibilityLabel={t('offline.dropped.close')}
          hitSlop={8}
          onPress={clearDropped}
          className="h-[30px] items-center justify-center rounded-sm border border-border-strong px-3 active:opacity-80"
        >
          <Text variant="caption" className="font-display">
            {t('offline.dropped.close')}
          </Text>
        </Pressable>
      </View>
    </View>
  );
};

/** One line per kind, newest reason first: "Your status wasn't saved. <the server's reason>". */
const linesOf = (dropped: readonly DroppedWrite[], t: (key: MessageKey) => string): string[] => {
  const kinds: DroppedWriteKind[] = ['reaction', 'feedback', 'status'];
  return kinds.flatMap((kind) => {
    const mine = dropped.filter((write) => write.kind === kind);
    if (mine.length === 0) return [];
    const error = mine.findLast((write) => write.error !== null)?.error ?? null;
    // P-1012: with the refusal's values filled ({seconds}, {request_id}).
    const reason = error ? errorText(t, error) : undefined;
    return [reason ? `${t(LINE[kind])} ${reason}` : t(LINE[kind])];
  });
};
