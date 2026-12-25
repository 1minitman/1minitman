import { Button, Skeleton, Text } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import {
  EMAIL_KEY,
  lastUsed,
  securityCalls,
  SESSIONS_KEY,
  unknownDeviceKey,
  type MemberSession,
} from '@/lib/auth/security';
import { messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import { usePreferencesStore } from '@/stores/preferences';

/**
 * PM5 Password and security (MOD-03-MOB-08; board M-PM5). The password row opens PM7; the e-mail
 * row shows the address only (changing it is not part of this task). The device list is the
 * member's live sessions, this one marked; any other can be signed out, or all of them at once.
 * Security alerts are always on (DDR M35), so there are no switches. Left out (GAP-MOD03-100):
 * "Changed 2 months ago" (no answer carries the date) and "See an example new sign-in alert".
 */
export default function Security() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const locale = usePreferencesStore((state) => state.locale);
  const sessions = useQuery({ queryKey: SESSIONS_KEY, queryFn: securityCalls.sessions });
  const email = useQuery({ queryKey: EMAIL_KEY, queryFn: securityCalls.email });
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (run: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await run();
    } catch (thrown) {
      setFailure(messageOr(t, messageKeyFor(toAppError(thrown)), 'error.internal'));
    } finally {
      // Whatever happened, the list is read again: a session may have ended either way.
      await queryClient.invalidateQueries({ queryKey: SESSIONS_KEY });
      setBusy(false);
    }
  };

  const items = sessions.data ?? [];
  const others = items.filter((item) => !item.current).length;
  // "Active now" and "2 hours ago" are measured from when the list was read.
  const now = sessions.dataUpdatedAt;
  const nameOf = (item: MemberSession) => item.device?.model ?? t(unknownDeviceKey(item.device));
  const whereOf = (item: MemberSession) => {
    const when = item.current ? null : lastUsed(item.last_used_at, now, locale, t);
    return [item.city, when ?? t('security.activeNow')].filter(Boolean).join(' · ');
  };
  const loadError = sessions.error ?? email.error;

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="security">
      <ScrollView contentContainerClassName="grow px-4 pb-4">
        <AuthHeader onBack={() => router.back()} title={t('security.title')} />

        <Text variant="label" className="mt-3.5 text-fg-2">
          {t('security.signIn')}
        </Text>
        <View className="mt-2 overflow-hidden rounded border border-border">
          <Pressable
            accessibilityRole="link"
            testID="security.password"
            onPress={() => router.push('/settings/security/password')}
            className="min-h-14 flex-row items-center px-3.5 py-2"
          >
            <Text className="flex-1 font-title">{t('security.password')}</Text>
            <Text className="text-fg-3" accessibilityElementsHidden>
              ›
            </Text>
          </Pressable>
          <View
            className="min-h-14 justify-center border-t border-border px-3.5 py-2"
            testID="security.email"
          >
            <Text className="font-title">{t('security.email')}</Text>
            {email.data ? (
              <Text variant="body-sm" muted numberOfLines={1}>
                {email.data.verified
                  ? fillMessage(t('security.emailVerified'), { email: email.data.email })
                  : email.data.email}
              </Text>
            ) : null}
          </View>
        </View>

        <Text variant="label" className="mt-5 text-fg-2" testID="security.devicesTitle">
          {fillMessage(t('security.devices'), { count: items.length })}
        </Text>
        {sessions.isPending ? (
          <View className="mt-2 gap-2">
            <Skeleton className="h-16 rounded" />
            <Skeleton className="h-16 rounded" />
          </View>
        ) : (
          <View className="mt-2 overflow-hidden rounded border border-border">
            {items.map((item, index) => (
              <View
                key={item.id}
                className={`min-h-16 flex-row items-center gap-3 px-3.5 py-2 ${index ? 'border-t border-border' : ''}`}
                testID={`security.session.${item.id}`}
              >
                <View className="flex-1">
                  <View className="flex-row items-center gap-1.5">
                    <Text className="font-title">{nameOf(item)}</Text>
                    {item.current ? (
                      <Text
                        variant="caption"
                        className="rounded border border-border px-1.5 text-success"
                      >
                        {t('security.thisDevice')}
                      </Text>
                    ) : null}
                  </View>
                  <Text variant="caption" muted>
                    {whereOf(item)}
                  </Text>
                </View>
                {item.current ? null : (
                  <Button
                    label={t('security.signOut')}
                    variant="secondary"
                    testID={`security.device.${item.id}`}
                    disabled={busy}
                    onPress={() => void act(() => securityCalls.endSession(item.id))}
                  />
                )}
              </View>
            ))}
          </View>
        )}
        <View className="mt-2.5">
          {/* "Only this device" is a fact about a list that has loaded: while it loads or after it
              failed, the button keeps its usual label, disabled (P-0666). */}
          <Button
            label={
              others > 0 || !sessions.isSuccess
                ? t('security.signOutOthers')
                : t('security.onlyThisDevice')
            }
            variant="secondary"
            testID="security.signOutOthers"
            disabled={busy || others === 0}
            onPress={() => void act(securityCalls.endOtherSessions)}
          />
        </View>
        {failure || loadError ? (
          <View className="mt-3">
            <ErrorText testID="security.error">
              {failure ?? messageOr(t, messageKeyFor(toAppError(loadError)), 'error.internal')}
            </ErrorText>
          </View>
        ) : null}

        <Text variant="label" className="mt-5 text-fg-2">
          {t('security.alerts')}
        </Text>
        <View className="mt-2 overflow-hidden rounded border border-border">
          {(
            [
              ['security.alert.newDevice', 'security.alert.newDeviceBody'],
              ['security.alert.password', 'security.alert.passwordBody'],
            ] as const
          ).map(([label, body], index) => (
            <View
              key={label}
              className={`min-h-15 flex-row items-center gap-3 px-3.5 py-2 ${index ? 'border-t border-border' : ''}`}
            >
              <View className="flex-1">
                <Text className="font-title">{t(label)}</Text>
                <Text variant="caption" muted>
                  {t(body)}
                </Text>
              </View>
              <Text variant="caption" className="rounded border border-border px-1.5 text-fg-2">
                {t('security.alwaysOn')}
              </Text>
            </View>
          ))}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
