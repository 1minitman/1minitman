import { Button, PairMark, Text, useThemeColor } from '@1minitman/ui-native';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText, useAnnounce } from '@/components/feedback';
import { isSignInId, linkHint, securityCalls, type SignInAnswer } from '@/lib/auth/security';
import { session } from '@/lib/auth/session';
import { linkFor } from '@/lib/auth/sign-in-links';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';

type Outcome = 'asking' | 'was_me' | 'not_me';

/**
 * PM6 New sign-in: was this you? (MOD-03-MOB-08; board M-PM6), opened from N18's alert with the
 * sign-in's id and, as display-only hints, its device and city (N18's own params). The id must be
 * well formed; the hints are cleaned, capped and shown as plain text; the server's answer decides
 * everything. "It wasn't me" ends every session, this one too, and retires the password until it
 * is reset (rule 12, GAP-MOD03-48), so the phone signs out and "Set a new password" opens R1.
 * Nothing in the app opens PM6 until MOD-11's push handling passes N18's link on. Left out
 * (GAP-MOD03-100): the sign-in's date and how it signed in (no answer carries them).
 */
export default function NewSignIn() {
  const t = useTranslate();
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string; device?: string; city?: string }>();
  const id = isSignInId(params.id) ? params.id : null;
  const device = linkHint(params.device);
  const city = linkHint(params.city);
  const [outcome, setOutcome] = useState<Outcome>('asking');
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // P-1013 (TRX-789) cosmetic: answered already (409 `already_answered`, from another device or an
  // earlier tap). No read gives the answer, so the question is closed: both answers are off and
  // Done closes the screen.
  const [answered, setAnswered] = useState(false);
  const inverseFg = useThemeColor('inverse-fg');
  const reset = linkFor('forgot');
  const report = linkFor('safetyReport');

  const confirmation =
    outcome === 'was_me'
      ? t('newSignIn.confirmed')
      : outcome === 'not_me'
        ? t('newSignIn.securedTitle')
        : null;
  // The outcome replaces the question: said once (iOS has no live regions).
  // "Was me" is said by its live-region line (P-1076); "not me" replaces the screen, so said here.
  useAnnounce(outcome === 'not_me' ? confirmation : null);

  const answer = async (choice: SignInAnswer) => {
    if (busy || !id) return;
    setBusy(true);
    setFailure(null);
    try {
      await securityCalls.answerSignIn(id, choice);
      setOutcome(choice);
      // The server has ended this session too: the phone lets go of it as well.
      if (choice === 'not_me') await session.signOut();
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'already_answered') setAnswered(true);
      setFailure(errorText(t, error));
    } finally {
      setBusy(false);
    }
  };

  const secured = outcome === 'not_me';
  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));
  const facts = [
    device ? ([t('newSignIn.device'), device] as const) : null,
    city
      ? ([t('newSignIn.where'), fillMessage(t('newSignIn.whereValue'), { city })] as const)
      : null,
  ].filter((fact): fact is readonly [string, string] => fact !== null);

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="newSignIn">
      <ScrollView contentContainerClassName="grow px-4 pb-4">
        <AuthHeader onBack={close} close />
        {id === null ? (
          <View className="mt-6">
            <ErrorText testID="newSignIn.badLink">{t('error.not_found')}</ErrorText>
          </View>
        ) : (
          <>
            {device ? (
              <View
                accessible
                accessibilityLabel={t('newSignIn.alert')}
                className="mt-1 flex-row gap-2.5 rounded-xl bg-surface px-3 py-2.5"
                testID="newSignIn.alertCard"
              >
                <View className="h-9 w-9 items-center justify-center rounded bg-inverse-bg">
                  <PairMark height={22} color={inverseFg} />
                </View>
                <View className="flex-1">
                  <Text variant="caption" className="font-title">
                    {t('newSignIn.alertApp')}
                  </Text>
                  <Text variant="body-sm" className="font-title">
                    {t('n18.title')}
                  </Text>
                  <Text variant="body-sm" muted>
                    {fillMessage(t('n18.body'), { device, city: city ?? t('n18.city.unknown') })}
                  </Text>
                </View>
              </View>
            ) : null}

            <Text
              variant="label"
              className={`mt-5 ${secured ? 'text-success' : 'text-fg-2'}`}
              testID="newSignIn.caps"
            >
              {secured ? t('newSignIn.securedCaps') : t('newSignIn.caps')}
            </Text>
            <Text variant="h1" accessibilityRole="header" className="mt-2">
              {secured ? t('newSignIn.securedTitle') : t('newSignIn.title')}
            </Text>
            {facts.length > 0 ? (
              <View
                className="mt-4 rounded border border-border px-3.5 py-1"
                testID="newSignIn.facts"
              >
                {facts.map(([label, value], index) => (
                  <View
                    key={label}
                    className={`flex-row justify-between gap-3 py-2.5 ${index ? 'border-t border-border' : ''}`}
                  >
                    <Text variant="body-sm" muted>
                      {label}
                    </Text>
                    <Text variant="body-sm" className="flex-1 text-right font-title">
                      {value}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {secured ? (
              <View className="mt-4 gap-2" testID="newSignIn.done">
                {[
                  device ? fillMessage(t('newSignIn.securedDevice'), { device }) : null,
                  t('newSignIn.securedOthers'),
                  t('newSignIn.securedPassword'),
                ]
                  .filter((line): line is string => line !== null)
                  .map((line) => (
                    <Text key={line} variant="body-sm" className="font-title">
                      {`✓ ${line}`}
                    </Text>
                  ))}
              </View>
            ) : null}
            {outcome === 'was_me' ? (
              <Text
                className="mt-4 rounded border border-border p-3 font-title text-success"
                accessibilityLiveRegion="polite"
                testID="newSignIn.confirmed"
              >
                {t('newSignIn.confirmed')}
              </Text>
            ) : null}
            {failure ? (
              <View className="mt-4">
                <ErrorText testID="newSignIn.error">{failure}</ErrorText>
              </View>
            ) : null}

            <View className="flex-1" />
            <View className="mt-6 gap-2">
              {outcome === 'asking' ? (
                <>
                  <Button
                    label={t('newSignIn.yes')}
                    testID="newSignIn.yes"
                    disabled={busy || answered}
                    onPress={() => void answer('was_me')}
                  />
                  <Button
                    label={t('newSignIn.no')}
                    variant="secondary"
                    testID="newSignIn.no"
                    disabled={busy || answered}
                    onPress={() => void answer('not_me')}
                  />
                </>
              ) : null}
              {outcome === 'asking' && answered ? (
                <Button
                  label={t('newSignIn.done')}
                  variant="secondary"
                  testID="newSignIn.answeredDone"
                  onPress={close}
                />
              ) : null}
              {secured && reset ? (
                <Button
                  label={t('newSignIn.setPassword')}
                  testID="newSignIn.setPassword"
                  onPress={() => router.replace(reset as Href)}
                />
              ) : null}
              {secured && report ? (
                <Button
                  label={t('newSignIn.report')}
                  variant="ghost"
                  testID="newSignIn.report"
                  onPress={() => router.push(report as Href)}
                />
              ) : null}
              {outcome === 'was_me' ? (
                <Button
                  label={t('newSignIn.done')}
                  variant="secondary"
                  testID="newSignIn.doneButton"
                  onPress={() => router.replace('/')}
                />
              ) : null}
            </View>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
