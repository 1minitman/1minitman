import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { Linking, Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { z } from 'zod';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { BILLING_KEY, BILLING_WEB_APP_KEY, billingCalls, manageUrl } from '@/lib/billing';
import { CONVERSATIONS_KEY, chatsCalls, everyConversation } from '@/lib/chats';
import { useConfig } from '@/lib/config';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import {
  LAPSE_KEY,
  keepableMedia,
  lapseCalls,
  lapseCounts,
  openConversations,
  startingChoice,
  type LapseChoice,
} from '@/lib/lapse';
import { useIsOnline } from '@/lib/network';
import { FRESH_ME_MS, ME_KEY, settingsCalls } from '@/lib/settings';
import { usePreferencesStore } from '@/stores/preferences';
import { RemoteImage } from '@/components/remote-image';
import { useCaptureProtection } from '@/lib/capture-protection';

type Kept = { media: string[]; conversations: string[] };

const dateOf = (iso: string, locale: string) =>
  new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(iso));

/**
 * BL6 What to keep when your plan ends (MOD-10-MOB-04, P-0898), from D17 while a lapse is coming.
 * When it ends and the role after it, with that role's real limits (`GET /v1/me/lapse-choices`,
 * P-0900): photos and clips to keep (the main photo always kept, shown ticked and locked) and open
 * conversations (the rest become read-only), each counted against its limit ("3 of 6 photos").
 * It starts from the saved choice, else from the defaults `billing.grace` would apply (plan rule
 * 11). "Save my choices" is off while over a limit or offline; the answer says until when the rest
 * stays hidden before it is deleted. With no lapse coming (409 `illegal_state`) it says there is
 * nothing to choose. "Renew instead" (P-0934) opens where the plan is billed, as BL1's manage link:
 * the store's page for a store plan, the billing web app for a web plan (https only; hidden when
 * unknown). BL1, BL4 and BL5 link here while a lapse is coming.
 */
