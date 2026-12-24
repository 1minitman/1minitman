import { LIKES_KINDS, LIKES_SORTS } from '@1minitman/contracts';
import { Button, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { messageOr, useTranslate } from '@/lib/i18n';
import {
  DEFAULT_LIKES_FILTER,
  LIKES_SUMMARY_KEY,
  filteredCount,
  likesCalls,
  useLikesFilterStore,
  type LikesFilter,
  type LikesKind,
} from '@/lib/likes';
import { useIsOnline } from '@/lib/network';
import { ENTITLEMENTS_KEY } from '@/lib/profile';

/**
 * D7F Sort & filter (MOD-07-MOB-06, P-0909; Premium, `likes.sort_filter`), from D7's "Liked you".
 * Sort: newest, nearest or most shared specs; show Likes, Somewhats and Direct Specs, each with
 * its count (`GET /v1/likes/summary`), at least one; "Show N people" sums the chosen counts;
 * "Everyone here is verified" (the board's line); Reset goes back to newest and every kind. Apply
 * saves it (`PUT /v1/me/likes-filter`) and D7 reads the received likes with it. There is no read
 * of the saved filter, so after a restart D7F opens on the defaults (a finding; coordinator,
 * 23 Dec 2026). A refusal for the plan reads the entitlements again; D7 then shows the lock.
 */
export default function LikesFilterScreen() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const select = useHaptic('selection');
  const summary = useQuery({ queryKey: LIKES_SUMMARY_KEY, queryFn: likesCalls.summary });
  const [draft, setDraft] = useState<LikesFilter>(
    () => useLikesFilterStore.getState().filter ?? DEFAULT_LIKES_FILTER,
  );
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const toggle = (kind: LikesKind) => {
    select();
    setDraft((now) => {
      const on = now.kinds.includes(kind);
      // At least one kind stays on (the column's CHECK).
      if (on && now.kinds.length === 1) return now;
      return {
        ...now,
        kinds: on
          ? now.kinds.filter((k) => k !== kind)
          : LIKES_KINDS.filter((k) => k === kind || now.kinds.includes(k)),
      };
    });
  };

  const apply = async () => {
    if (saving) return;
    setSaving(true);
    setFailure(null);
    try {
      const saved = await likesCalls.saveFilter(draft);
      useLikesFilterStore.setState({ filter: saved });
      router.back();
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'entitlement') {
        void queryClient.invalidateQueries({ queryKey: ENTITLEMENTS_KEY });
      }
      setFailure(
        error.reason === 'entitlement'
          ? t('likesFilter.locked')
          : messageOr(t, messageKeyFor(error), 'error.internal'),
      );
    } finally {
      setSaving(false);
    }
  };

  const count = filteredCount(summary.data, draft.kinds);
  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D7F">
      <View className="px-4">
        <AuthHeader title={t('likesFilter.title')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-5 px-4 pb-10">
        <View className="gap-2">
          <Text variant="label" muted>
            {t('likesFilter.sort')}
          </Text>
          <View accessibilityRole="radiogroup" className="gap-1">
            {LIKES_SORTS.map((sort) => (
              <Pressable
                key={sort}
                accessibilityRole="radio"
                accessibilityState={{ checked: draft.sort === sort }}
                className="min-h-12 flex-row items-center gap-3"
                onPress={() => {
                  select();
                  setDraft((now) => ({ ...now, sort }));
                }}
                testID={`d7f.sort.${sort}`}
              >
                <Text>{draft.sort === sort ? '◉' : '○'}</Text>
                <Text>{t(`likesFilter.sort.${sort}`)}</Text>
              </Pressable>
            ))}
          </View>
        </View>
        <View className="gap-2">
          <Text variant="label" muted>
            {t('likesFilter.show')}
          </Text>
          {LIKES_KINDS.map((kind) => {
            const on = draft.kinds.includes(kind);
            const n = summary.data?.counts[kind] ?? 0;
            return (
              <Pressable
                key={kind}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                accessibilityLabel={`${t(`likes.kind.${kind}`)}, ${n}`}
                className="min-h-12 flex-row items-center gap-3"
                onPress={() => toggle(kind)}
                testID={`d7f.kind.${kind}`}
              >
                <Text>{on ? '☑' : '☐'}</Text>
                <Text className="flex-1">{t(`likes.kind.${kind}`)}</Text>
                <Text muted>{String(n)}</Text>
              </Pressable>
            );
          })}
          <Text variant="caption" muted>
            {t('likesFilter.verified')}
          </Text>
        </View>
        {failure ? <ErrorText testID="d7f.error">{failure}</ErrorText> : null}
        <Button
          label={fillMessage(t('likesFilter.apply'), { count })}
          testID="d7f.apply"
          disabled={saving || !online}
          onPress={() => void apply()}
        />
        <Button
          label={t('likesFilter.reset')}
          variant="ghost"
          testID="d7f.reset"
          onPress={() => setDraft(DEFAULT_LIKES_FILTER)}
        />
      </ScrollView>
    </SafeAreaView>
  );
}
