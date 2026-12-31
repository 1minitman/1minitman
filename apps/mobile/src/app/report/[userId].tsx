import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable, Switch, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { z } from 'zod';
import { ErrorText } from '@/components/feedback';
import { refusalText } from '@/components/profile/upload-status';
import { useConfig } from '@/lib/config';
import { isAppError, toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { uuidv7 } from '@/lib/id';
import { errorText, messageOr, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import {
  CHAT_CONTEXTS,
  REPORT_REASONS_KEY,
  reportCalls,
  reportContextOf,
  reportSubjectOf,
  SCREENSHOT_WAITS_MS,
  type ReportCreated,
  useHandedSheet,
} from '@/lib/safety';
import { useMediaUpload } from '@/lib/use-media-upload';
import { REPORT_DETAILS_MAX, REPORT_SCREENSHOTS_MAX } from '@1minitman/contracts';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { forgetMember } from '@/lib/forget-member';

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
 * Screenshots (P-0749): up to the public `reports.screenshots_max` (P-1027, TRX-803; at most the
 * contract's `REPORT_SCREENSHOTS_MAX`, none at 0), each an `evidence` upload through the
 * same pipeline as a profile photo (re-encoded to JPEG, no metadata); while one is still being
 * checked the API answers 409 `media_not_ready`, and Send tries again after `SCREENSHOT_WAITS_MS`
 * with the same key. "Visit Safety centre" waits for that screen (not shown). The opener passes
 * `userId`, `context` (`REPORT_CONTEXTS`), `name`, and `alsoBlock=1` from H4's "Block and report".
 * D13 (P-0868) reports a group message with `subjectType=group_message` and `subjectId`, `userId`
 * being its sender; D13A (P-0869) a group with `subjectType=group` and `subjectId` (the path's
 * `userId` is then the group's id and is not sent: the API names no member, and there is no one to
 * block, so "also block" is not offered); anything else reports the person.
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
    subjectType?: string;
    subjectId?: string;
  }>();
  const subject = reportSubjectOf(params.subjectType, params.subjectId);
  const userId = typeof params.userId === 'string' ? params.userId : null;
  const aboutGroup = subject?.type === 'group';
  const context = reportContextOf(params.context);
  // From the screen that opened H3, never from the link (P-1045): a link says "this member"
  // and ticks nothing.
  const handed = useHandedSheet(userId);
  const name = handed?.name?.trim() || null;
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
  const [alsoBlock, setAlsoBlock] = useState(handed?.alsoBlock === true);
  const [sent, setSent] = useState<ReportCreated | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(() => uuidv7());
  const sending = useRef(false);
  const [shots, setShots] = useState<string[]>([]);
  // P-1027 (TRX-803): the admin-managed cap from `GET /v1/config`; the contract's 5 is the ceiling.
  const shotsMax = Math.min(
    useConfig('reports.screenshots_max', z.number().int().min(0), REPORT_SCREENSHOTS_MAX),
    REPORT_SCREENSHOTS_MAX,
  );
  const shot = useMediaUpload((asset) =>
    setShots((list) =>
      list.includes(asset.media_id) || list.length >= shotsMax ? list : [...list, asset.media_id],
    ),
  );

  const who = name ?? t('h4.someone');
  const tooLong = lengthOf(details.trim()) > REPORT_DETAILS_MAX;

  const send = async () => {
    if (!userId || !context || !reasonKey || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const body = {
        userId: aboutGroup ? null : userId,
        context,
        reasonKey,
        details: details.trim() || null,
        includeMessages: fromChat && includeMessages,
        alsoBlock: !aboutGroup && alsoBlock,
        screenshotIds: shots,
        ...(subject ? { subject } : {}),
      };
      let made: ReportCreated | null = null;
      for (let attempt = 0; made === null; attempt += 1) {
        try {
          made = await reportCalls.report(body, key);
        } catch (thrown) {
          const wait = SCREENSHOT_WAITS_MS[attempt];
          if (!(isAppError(thrown) && thrown.reason === 'media_not_ready') || wait === undefined) {
            throw thrown;
          }
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
      setSent(made);
      setStep('sent');
      // An also-block hides the pair at once: every list read again.
      if (alsoBlock && !aboutGroup) {
        // Nothing of theirs stays cached (P-1044).
        forgetMember(queryClient, [userId]);
        void queryClient.invalidateQueries();
      }
    } catch (thrown) {
      failed();
      setError(
        isAppError(thrown) && thrown.reason === 'rate_limited'
          ? t('h3.limit')
          : isAppError(thrown) && thrown.reason === 'media_not_ready'
            ? t('h3.shots.pending')
            : errorText(t, toAppError(thrown)),
      );
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  if (!userId || !context) {
    return (
      <SafeAreaView className="flex-1 bg-bg px-4 pt-6" testID="screen.H3">
        <ErrorText testID="h3.invalid">{t('common.problemNoRef')}</ErrorText>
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
      <KeyboardSafe>
        <KeyboardScrollView contentContainerClassName="gap-4 px-4 pb-8 pt-6">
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
                    {errorText(t, toAppError(reasons.error))}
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
              {aboutGroup ? null : (
                <View className="min-h-touch flex-row items-center gap-3">
                  <Text className="flex-1">{fillMessage(t('h3.alsoBlock'), { name: who })}</Text>
                  <Switch
                    accessibilityLabel={fillMessage(t('h3.alsoBlock'), { name: who })}
                    value={alsoBlock}
                    onValueChange={setAlsoBlock}
                    testID="h3.alsoBlock"
                  />
                </View>
              )}
              <View className="gap-2" testID="h3.shots">
                {shots.map((id, index) => (
                  <View key={id} className="min-h-touch flex-row items-center gap-3">
                    <Text className="flex-1">
                      {fillMessage(t('h3.shots.item'), { n: index + 1 })}
                    </Text>
                    <Button
                      label={t('h3.shots.remove')}
                      accessibilityLabel={fillMessage(t('h3.shots.removeLabel'), {
                        n: index + 1,
                        count: shots.length,
                      })}
                      variant="ghost"
                      onPress={() => setShots((list) => list.filter((other) => other !== id))}
                      disabled={busy}
                      testID={`h3.shots.remove.${index + 1}`}
                    />
                  </View>
                ))}
                {shot.state && shot.busy ? (
                  <View className="flex-row items-center justify-between gap-2">
                    <Text muted testID="h3.shots.uploading">
                      {t('h3.shots.uploading')}
                    </Text>
                    {/* P-1185 (TRX-959): a screenshot stuck offline can be stopped. */}
                    <Button
                      label={t('h3.cancel')}
                      variant="ghost"
                      onPress={shot.cancel}
                      testID="h3.shots.cancel"
                    />
                  </View>
                ) : null}
                {shot.state?.phase === 'refused' || shot.state?.phase === 'failed' ? (
                  <ErrorText testID="h3.shots.error">
                    {shot.state.phase === 'refused'
                      ? refusalText(t, shot.state.refusal)
                      : errorText(t, shot.state.error)}
                  </ErrorText>
                ) : null}
                {shots.length < shotsMax ? (
                  <Button
                    label={fillMessage(t('h3.shots.add'), {
                      count: shots.length,
                      max: shotsMax,
                    })}
                    variant="secondary"
                    onPress={() => void shot.start('evidence')}
                    disabled={busy || shot.busy || !online}
                    testID="h3.shots.add"
                  />
                ) : null}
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
                disabled={busy || !online || tooLong || shot.busy}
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
              {alsoBlock && !aboutGroup ? (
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
        </KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );
}
