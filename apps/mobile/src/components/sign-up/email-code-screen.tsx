import type { MessageKey } from '@1minitman/i18n';
import { Button, OtpInput, Text } from '@1minitman/ui-native';
import { Redirect, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { FALLBACK_ROUTE, destinationFor, routeFor } from '@/lib/auth/guards';
import { linkFor as authLinkFor } from '@/lib/auth/links';
import { linkFor as signInLinkFor } from '@/lib/auth/sign-in-links';
import { session } from '@/lib/auth/session';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { sendCode, tokenPairOf, verifyCode } from '@/lib/sign-up/calls';
import {
  CODE_LENGTH,
  codeRefusal,
  formatCountdown,
  resendAfterRefusal,
  secondsUntil,
} from '@/lib/sign-up/rules';
import { useSignUpStore, type SentCode } from '@/stores/sign-up';
import {
  AlertBox,
  ErrorText,
  errorMessage,
  SignUpFrame,
  TextLink,
  useAnnounceChange,
} from './parts';

type Status =
  | { kind: 'wrong'; triesLeft: number | null }
  | { kind: 'locked'; until: string | null }
  | { kind: 'exists' }
  | { kind: 'message'; text: string };

/**
 * E1's "Sign in" (L1) and "Reset password" (R1) links on the "already registered" box. Their
 * screens are MOD-03-MOB-06 and -07's; each link appears when its route is set here.
 * P-1013 (TRX-789) M4: both screens are built, so the routes come from the link maps (`links.ts`
 * for L1, `sign-in-links.ts` for R1) instead of staying null.
 */
const EXISTS_LINKS: readonly { key: MessageKey; route: string | null; testID: string }[] = [
  {
    key: 'auth.signUp.exists.signIn',
    route: authLinkFor('signIn'),
    testID: 'signUpEmailCode.signIn',
  },
  {
    key: 'auth.signUp.exists.reset',
    route: signInLinkFor('forgot'),
    testID: 'signUpEmailCode.resetPassword',
  },
];

/** The time now, once a second, for the countdowns. */
const useNow = (): number => {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
};

/** The body with the address in bold; the lifetime is the API's (`expires_at`). */
const Body = ({ sent }: { sent: SentCode }) => {
  const t = useTranslate();
  const message = fillMessage(
    t(sent.minutes === 1 ? 'auth.signUp.code.body.one' : 'auth.signUp.code.body.other'),
    { minutes: sent.minutes },
  );
  const [before, after = ''] = message.split('{email}');
  return (
    <>
      {before}
      <Text className="font-title">{sent.email}</Text>
      {after}
    </>
  );
};

/**
 * E2 · Confirm your email (MOD-03-MOB-03). States: typing, wrong code (tries left from the
 * API), resend countdown (`resend_at`), locked (`until`), already registered (GAP-MOD03-47).
 * Confirm → `POST /v1/auth/email/verify`: a token pair opens the session and the member goes to
 * the step the API saved (rule 18); Resend → `email/start` again.
 */
export const EmailCodeScreen = () => {
  const sent = useSignUpStore((state) => state.sent);
  if (!sent) return <Redirect href="/email" />;
  return <EmailCode sent={sent} />;
};

const EmailCode = ({ sent }: { sent: SentCode }) => {
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const now = useNow();
  const [code, setCode] = useState('');
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);

  const resendIn = secondsUntil(sent.resendAt, now);
  const lockedFor = status?.kind === 'locked' ? secondsUntil(status.until, now) : 0;
  const complete = code.length === CODE_LENGTH;

  const confirm = async () => {
    tap();
    setBusy(true);
    let verified = false;
    try {
      const answer = await verifyCode(sent.email, code);
      if (answer.outcome === 'account_exists') {
        setStatus({ kind: 'exists' });
        return;
      }
      verified = true;
      const member = await session.begin(tokenPairOf(answer.tokens));
      useSignUpStore.getState().clear();
      router.replace(routeFor(destinationFor(member)) ?? FALLBACK_ROUTE);
    } catch (thrown) {
      if (verified) {
        // The code is used and the account exists, so neither Confirm nor Resend can help.
        // `begin` saves the refresh token before it asks who the member is: the entry route's
        // start-up restores the session from it and opens the saved step.
        useSignUpStore.getState().clear();
        router.replace('/');
        return;
      }
      const failure = toAppError(thrown);
      const refusal = codeRefusal(failure);
      setCode('');
      setStatus(
        refusal.kind === 'other' ? { kind: 'message', text: errorMessage(t, failure) } : refusal,
      );
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    tap();
    setBusy(true);
    try {
      await sendCode(sent.email);
      setCode('');
      setStatus(null);
    } catch (thrown) {
      const failure = toAppError(thrown);
      const resendAt = resendAfterRefusal(failure, Date.now());
      if (resendAt) useSignUpStore.getState().setSent({ ...sent, resendAt });
      else setStatus({ kind: 'message', text: errorMessage(t, failure) });
    } finally {
      setBusy(false);
    }
  };

  const changeEmail = () => {
    tap();
    if (router.canGoBack()) router.back();
    else router.replace('/email');
  };

  const locked = lockedFor > 0;
  // The countdowns tick in no live region; the end of a wait is said once instead: "Resend code"
  // when the resend wait ends, or when a lock ends with Resend already open. A lock that ends
  // while the resend wait runs has no wording of its own, so nothing is said for it.
  useAnnounceChange(resendIn === 0 && !locked ? t('auth.enterCode.resend') : null);
  const wrongText =
    status?.kind === 'wrong'
      ? status.triesLeft === null
        ? t('error.code_wrong')
        : fillMessage(
            t(
              status.triesLeft === 1
                ? 'auth.signUp.code.wrong.one'
                : 'auth.signUp.code.wrong.other',
            ),
            { count: status.triesLeft },
          )
      : null;

  return (
    <SignUpFrame
      step={2}
      title={t('auth.signUp.code.title')}
      body={<Body sent={sent} />}
      testID="signUpEmailCode"
      footer={
        <>
          {!complete ? (
            <Text
              variant="body-sm"
              muted
              className="text-center"
              testID="signUpEmailCode.incomplete"
            >
              {t('auth.enterCode.incomplete')}
            </Text>
          ) : null}
          <Button
            label={t('auth.signUp.code.submit')}
            disabled={!complete || busy || locked || status?.kind === 'exists'}
            onPress={() => void confirm()}
            testID="signUpEmailCode.continue"
          />
        </>
      }
    >
      <View className="gap-3">
        <OtpInput
          value={code}
          onChangeText={(next) => {
            setCode(next);
            if (status?.kind === 'wrong' || status?.kind === 'message') setStatus(null);
          }}
          length={CODE_LENGTH}
          accessibilityLabel={t('auth.signUp.code.label')}
          error={status?.kind === 'wrong' || locked}
          editable={!locked && status?.kind !== 'exists'}
          autoFocus
          testID="signUpEmailCode.input"
        />
        {wrongText ? <ErrorText testID="signUpEmailCode.wrong">{wrongText}</ErrorText> : null}
        {status?.kind === 'message' ? (
          <ErrorText testID="signUpEmailCode.error">{status.text}</ErrorText>
        ) : null}
        {locked ? (
          // The lock's start is said once, with the box's message; the timer is not a live region.
          <AlertBox message={t('error.locked')} testID="signUpEmailCode.locked">
            <Text
              variant="title"
              accessibilityLabel={`${t('auth.locked.timerLabel')} ${formatCountdown(lockedFor)}`}
            >
              {formatCountdown(lockedFor)}
            </Text>
          </AlertBox>
        ) : null}
        {status?.kind === 'exists' ? (
          <AlertBox message={t('auth.signUp.exists.body')} testID="signUpEmailCode.exists">
            {EXISTS_LINKS.filter((link) => link.route !== null).map((link) => (
              <TextLink
                key={link.key}
                label={t(link.key)}
                onPress={() => router.push(link.route as string)}
                testID={link.testID}
              />
            ))}
          </AlertBox>
        ) : null}
      </View>
      <View className="gap-1">
        {resendIn > 0 ? (
          <Text muted className="min-h-touch py-3" testID="signUpEmailCode.resendIn">
            {fillMessage(t('auth.enterCode.resendIn'), { time: formatCountdown(resendIn) })}
          </Text>
        ) : (
          <TextLink
            label={t('auth.enterCode.resend')}
            disabled={busy}
            onPress={() => void resend()}
            testID="signUpEmailCode.resend"
          />
        )}
        <TextLink
          label={t('auth.signUp.code.changeEmail')}
          onPress={changeEmail}
          testID="signUpEmailCode.changeEmail"
        />
      </View>
      <View className="gap-1 rounded-sm bg-sunken p-4">
        <Text className="font-title">{t('auth.signUp.code.helpTitle')}</Text>
        <Text variant="body-sm" muted>
          {t('auth.signUp.code.helpBody')}
        </Text>
      </View>
    </SignUpFrame>
  );
};