export default function LapseChoices() {
  // Payment screen: no screenshots, no app-switcher snapshot (P-1044, STD-12 section 3.4).
  useCaptureProtection('payment');
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const online = useIsOnline() !== false;
  const select = useHaptic('selection');
  const view = useQuery({ queryKey: LAPSE_KEY, queryFn: lapseCalls.view });
  const me = useQuery({ queryKey: ME_KEY, queryFn: settingsCalls.me, staleTime: FRESH_ME_MS });
  // "Renew instead" (P-0934): where the plan is billed, as BL1's manage link (https only).
  const billing = useQuery({ queryKey: BILLING_KEY, queryFn: billingCalls.billing });
  const renewUrl = manageUrl(
    billing.data,
    useConfig(BILLING_WEB_APP_KEY, z.url().nullable(), null),
  );
  // Every page, under its own key (the chats tab keeps one page under CONVERSATIONS_KEY): BL6's
  // kept chats are chosen from all of them (P-1011, M19).
  const chats = useQuery({
    queryKey: [...CONVERSATIONS_KEY, 'every'],
    queryFn: () => everyConversation(chatsCalls.conversations),
  });
  const [draft, setDraft] = useState<Kept | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<LapseChoice | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.BL6">
      <View className="px-4">
        <AuthHeader title={t('billing.lapse.title')} onBack={() => router.back()} />
      </View>
      <ScrollView contentContainerClassName="gap-5 px-4 pb-10">{body}</ScrollView>
    </SafeAreaView>
  );

  if (view.isPending || me.isPending || chats.isPending) {
    return frame(<Skeleton className="h-24 w-full rounded" />);
  }
  if (view.error) {
    const reason = toAppError(view.error).reason;
    return frame(
      reason === 'illegal_state' ? (
        <Text muted testID="bl6.nothing">
          {t('billing.lapse.nothing')}
        </Text>
      ) : (
        <View className="gap-2">
          <ErrorText testID="bl6.error">{errorText(t, toAppError(view.error))}</ErrorText>
          <Button
            label={t('common.retry')}
            variant="secondary"
            testID="bl6.retry"
            onPress={() => void view.refetch()}
          />
        </View>
      ),
    );
  }
  if (!view.data || !me.data) {
    return frame(
      <ErrorText testID="bl6.error">{errorText(t, toAppError(me.error ?? chats.error))}</ErrorText>,
    );
  }

  // Without the chats, a Save would keep none of them: the failed read says so, with Retry.
  if (!chats.data) {
    return frame(
      <View className="gap-2">
        <ErrorText testID="bl6.chats.error">{errorText(t, toAppError(chats.error))}</ErrorText>
        <Button
          label={t('common.retry')}
          variant="secondary"
          testID="bl6.chats.retry"
          onPress={() => void chats.refetch()}
        />
      </View>,
    );
  }

  const lapse = view.data;
  const media = me.data.media;
  const rows = openConversations(chats.data);
  const kept = draft ?? startingChoice(lapse, media, rows);
  const counts = lapseCounts(lapse.limits, media, kept);
  const keepable = keepableMedia(media);
  const toggle = (list: 'media' | 'conversations', id: string) => {
    select();
    setSaved(null);
    setDraft({
      ...kept,
      [list]: kept[list].includes(id) ? kept[list].filter((x) => x !== id) : [...kept[list], id],
    });
  };
  const countLine = (
    key: 'photos' | 'clips' | 'conversations',
    n: number,
    limit: number | null,
    testID: string,
  ) => (
    <Text variant="body-sm" muted={limit === null || n <= limit} testID={testID}>
      {limit === null
        ? fillMessage(t(`billing.lapse.count.${key}.any`), { count: n })
        : fillMessage(t(`billing.lapse.count.${key}`), { count: n, max: limit })}
    </Text>
  );

  const save = async () => {
    if (saving || !counts.fits) return;
    setSaving(true);
    setFailure(null);
    try {
      const answer = await lapseCalls.save(kept.media, kept.conversations);
      setSaved(answer);
      void queryClient.invalidateQueries({ queryKey: LAPSE_KEY });
    } catch (thrown) {
      setFailure(errorText(t, toAppError(thrown)));
    } finally {
      setSaving(false);
    }
  };

  return frame(
    <>
      <View className="gap-1">
        <Text variant="h2" accessibilityRole="header">
          {fillMessage(t('billing.lapse.endsOn'), { date: dateOf(lapse.lapse_at, locale) })}
        </Text>
        <Text muted>{t('billing.lapse.why')}</Text>
        {lapse.choice ? null : (
          <Text variant="body-sm" muted testID="bl6.defaults">
            {t('billing.lapse.defaults')}
          </Text>
        )}
      </View>

      <View className="gap-2" testID="bl6.media">
        <Text variant="label" muted>
          {t('billing.lapse.media')}
        </Text>
        {countLine('photos', counts.photos, lapse.limits.photos, 'bl6.count.photos')}
        {countLine('clips', counts.clips, lapse.limits.clips, 'bl6.count.clips')}
        {keepable.map((slot) => {
          const checked = slot.is_main || kept.media.includes(slot.media_id);
          const name = fillMessage(
            t(slot.kind === 'clip' ? 'billing.lapse.clip' : 'billing.lapse.photo'),
            { n: slot.position },
          );
          return (
            <Pressable
              key={slot.media_id}
              accessibilityRole="checkbox"
              accessibilityState={{ checked, disabled: slot.is_main }}
              accessibilityLabel={slot.is_main ? `${name}, ${t('billing.lapse.mainKept')}` : name}
              disabled={slot.is_main}
              className="min-h-12 flex-row items-center gap-3"
              onPress={() => toggle('media', slot.media_id)}
              testID={`bl6.media.${slot.media_id}`}
            >
              <Text>{checked ? '☑' : '☐'}</Text>
              {slot.url && slot.kind === 'photo' ? (
                <RemoteImage uri={slot.url} className="h-12 w-12 rounded" />
              ) : null}
              <Text className="flex-1">
                {slot.is_main ? `${name} · ${t('billing.lapse.mainKept')}` : name}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View className="gap-2" testID="bl6.conversations">
        <Text variant="label" muted>
          {t('billing.lapse.conversations')}
        </Text>
        {countLine(
          'conversations',
          counts.conversations,
          lapse.limits.conversations,
          'bl6.count.conversations',
        )}
        {rows.map((row) => {
          const checked = kept.conversations.includes(row.conversation_id);
          const name = row.other_nickname ?? t('chats.hiddenMember');
          return (
            <Pressable
              key={row.conversation_id}
              accessibilityRole="checkbox"
              accessibilityState={{ checked }}
              accessibilityLabel={name}
              className="min-h-12 flex-row items-center gap-3"
              onPress={() => toggle('conversations', row.conversation_id)}
              testID={`bl6.conversation.${row.conversation_id}`}
            >
              <Text>{checked ? '☑' : '☐'}</Text>
              <Text className="flex-1">{name}</Text>
            </Pressable>
          );
        })}
      </View>

      {counts.fits ? null : (
        <Text testID="bl6.over" accessibilityLiveRegion="polite">
          {t('billing.lapse.over')}
        </Text>
      )}
      {failure ? <ErrorText testID="bl6.failure">{failure}</ErrorText> : null}
      <Button
        label={t('billing.lapse.save')}
        testID="bl6.save"
        disabled={saving || !counts.fits || !online}
        onPress={() => void save()}
      />
      {saved ? (
        <Text testID="bl6.saved" accessibilityLiveRegion="polite">
          {fillMessage(t('billing.lapse.saved'), { date: dateOf(saved.hide_until, locale) })}
        </Text>
      ) : null}
      {renewUrl ? (
        <View className="gap-1">
          <Button
            label={t('billing.lapse.renew')}
            variant="secondary"
            testID="bl6.renew"
            onPress={() => void Linking.openURL(renewUrl).catch(() => undefined)}
          />
          <Text variant="caption" muted>
            {t('billing.lapse.renewNote')}
          </Text>
        </View>
      ) : null}
    </>,
  );
}
