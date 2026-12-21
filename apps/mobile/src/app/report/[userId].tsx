import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable, ScrollView, Switch, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { isAppError, messageKeyFor, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { uuidv7 } from '@/lib/id';
import { messageOr, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import {
  CHAT_CONTEXTS,
  REPORT_REASONS_KEY,
  reportCalls,
  reportContextOf,
  type ReportCreated,
} from '@/lib/safety';
import { REPORT_DETAILS_MAX } from '@1minitman/contracts';

type Step = 'reason' | 'details' | 'sent';

/** Code points, as the API counts `details`. */
const lengthOf = (text: string) => Array.from(text).length;

/**
 * H3 Report a person (MOD-09-MOB-02, P-0748, TRX-525; plan §7 row 1). Three steps: the reason (a
 * radio group from `GET /v1/options/report-reasons`, with "a person reviews this within the hour"
 * as text where `human_within_1h`), the details (optional, at most 1,000, the limit announced;
 * "attach the last messages" only from a conversation; "also block"), then sent with the
 * reference. Online only: a report is never queued, so offline Send is off and says why. One
 * `Idempotency-Key` per report, kept across retries. The reported person is never told (rule 1).
 * Screenshots are P-0749; "Visit Safety centre" waits for that screen (not shown). The opener passes
 * `userId`, `context` (`REPORT_CONTEXTS`), `name`, and `alsoBlock=1` from H4's "Block and report".
 */
export default function Report() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const select = useHaptic('selection');
  const failed = useHaptic('error');
  const params = useLocalSearchParams<{
    userId?: string;
    context?: string;
    name?: string;
    alsoBlock?: string;
  }>();
  const userId = typeof params.userId === 'string' ? params.userId : null;
  const context = reportContextOf(params.context);
  const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : null;
  const fromChat = context !== null && CHAT_CONTEXTS.includes(context);

  const reasons = useQuery({
    queryKey: REPORT_REASONS_KEY,
    queryFn: reportCalls.reasons,
    enabled: userId !== null && context !== null,
  });
  const [step, setStep] = useState<Step>('reason');
  const [reasonKey, setReasonKey] = useState<string | null>(null);
  const [details, setDetails] = useState('');
  const [includeMessages, setIncludeMessages] = useState(true);
  const [alsoBlock, setAlsoBlock] = useState(params.alsoBlock === '1');
  const [sent, setSent] = useState<ReportCreated | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(() => uuidv7());
  const sending = useRef(false);

  const who = name ?? t('h4.someone');
  const tooLong = lengthOf(details.trim()) > REPORT_DETAILS_MAX;

  const send = async () => {
    if (!userId || !context || !reasonKey || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const made = await reportCalls.report(
        {
          userId,
          context,
          reasonKey,
          details: details.trim() || null,
          includeMessages: fromChat && includeMessages,
          alsoBlock,
        },
        key,
      );
      setSent(made);
      setStep('sent');
      // An also-block hides the pair at once: every list read again.
      if (alsoBlock) void queryClient.invalidateQueries();
    } catch (thrown) {
      failed();
      setError(
        isAppError(thrown) && thrown.reason === 'rate_limited'
          ? t('h3.limit')
          : messageOr(t, messageKeyFor(toAppError(thrown)), 'error.internal'),
      );
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  if (!userId || !context) {
    return (
      <SafeAreaView className="flex-1 bg-bg px-4 pt-6" testID="screen.H3">
        <ErrorText testID="h3.invalid">{t('error.internal')}</ErrorText>
        <Button
          label={t('h3.done')}
          variant="ghost"
          onPress={() => router.back()}
          testID="h3.close"
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.H3">
      <ScrollView contentContainerClassName="gap-4 px-4 pb-8 pt-6">
        {step === 'reason' ? (
          <>
            <Text variant="h2" accessibilityRole="header">
              {fillMessage(t('h3.title'), { name: who })}
            </Text>
            <Text muted>{t('h3.private')}</Text>
            {reasons.data ? (
              <View accessibilityRole="radiogroup" accessibilityLabel={t('h3.reason')}>
                {reasons.data.map((reason) => {
                  const on = reason.key === reasonKey;
                  return (
                    <Pressable
                      key={reason.key}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: on }}
                      onPress={() => {
                        if (on) return;
                        select();
                        setReasonKey(reason.key);
                      }}
                      className="min-h-touch flex-row items-center justify-between gap-3 border-b border-border py-2"
                      testID={`h3.reason.${reason.key}`}
                    >
                      <View className="flex-1">
                        <Text>{messageOr(t, reason.label_key as MessageKey, 'h3.reason')}</Text>
                        {reason.human_within_1h ? (
                          <Text variant="caption" muted testID={`h3.reason.${reason.key}.fast`}>
                            {t('h3.withinHour')}
                          </Text>
                        ) : null}
                      </View>
                      <View
                        className={`h-5 w-5 rounded-full border-2 border-fg ${on ? 'bg-fg' : ''}`}
                        importantForAccessibility="no"
                      />
                    </Pressable>
                  );
                })}
              </View>
            ) : reasons.error ? (
              <View className="gap-2">
                <ErrorText testID="h3.reasons.error">
                  {messageOr(t, messageKeyFor(toAppError(reasons.error)), 'error.internal')}
                </ErrorText>
                <Button
                  label={t('common.retry')}
                  variant="secondary"
                  onPress={() => void reasons.refetch()}
                  testID="h3.reasons.retry"
                />
              </View>
            ) : (
              <View className="gap-2" testID="h3.reasons.loading">
                <Skeleton className="h-11 w-full rounded" />
                <Skeleton className="h-11 w-full rounded" />
              </View>
            )}
            <Button
              label={t('h3.next')}
              onPress={() => setStep('details')}
              disabled={reasonKey === null}
              testID="h3.next"
            />
            <Button
              label={t('h3.cancel')}
              variant="ghost"
              onPress={() => router.back()}
              testID="h3.cancel"
            />
          </>
        ) : step === 'details' ? (
          <>
            <Text variant="h2" accessibilityRole="header">
              {t('h3.details.title')}
            </Text>
            <TextField
              label={t('h3.details')}
              value={details}
              onChangeText={setDetails}
              multiline
              placeholder={t('h3.details.placeholder')}
              hint={fillMessage(t('h3.details.count'), {
                count: lengthOf(details.trim()),
                max: REPORT_DETAILS_MAX,
              })}
              error={
                tooLong
                  ? fillMessage(t('error.field.too_long'), {
                      label: t('h3.details'),
                      max: REPORT_DETAILS_MAX,
                    })
                  : null
              }
              testID="h3.details"
            />
            {fromChat ? (
              <View className="min-h-touch flex-row items-center gap-3">
                <Text className="flex-1">{t('h3.includeMessages')}</Text>
                <Switch
                  accessibilityLabel={t('h3.includeMessages')}
                  value={includeMessages}
                  onValueChange={setIncludeMessages}
                  testID="h3.includeMessages"
                />
              </View>
            ) : null}
            <View className="min-h-touch flex-row items-center gap-3">
              <Text className="flex-1">{fillMessage(t('h3.alsoBlock'), { name: who })}</Text>
              <Switch
                accessibilityLabel={fillMessage(t('h3.alsoBlock'), { name: who })}
                value={alsoBlock}
                onValueChange={setAlsoBlock}
                testID="h3.alsoBlock"
              />
            </View>
            {!online ? (
              <Text muted testID="h3.offline">
                {t('h3.offline')}
              </Text>
            ) : null}
            {error ? <ErrorText testID="h3.error">{error}</ErrorText> : null}
            <Button
              label={t(error ? 'common.retry' : 'h3.send')}
              onPress={() => void send()}
              disabled={busy || !online || tooLong}
              testID="h3.send"
            />
            <Button
              label={t('h3.back')}
              variant="ghost"
              onPress={() => setStep('reason')}
              disabled={busy}
              testID="h3.back"
            />
          </>
        ) : (
          <View className="gap-4" testID="h3.sent">
            <Text variant="h2" accessibilityRole="header">
              {t('h3.sent.title')}
            </Text>
            <Text>{t('h3.sent.body')}</Text>
            {sent ? (
              <Text selectable testID="h3.sent.ref">
                {fillMessage(t('h3.sent.ref'), { ref: sent.public_ref })}
              </Text>
            ) : null}
            {alsoBlock ? (
              <Text muted testID="h3.sent.blocked">
                {fillMessage(t('h4.blocked.title'), { name: who })}
              </Text>
            ) : null}
            <Button
              label={t('h3.done')}
              onPress={() => (alsoBlock ? router.replace('/chats') : router.back())}
              testID="h3.done"
            />
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
