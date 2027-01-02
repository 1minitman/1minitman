import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useRef, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRuleCheck } from '@/lib/abuse-rule-pack';
import { CONVERSATIONS_KEY } from '@/lib/chats';
import { useConfig } from '@/lib/config';
import { discoveryCalls } from '@/lib/discovery';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, fieldErrorText, messageOr, useTranslate } from '@/lib/i18n';
import { uuidv7 } from '@/lib/id';
import { useIsOnline } from '@/lib/network';
import { ENTITLEMENTS_KEY, profileCalls } from '@/lib/profile';
import { NOTE_MAX_DEFAULT, NoteMaxSchema, perWeek, requestsCalls } from '@/lib/requests';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';
import { UpsellButton } from '@/components/upsell/upsell-button';
import { planUpsell } from '@/lib/upsell';

const length = (text: string) => Array.from(text.trim()).length;

/** Why D11 stopped: each has its own line; the composer is gone for all but `refused`. */
type Stop =
  | { kind: 'sent' }
  | { kind: 'quota'; used: number | null; limit: number | null }
  | { kind: 'exists' }
  | { kind: 'unavailable' }
  | { kind: 'notGold'; upsell: string | null };

/**
 * D11 Direct Spec (MOD-08-MOB-06, P-0815): a note of at most `direct_spec.note_max` characters to a
 * member, opening a request in their H7 (Gold, up to `direct_specs.per_week` a week). The counter
 * reads "n of 200 characters". Sending carries one idempotency key for this note, so trying again
 * after a failed connection never makes a second request; nothing is queued offline. The answers:
 * sent (always "pending" to the sender, even when it landed in their Filtered list, P-0782); the
 * week's Direct Specs used (402, with its figures); already talking (409); not available (404, which
 * never says why); a refused note keeps its text and says why (422). Without Gold it says Direct
 * Specs come with Gold, with "Get Gold" to D15 (P-1436). A reply to a
 * prompt waits for the answer's id (GAP-MOD08-66, P-0840); "Opening soon" for a country not open
 * yet has no signal (GAP-MOD08-65). A note the client rule pack refuses says so as it is typed
 * and cannot be sent (GAP-MOD09-12, P-1194): contact details in their own words, anything else as
 * the API's refusal would read; the API checks the note again anyway.
 */
