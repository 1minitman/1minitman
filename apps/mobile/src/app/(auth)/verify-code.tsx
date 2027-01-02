import { Button, OtpInput, Text } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText, useAnnounceChange } from '@/components/feedback';
import { recoveryCalls } from '@/lib/auth/recovery';
import { session } from '@/lib/auth/session';
import {
  clock,
  isCompleteCode,
  minutesUntil,
  signInCalls,
  signInTokenEnded,
  type CodeChannel,
} from '@/lib/auth/sign-in';
import { toAppError, waitEndsAt, type AppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useSignInStore } from '@/stores/sign-in';

/** The screen renders only with a pending sign-in or a phone code, so one of them is set. */
type Pending = NonNullable<ReturnType<typeof useSignInStore.getState>['pending']>;

/**
 * L3 Enter the code (MOD-03-MOB-06; board M-L3). One input takes the six digits, so the phone's
 * one-time-code suggestion and a paste land whole (`OtpInput`). Resend waits for `resend_at`;
 * "Use another way" goes back to L2. The board's box offering WhatsApp or a voice call is shown
 * for a text message only when the API offers both channels for this account.
 *
 * A phone sign-in's code (P1, MOD-03-MOB-07) is taken here too: it is checked by
 * `/auth/phone/verify`, a resend asks P1's number again, and as the text is the only way, "Use
 * another way" and the box are not shown.
 */
