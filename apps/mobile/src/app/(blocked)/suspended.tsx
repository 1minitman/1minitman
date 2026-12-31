import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { AppealForm, APPEAL_END_KEY, type AppealEnd } from '@/components/standing/appeal-form';
import { ExportPanel } from '@/components/standing/export-panel';
import { session } from '@/lib/auth/session';
import { useConfigSection } from '@/lib/config';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import {
  canAppealNow,
  dataContactOf,
  endDateOf,
  STANDING_KEY,
  standingCalls,
  type Appeal,
  type Standing,
} from '@/lib/standing';
import { usePreferencesStore } from '@/stores/preferences';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';

type Translate = ReturnType<typeof useTranslate>;

/** The wording of a key the API names (the sanction's message), if this build knows it. */
const known = (t: Translate, key: string | null) =>
  key ? ((t(key as MessageKey) as string | undefined) ?? null) : null;

const appealLine = (t: Translate, appeal: NonNullable<Standing['appeal']>, hours: number) =>
  fillMessage(t(`h6.appeal.status.${appeal.status}` as MessageKey), {
    ref: appeal.public_ref,
    hours,
  });

/**
 * H6, account suspended or banned (MOD-05-MOB-01, P-0715; plan §3.2 and §7). From
 * `GET /v1/me/account-status` in the limited session TRX-005 gives such a member: what happened
 * (the sanction's own message, or a general line), until when, the appeal (once, inside the
 * window, 1–1500 characters), and the actions the server lists. "Download my data" is the export
 * panel, with its own re-authentication (P-0728, after GAP-MOD03-113's P-0727). Help opens H1
 * (P-0785). When the sanction is over, the app starts
 * again from A0. Offline, the last answer shows and nothing can be sent.
 */
export default function Suspended() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline();
  const locale = usePreferencesStore((state) => state.locale);
  const contacts = useConfigSection('contacts');
  const standing = useQuery({
    queryKey: STANDING_KEY,
    queryFn: standingCalls.read,
    refetchInterval: 60_000,
  });
  const [appealing, setAppealing] = useState(false);
  const [sent, setSent] = useState<Appeal | null>(null);
  // P-1028 (TRX-804) M12: the API said the appeal is over; the status is read again.
  const [ended, setEnded] = useState<AppealEnd | null>(null);
  // The appeal deadline is judged against when the screen opened (a pure render).
  const [openedAt] = useState(() => Date.now());

  const data = standing.data;
  const over = data !== undefined && data.status !== 'suspended' && data.status !== 'banned';
  // The sanction ended (or was lifted) while this was open: start again from A0.
  useEffect(() => {
    if (over) router.replace('/');
  }, [over, router]);

  const signOut = async () => {
    await session.signOut();
    router.replace('/');
  };

  if (!data) {
    return (
      <SafeAreaView className="flex-1 bg-bg px-4" testID="screen.H6">
        {standing.error ? (
          <View className="mt-6 gap-3">
            <ErrorText testID="h6.error">{errorText(t, toAppError(standing.error))}</ErrorText>
            <Button
              label={t('common.retry')}
              variant="secondary"
              onPress={() => void standing.refetch()}
              testID="h6.retry"
            />
            <Button
              label={t('h6.signOut')}
              variant="ghost"
              onPress={() => void signOut()}
              testID="h6.signOut"
            />
          </View>
        ) : (
          <View className="mt-6 gap-2" testID="h6.loading">
            <Skeleton className="h-8 w-3/4 rounded" />
            <Skeleton className="h-24 w-full rounded" />
          </View>
        )}
      </SafeAreaView>
    );
  }

  const restriction = data.restriction;
  const banned = data.status === 'banned' || restriction?.kind === 'banned';
  const appeal = sent ?? data.appeal;
  const contact = dataContactOf(contacts);

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.H6">
      <KeyboardSafe>
        <KeyboardScrollView contentContainerClassName="gap-4 px-4 pb-8">
          <Text variant="h2" accessibilityRole="header" className="mt-6" testID="h6.title">
            {t(banned ? 'h6.title.banned' : 'h6.title.suspended')}
          </Text>
          <Text testID="h6.body">
            {known(t, restriction?.message_key ?? null) ?? t('h6.body.default')}
          </Text>
          {!banned && restriction ? (
            <Text muted testID="h6.until">
              {restriction.ends_at
                ? fillMessage(t('h6.until'), { date: endDateOf(restriction.ends_at, locale) })
                : t('h6.permanent')}
            </Text>
          ) : null}

          {appeal ? (
            <Text testID="h6.appeal.status">
              {sent
                ? fillMessage(t('h6.appeal.sentWithin'), {
                    ref: sent.public_ref,
                    hours: data.appeal_reply_hours,
                  })
                : appealLine(t, appeal, data.appeal_reply_hours)}
            </Text>
          ) : ended ? (
            <Text muted testID="h6.appeal.ended">
              {t(APPEAL_END_KEY[ended])}
            </Text>
          ) : restriction && canAppealNow(data, openedAt) ? (
            appealing ? (
              <AppealForm
                title={t('h6.appeal.title')}
                sendLabel={t('h6.appeal.send')}
                disabled={online === false}
                send={(text, key) => standingCalls.appeal(restriction.id, text, key)}
                onSent={(made) => {
                  setSent(made);
                  setAppealing(false);
                  void queryClient.invalidateQueries({ queryKey: STANDING_KEY });
                }}
                onEnded={(end) => {
                  setEnded(end);
                  setAppealing(false);
                  void queryClient.invalidateQueries({ queryKey: STANDING_KEY });
                }}
                onCancel={() => setAppealing(false)}
                testID="h6.appeal.form"
              />
            ) : (
              <Button
                label={t('h6.appeal')}
                disabled={online === false}
                onPress={() => setAppealing(true)}
                testID="h6.appeal"
              />
            )
          ) : restriction ? (
            <Text muted testID="h6.appeal.closed">
              {t('h6.appeal.closed')}
            </Text>
          ) : null}

          {data.actions.includes('export') ? (
            <ExportPanel locale={locale} contact={contact} online={online !== false} />
          ) : null}

          {/* H1, now open to them (P-0785, GAP-MOD14-64). */}
          {data.actions.includes('help') ? (
            <Button
              label={t('h6.help')}
              variant="secondary"
              onPress={() => router.push('/help')}
              testID="h6.help"
            />
          ) : null}

          <Button
            label={t('h6.signOut')}
            variant="ghost"
            onPress={() => void signOut()}
            testID="h6.signOut"
          />
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
