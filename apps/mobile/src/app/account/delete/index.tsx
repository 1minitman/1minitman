import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Linking, Pressable, Switch, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { BILLING_KEY, billingCalls, isStoreBilled, manageUrl, storeNameKey } from '@/lib/billing';
import {
  DELETION_NOTE_MAX,
  MEMBER_DELETION_REASONS,
  noteLength,
  useDeletionDraft,
  type MemberDeletionReason,
} from '@/lib/deletion';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { STANDING_KEY, standingCalls } from '@/lib/standing';

/**
 * AS2 "Delete your account" (MOD-16-MOB-03, P-1433; plan §3 AS2 and §7; [UF §15.16]): why they are
 * leaving (any of the member reasons), a warm reply for "I met someone", the story opt-in, an
 * optional note of at most 500 characters, and where the plan is billed: a store plan keeps
 * billing until the member cancels it in the store (rule 16), so AS2 says so and links there; a
 * web plan is cancelled by the server. Continue needs the connection and the `delete` action in
 * `GET /v1/me/account-status`. The "take a break" offer waits on a member pause (GAP-MOD16-71).
 * Coordinator ruling: default layout, no board. Copy: placeholders (GAP-MOD16-70).
 */
export default function DeleteAccount() {
  const t = useTranslate();
  const router = useRouter();
  const online = useIsOnline();
  const select = useHaptic('selection');
  const standing = useQuery({ queryKey: STANDING_KEY, queryFn: standingCalls.read });
  const billing = useQuery({ queryKey: BILLING_KEY, queryFn: billingCalls.billing });
  const saved = useDeletionDraft((state) => state.draft);
  const setDraft = useDeletionDraft((state) => state.setDraft);
  const [reasons, setReasons] = useState<MemberDeletionReason[]>(saved.reasons);
  const [note, setNote] = useState(saved.note);
  const [storyOptIn, setStoryOptIn] = useState(saved.storyOptIn);

  const allowed = standing.data?.actions.includes('delete') ?? false;
  const subscription = billing.data?.subscription ?? null;
  const store = isStoreBilled(subscription);
  const storeUrl = store ? manageUrl(billing.data, null) : null;
  const tooLong = noteLength(note) > DELETION_NOTE_MAX;

  const toggle = (reason: MemberDeletionReason) => {
    select();
    setReasons((now) =>
      now.includes(reason) ? now.filter((r) => r !== reason) : [...now, reason],
    );
  };

  const next = () => {
    setDraft({ reasons, note, storyOptIn });
    router.push('/account/delete/confirm');
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.AS2">
      <View className="px-4">
        <AuthHeader title={t('deletion.as2.title')} onBack={() => router.back()} />
      </View>
      <KeyboardSafe>
        <KeyboardScrollView contentContainerClassName="gap-4 px-4 pb-10">
          <Text>{t('deletion.as2.why')}</Text>
          <View className="gap-1" accessibilityRole="list">
            {MEMBER_DELETION_REASONS.map((reason) => {
              const checked = reasons.includes(reason);
              return (
                <Pressable
                  key={reason}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked }}
                  className="min-h-12 flex-row items-center gap-3"
                  onPress={() => toggle(reason)}
                  testID={`as2.reason.${reason}`}
                >
                  <Text accessibilityElementsHidden>{checked ? '☑' : '☐'}</Text>
                  <Text className="flex-1">{t(`deletion.as2.reason.${reason}`)}</Text>
                </Pressable>
              );
            })}
          </View>

          {reasons.includes('met') ? (
            <View className="gap-3 rounded border border-border p-3.5" testID="as2.met">
              <Text>{t('deletion.as2.met')}</Text>
              <View className="min-h-12 flex-row items-center gap-3">
                <Text className="flex-1">{t('deletion.as2.story')}</Text>
                <Switch
                  value={storyOptIn}
                  onValueChange={setStoryOptIn}
                  accessibilityLabel={t('deletion.as2.story')}
                  testID="as2.story"
                />
              </View>
            </View>
          ) : null}

          <TextField
            label={t('deletion.as2.noteLabel')}
            value={note}
            onChangeText={setNote}
            multiline
            hint={fillMessage(t('deletion.as2.noteCount'), {
              count: noteLength(note),
              max: DELETION_NOTE_MAX,
            })}
            error={
              tooLong
                ? fillMessage(t('deletion.as2.noteTooLong'), { max: DELETION_NOTE_MAX })
                : null
            }
            testID="as2.note"
          />

          <Text muted testID="as2.grace">
            {t('deletion.as2.grace')}
          </Text>

          {subscription && store ? (
            <View className="gap-2 rounded border border-border p-3.5" testID="as2.store">
              <Text>
                {fillMessage(t('deletion.as2.storeWarning'), {
                  store: t(storeNameKey(subscription.billed_via)),
                })}
              </Text>
              {storeUrl ? (
                <Button
                  label={fillMessage(t('deletion.as2.storeLink'), {
                    store: t(storeNameKey(subscription.billed_via)),
                  })}
                  variant="secondary"
                  onPress={() => void Linking.openURL(storeUrl).catch(() => undefined)}
                  testID="as2.storeLink"
                />
              ) : null}
            </View>
          ) : subscription ? (
            <Text muted testID="as2.web">
              {t('deletion.as2.webNote')}
            </Text>
          ) : null}

          {standing.isPending ? (
            <Skeleton className="h-12 w-full rounded" />
          ) : standing.error ? (
            <ErrorText testID="as2.error">{errorText(t, toAppError(standing.error))}</ErrorText>
          ) : !allowed ? (
            <ErrorText testID="as2.notAllowed">{t('deletion.as2.notAllowed')}</ErrorText>
          ) : null}
          {!online ? (
            <Text variant="body-sm" muted testID="as2.offline">
              {t('error.no_connection')}
            </Text>
          ) : null}

          <Button
            label={t('deletion.as2.continue')}
            onPress={next}
            disabled={!online || !allowed || tooLong}
            testID="as2.continue"
          />
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
