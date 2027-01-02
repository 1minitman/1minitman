import { Button, OtpInput, Text } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { AuthHeader } from '@/components/auth/auth-header';
import { AuthIcon } from '@/components/auth/auth-icon';
import { ErrorText, useAnnounceChange } from '@/components/feedback';
import { WaitBox } from '@/components/wait-box';
import { recoveryCalls } from '@/lib/auth/recovery';
import { clock, isCompleteCode, minutesUntil } from '@/lib/auth/sign-in';
import { toAppError, waitEndsAt, type AppError } from '@/lib/errors';
import { fillMessage, EMAIL_MARK } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import { useSignInStore } from '@/stores/sign-in';

/**
 * R2 Check your email (MOD-03-MOB-07; board M-R2): the six digits of the reset code, sent by
 * e-mail. The line names the address whether or not it has an account (rule 4). Resend waits for
 * `resend_at`; its end is said once, not every second. The right code gives R3's token.
 */
export default function ResetCode() {
  const t = useTranslate();
  const router = useRouter();
  const email = useSignInStore((state) => state.email);
  const started = useSignInStore((state) => state.recovery.started);
  const store = useSignInStore();
  const [code, setCode] = useState('');
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // P-1012 (X3): a refused resend moves the resend countdown to the server's time; a pause
  // after wrong codes is counted down and holds Continue.
  const [resendAfter, setResendAfter] = useState<number | null>(null);
  const pause = useRetryWait();

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const waitMs = started
    ? Math.max(new Date(started.resend_at).getTime(), resendAfter ?? 0) - now
    : 0;
  useAnnounceChange(started && waitMs <= 0 ? t('auth.enterCode.resend') : null);

  if (!started) return null;
  const minutes = minutesUntil(started.expires_at, now);
  // The address is drawn bold, so the sentence is split on its place.
  const [before, after = ''] = fillMessage(t('auth.resetCode.body'), {
    minutes,
    email: EMAIL_MARK,
  }).split(EMAIL_MARK);

  const message = (() => {
    if (!error) return null;
    if (error.reason === 'code_expired') return t('auth.resetCode.expired');
    // The tries left, as E2 says them (P-1012).
    if (error.reason === 'code_wrong' && error.triesLeft !== null) {
      return fillMessage(t('auth.signUp.code.wrong'), { count: error.triesLeft });
    }
    return errorText(t, error);
  })();

  const resend = async () => {
    setError(null);
    setCode('');
    try {
      store.resetStarted(email, await recoveryCalls.startReset(email));
      setResendAfter(null);
    } catch (thrown) {
      const failure = toAppError(thrown);
      const until = waitEndsAt(failure, Date.now());
      if (until !== null && failure.reason !== 'locked') setResendAfter(until);
      else setError(failure);
    }
  };

  const verify = async () => {
    if (busy || pause.waiting || !isCompleteCode(code)) return;
    setBusy(true);
    setError(null);
    try {
      store.resetVerified(await recoveryCalls.verifyReset(email, code));
      router.push('/reset/new-password');
    } catch (thrown) {
      const failure = toAppError(thrown);
      if (failure.reason === 'locked') pause.holdFor(failure);
      setError(failure);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="resetCode">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-4"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} />
          <AuthIcon name="mail" />
          <View className="mt-5 gap-2">
            <Text variant="h1" accessibilityRole="header">
              {t('auth.resetCode.title')}
            </Text>
            <Text muted testID="resetCode.sent">
              {before}
              <Text className="font-title text-fg">{email}</Text>
              {after}
            </Text>
          </View>

          <View className="mt-7">
            <OtpInput
              value={code}
              onChangeText={(value) => {
                setCode(value);
                setError(null);
              }}
              error={message !== null}
              editable={!busy}
              accessibilityLabel={t('auth.resetCode.label')}
              // The keyboard opens on arrival, as on E2 (P-0996): the code can be typed, or the OS's
              // one-time-code suggestion taken, without first tapping the boxes.
              autoFocus
              testID="resetCode.input"
            />
          </View>
          {message ? (
            <View className="mt-3">
              {pause.waiting && error?.reason === 'locked' ? (
                <WaitBox
                  message={message}
                  secondsLeft={pause.secondsLeft}
                  testID="resetCode.wait"
                />
              ) : (
                <ErrorText testID="resetCode.error">{message}</ErrorText>
              )}
            </View>
          ) : null}

          <View className="mt-5 min-h-11 flex-row items-center justify-between">
            {waitMs > 0 ? (
              <Text className="text-fg-3" testID="resetCode.resendIn">
                {fillMessage(t('auth.enterCode.resendIn'), { time: clock(waitMs) })}
              </Text>
            ) : (
              <Text
                accessibilityRole="button"
                className="font-title underline"
                testID="resetCode.resend"
                onPress={() => void resend()}
              >
                {t('auth.enterCode.resend')}
              </Text>
            )}
            <Text
              variant="body-sm"
              accessibilityRole="link"
              className="font-title underline"
              testID="resetCode.changeEmail"
              onPress={() => router.back()}
            >
              {t('auth.resetCode.changeEmail')}
            </Text>
          </View>

          <View className="mt-2 gap-1 rounded bg-surface p-3">
            <Text variant="body-sm" className="font-title">
              {t('auth.resetCode.cantFind.title')}
            </Text>
            <Text variant="body-sm" muted>
              {t('auth.resetCode.cantFind.body')}
            </Text>
          </View>

          <View className="flex-1" />
          <View className="mt-6 gap-2">
            <Button
              label={t('auth.resetCode.continue')}
              testID="resetCode.submit"
              disabled={busy || pause.waiting || !isCompleteCode(code)}
              onPress={() => void verify()}
            />
            {isCompleteCode(code) ? null : (
              <Text variant="caption" className="text-center text-fg-3">
                {t('auth.enterCode.incomplete')}
              </Text>
            )}
          </View>
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