export default function DirectSpecScreen() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline();
  const { userId, promptAnswerId } = useLocalSearchParams<{
    userId: string;
    promptAnswerId?: string;
  }>();
  const spec = useQuery({
    queryKey: ['discovery', 'spec', userId],
    queryFn: () => discoveryCalls.spec(userId),
  });
  const entitlements = useQuery({ queryKey: ENTITLEMENTS_KEY, queryFn: profileCalls.entitlements });
  const noteMax = useConfig('direct_spec.note_max', NoteMaxSchema, NOTE_MAX_DEFAULT);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const checkNote = useRuleCheck('dm_note');
  const [stop, setStop] = useState<Stop | null>(null);
  const key = useRef<string | null>(null);

  const name = spec.data?.nickname ?? '';
  // A reply to a prompt answer (P-0840): only one the member still shows; otherwise a plain note.
  const replyTo = promptAnswerId
    ? (spec.data?.prompts.find((prompt) => prompt.id === promptAnswerId) ?? null)
    : null;
  const week = perWeek(entitlements.data?.entitlements);
  const tooLong = length(note) > noteMax;
  // What the API would refuse (`safety_filter`), said before sending.
  const ruled = checkNote(note.trim());
  const ruledText =
    ruled === 'contact_details'
      ? fillMessage(t('error.field.contact_details'), { label: t('d11.noteLabel') })
      : ruled
        ? t('error.safety_filter')
        : null;

  const send = async () => {
    const text = note.trim();
    if (!text || tooLong || ruled || sending || online === false) return;
    key.current ??= uuidv7();
    setSending(true);
    setRefused(null);
    try {
      await requestsCalls.send({
        targetId: userId,
        note: text,
        idempotencyKey: key.current,
        promptAnswerId: replyTo?.id ?? null,
      });
      key.current = null;
      void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      setStop({ kind: 'sent' });
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'quota_exhausted')
        setStop({ kind: 'quota', used: error.used, limit: error.limit });
      else if (error.reason === 'conversation_exists') setStop({ kind: 'exists' });
      else if (error.reason === 'not_found') setStop({ kind: 'unavailable' });
      else if (error.reason === 'entitlement') setStop({ kind: 'notGold', upsell: error.upsell });
      else {
        // The same note again keeps its key; an edited note is a new Direct Spec. A 422 on the
        // note says what is wrong with it (P-1012, X2).
        setRefused(fieldErrorText(t, error, 'note', t('d11.noteLabel')) ?? errorText(t, error));
      }
    } finally {
      setSending(false);
    }
  };

  const frame = (body: ReactNode) => (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.D11">
      <Stack.Screen options={{ headerShown: false }} />
      <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
        <Button
          label={t('chat.back')}
          variant="ghost"
          testID="d11.back"
          onPress={() => router.back()}
        />
        <Text variant="title" className="flex-1" accessibilityRole="header" numberOfLines={1}>
          {name ? fillMessage(t('d11.titleTo'), { name }) : t('d11.title')}
        </Text>
      </View>
      <KeyboardSafe>
        <KeyboardScrollView contentContainerClassName="gap-4 px-4 py-4">{body}</KeyboardScrollView>
      </KeyboardSafe>
    </SafeAreaView>
  );

  if (spec.isPending || entitlements.isPending) {
    return frame(
      <View testID="d11.loading">
        <Skeleton className="h-32 w-full rounded" />
      </View>,
    );
  }
  if (spec.error)
    return frame(
      <Text muted testID="d11.unavailable">
        {t('d11.unavailable')}
      </Text>,
    );

  const ended = (testID: string, text: string, toChats = false, upsell: string | null = null) =>
    frame(
      <View className="gap-3">
        <Text accessibilityLiveRegion="polite" testID={testID}>
          {text}
        </Text>
        <UpsellButton upsell={upsell} variant="primary" testID="d11.upsell" />
        {toChats ? (
          <Button
            label={t('intro.toChats')}
            variant="secondary"
            testID="d11.toChats"
            onPress={() => router.replace('/(tabs)/chats')}
          />
        ) : (
          <Button
            label={t('d11.done')}
            variant="secondary"
            testID="d11.done"
            onPress={() => router.back()}
          />
        )}
      </View>,
    );

  if (stop?.kind === 'sent') return ended('d11.sent', fillMessage(t('d11.sent'), { name }));
  if (stop?.kind === 'quota') {
    return ended(
      'd11.quota',
      stop.used !== null && stop.limit !== null
        ? fillMessage(t('d11.quota'), { used: stop.used, limit: stop.limit })
        : t('d11.quotaPlain'),
    );
  }
  if (stop?.kind === 'exists') {
    return ended('d11.exists', fillMessage(t('d11.exists'), { name }), true);
  }
  if (stop?.kind === 'unavailable') return ended('d11.unavailable', t('d11.unavailable'));
  if (stop?.kind === 'notGold' || week === null) {
    // P-1436: the refusal's upsell, or Gold's when the member's plan shows none this week.
    const upsell = stop?.kind === 'notGold' ? stop.upsell : planUpsell('gold');
    return ended('d11.notGold', t('d11.notGold'), false, upsell);
  }

  return frame(
    <>
      {replyTo ? (
        <View className="gap-1 border-l-2 border-border pl-3" testID="d11.replyTo">
          <Text variant="caption" muted>
            {fillMessage(t('d11.replyingTo'), {
              prompt: messageOr(t, replyTo.text_key as MessageKey, 'pm8.prompt'),
            })}
          </Text>
          <Text variant="body-sm" numberOfLines={3}>
            {replyTo.kind === 'text' ? (replyTo.text ?? '') : t('spec.prompt.voice')}
          </Text>
        </View>
      ) : null}
      <Text muted testID="d11.week">
        {fillMessage(t('d11.week'), { count: week })}
      </Text>
      <TextField
        label={fillMessage(t('d11.note'), { name })}
        value={note}
        onChangeText={(next) => {
          setNote(next);
          setRefused(null);
          key.current = null;
        }}
        multiline
        testID="d11-msg"
        hint={fillMessage(t('intro.count'), { count: length(note), max: noteMax })}
        error={
          tooLong
            ? fillMessage(t('error.field.too_long'), { label: t('d11.noteLabel'), max: noteMax })
            : (refused ?? ruledText)
        }
      />
      {online === false ? (
        <Text variant="caption" muted testID="d11.offline">
          {t('d11.offline')}
        </Text>
      ) : null}
      <Button
        label={t('d11.send')}
        testID="d11.send"
        disabled={!note.trim() || tooLong || ruled !== null || sending || online === false}
        onPress={() => void send()}
      />
    </>,
  );
}