export default function VerifyCode() {
  const t = useTranslate();
  const router = useRouter();
  const pending = useSignInStore((state) => state.pending);
  const sent = useSignInStore((state) => state.sent);
  const phone = useSignInStore((state) => state.phone);
  const store = useSignInStore();
  const [code, setCode] = useState('');
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // P-1012 (X3): a refused resend (409 cooldown, 429) moves the resend countdown to the
  // server's time, as E2 does.
  const [resendAfter, setResendAfter] = useState<number | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const resendAt =
    sent === null ? 0 : Math.max(new Date(sent.code.resend_at).getTime(), resendAfter ?? 0);
  const resendReady = sent !== null && resendAt - now <= 0 ? t('auth.enterCode.resend') : null;
  // The countdown is not a live region (it would speak every second): its end is said once.
  useAnnounceChange(resendReady);

  if ((!pending && !phone) || !sent) return null;
  const { channel } = sent;
  const minutes = minutesUntil(sent.code.expires_at, now);
  const sentKey = channel === 'sms' ? 'auth.enterCode.sentSms' : 'auth.enterCode.sent';
  const sentLine = fillMessage(t(sentKey), {
    destination: sent.code.destination_hint,
    minutes,
  });
  const waitMs = resendAt - now;
  const offersAlternatives =
    channel === 'sms' &&
    pending !== null &&
    pending.channels.includes('whatsapp') &&
    pending.channels.includes('voice');

  const message = (() => {
    if (!error) return null;
    if (error.reason === 'code_wrong' && channel === 'sms' && error.triesLeft !== null) {
      const count = error.triesLeft;
      return fillMessage(t('auth.enterCode.wrongSms'), { count });
    }
    return errorText(t, error);
  })();

  // P-1028 (TRX-804) M5: a spent or expired pending token cannot be retried here: the OTP is
  // cleared and the sign-in starts again at L1, or at P1 for a phone sign-in. An expired code stays
  // here: the error says so, the OTP is cleared and Resend asks for another.
  const restart = (failure: AppError) => {
    setCode('');
    store.signInEnded(errorText(t, failure));
    router.replace(phone ? '/sign-in-phone' : '/sign-in');
  };

  const send = async (by: CodeChannel) => {
    setError(null);
    setCode('');
    try {
      if (phone) store.phoneCodeSent(phone.e164, await recoveryCalls.startPhone(phone.e164));
      else if (pending) store.codeSent(by, await signInCalls.startDevice(pending.token, by));
      setResendAfter(null);
    } catch (thrown) {
      const failure = toAppError(thrown);
      if (signInTokenEnded(failure)) {
        restart(failure);
        return;
      }
      const until = waitEndsAt(failure, Date.now());
      if (until !== null && failure.reason !== 'locked') setResendAfter(until);
      else setError(failure);
    }
  };

  const verify = async () => {
    if (busy || !isCompleteCode(code)) return;
    setBusy(true);
    setError(null);
    try {
      const result = phone
        ? await recoveryCalls.verifyPhone(phone.challengeId, code)
        : await signInCalls.verifyDevice((pending as Pending).token, code);
      // The code is spent: a session that cannot begin leaves the entry route to decide.
      const begun = await session.begin(result.pair).then(
        () => true,
        () => false,
      );
      store.signedIn(result.newDevice);
      router.replace(begun ? '/signed-in' : '/');
    } catch (thrown) {
      const failure = toAppError(thrown);
      // A pause opens X1, as on L1 (P-1012, X3).
      if (failure.reason === 'locked' && failure.until) {
        store.locked(failure.until);
        router.replace('/locked');
        return;
      }
      if (signInTokenEnded(failure)) {
        restart(failure);
        return;
      }
      setError(failure);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  // The box's sentence with its two channels as links, split on the catalogue's places.
  const alternatives = t('auth.enterCode.noText.body')
    .split(/(\{whatsapp\}|\{voice\})/)
    .map((part, index) =>
      part === '{whatsapp}' || part === '{voice}' ? (
        <Text
          key={index}
          variant="body-sm"
          accessibilityRole="link"
          className="font-title"
          testID={`verifyCode.alt.${part === '{whatsapp}' ? 'whatsapp' : 'voice'}`}
          onPress={() => void send(part === '{whatsapp}' ? 'whatsapp' : 'voice')}
        >
          {part === '{whatsapp}' ? t('auth.channel.whatsapp') : t('auth.enterCode.noText.voice')}
        </Text>
      ) : (
        part
      ),
    );

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="verifyCode">
      <KeyboardSafe>
        <KeyboardScrollView
          contentContainerClassName="grow px-4 pb-4"
          keyboardShouldPersistTaps="handled"
        >
          <AuthHeader onBack={() => router.back()} />
          <View className="mt-6 gap-2">
            <Text variant="h1" accessibilityRole="header">
              {t('auth.enterCode.title')}
            </Text>
            <Text muted testID="verifyCode.sent">
              {sentLine}
            </Text>
          </View>

          <View className="mt-8">
            <OtpInput
              value={code}
              onChangeText={(value) => {
                setCode(value);
                setError(null);
              }}
              error={message !== null}
              editable={!busy}
              accessibilityLabel={t('auth.enterCode.label')}
              // The keyboard opens on arrival, as on E2 (P-0996): the code can be typed, or the OS's
              // one-time-code suggestion taken, without first tapping the boxes.
              autoFocus
              testID="verifyCode.input"
            />
          </View>
          {message ? (
            <View className="mt-3">
              <ErrorText testID="verifyCode.error">{message}</ErrorText>
            </View>
          ) : null}

          <View className="mt-5 min-h-11 flex-row items-center justify-between">
            {waitMs > 0 ? (
              <Text className="text-fg-3" testID="verifyCode.resendIn">
                {fillMessage(t('auth.enterCode.resendIn'), { time: clock(waitMs) })}
              </Text>
            ) : (
              <Text
                accessibilityRole="button"
                className="font-title underline"
                testID="verifyCode.resend"
                onPress={() => void send(channel)}
              >
                {t('auth.enterCode.resend')}
              </Text>
            )}
            {phone ? null : (
              <Text
                variant="body-sm"
                accessibilityRole="link"
                className="font-title underline"
                testID="verifyCode.changeMethod"
                onPress={() => router.back()}
              >
                {t('auth.enterCode.useAnother')}
              </Text>
            )}
          </View>

          {offersAlternatives ? (
            <View className="mt-2 gap-1 rounded bg-surface p-3" testID="verifyCode.noText">
              <Text variant="body-sm" className="font-title">
                {t('auth.enterCode.noText.title')}
              </Text>
              <Text variant="body-sm" muted>
                {alternatives}
              </Text>
            </View>
          ) : null}

          <View className="flex-1" />
          <View className="mt-6 gap-2">
            <Button
              label={t('auth.enterCode.verify')}
              testID="verifyCode.submit"
              disabled={busy || !isCompleteCode(code)}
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
