import { Button, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Alert, Pressable, View } from 'react-native';
import { ErrorText } from '@/components/feedback';
import { useKeyedAction } from '@/lib/action-key';
import { CONVERSATIONS_KEY } from '@/lib/chats';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { REQUESTS_KEY, daysLeft, requestsCalls, type InboxRequest } from '@/lib/requests';
import { RemoteImage } from '@/components/remote-image';
import { avatarOf } from '@/lib/photo';
import { UpsellButton } from '@/components/upsell/upsell-button';

/**
 * Accept and Decline for one request (H7 and H8). Accept opens the conversation (D9), or first shows
 * the fair-use notice; at the open-conversations limit, or without `chat.full`, it says why, with
 * the refusal's upsell to D15 (P-1436). Decline asks first and closes it for both. A request already answered
 * (409 `not_pending`) or gone (404, P-1013 M15) reads the lists again. Never queued: offline both
 * are off. Each answer carries one `Idempotency-Key` (P-1168), kept when the member tries again, so
 * an answer that landed while its reply was lost comes back as it was, not as `not_pending`.
 */
export const useAnswerRequest = () => {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; text: string; upsell: string | null } | null>(
    null,
  );
  const [notice, setNotice] = useState<{ id: string; conversationId: string } | null>(null);
  const keyed = useKeyedAction();

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: REQUESTS_KEY });
    void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
  };
  const run = async (request: InboxRequest, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(request.id);
    setFailed(null);
    try {
      await work();
    } catch (thrown) {
      const error = toAppError(thrown);
      // P-1013 (TRX-789) M15: a request that is gone (404: withdrawn or expired) is refreshed away
      // too, as an answered one is.
      if (error.reason === 'not_pending' || error.status === 404) refresh();
      setFailed({
        id: request.id,
        text: error.reason === 'not_pending' ? t('requests.answered') : errorText(t, error),
        // P-1436: at the limit or without `chat.full`, the refusal names its upsell.
        upsell: error.upsell,
      });
    } finally {
      setBusy(null);
    }
  };
  const accept = (request: InboxRequest) =>
    run(request, async () => {
      const result = await keyed(`accept:${request.id}`, (key) =>
        requestsCalls.accept(request.id, key),
      );
      refresh();
      if (result.notice) setNotice({ id: request.id, conversationId: result.conversation_id });
      else router.push(`/chat/${result.conversation_id}`);
    });
  const decline = (request: InboxRequest, after?: () => void) =>
    Alert.alert(
      fillMessage(t('requests.declineTitle'), { name: request.sender.nickname }),
      t('requests.declineBody'),
      [
        { text: t('requests.cancel'), style: 'cancel' },
        {
          text: t('requests.decline'),
          style: 'destructive',
          onPress: () =>
            void run(request, async () => {
              await keyed(`decline:${request.id}`, (key) => requestsCalls.decline(request.id, key));
              refresh();
              after?.();
            }),
        },
      ],
    );
  return { accept, decline, busy, failed, notice };
};

/** One request: the sender's photo, name and age, the note, the days left, Accept and Decline. */
export const RequestCard = ({
  request,
  now,
  answer,
  onOpen,
}: {
  request: InboxRequest;
  now: number;
  answer: ReturnType<typeof useAnswerRequest>;
  onOpen?: () => void;
}) => {
  const t = useTranslate();
  const router = useRouter();
  const online = useIsOnline();
  const name = request.sender.nickname;
  const days = daysLeft(request.expires_at, now);
  const off = answer.busy !== null || online === false;
  const noticeHere = answer.notice?.id === request.id ? answer.notice : null;
  return (
    <View className="gap-2 border-b border-border py-3" testID={`requests.row.${request.id}`}>
      <Pressable
        className="flex-row items-center gap-3"
        accessibilityRole={onOpen ? 'button' : undefined}
        accessibilityLabel={[
          fillMessage(t('requests.nameAge'), { name, age: request.sender.age }),
          request.note,
          fillMessage(t('requests.daysLeftCount'), { days }),
        ].join(', ')}
        disabled={!onOpen}
        onPress={onOpen}
        testID={`requests.open.${request.id}`}
      >
        <View className="h-12 w-12 overflow-hidden rounded-full bg-border">
          {avatarOf(request.sender) ? (
            <RemoteImage {...avatarOf(request.sender)!} className="h-full w-full" />
          ) : null}
        </View>
        <View className="flex-1 gap-0.5">
          <Text className="font-title">
            {fillMessage(t('requests.nameAge'), { name, age: request.sender.age })}
          </Text>
          <Text variant="body-sm" numberOfLines={onOpen ? 3 : undefined}>
            {request.note}
          </Text>
          <Text variant="caption" muted>
            {fillMessage(t('requests.daysLeftCount'), { days })}
          </Text>
        </View>
      </Pressable>
      {noticeHere ? (
        <View className="gap-2">
          <Text muted testID={`requests.fairUse.${request.id}`}>
            {t('chat.fair_use')}
          </Text>
          <Button
            label={t('intro.toChat')}
            testID={`requests.toChat.${request.id}`}
            onPress={() => router.push(`/chat/${noticeHere.conversationId}`)}
          />
        </View>
      ) : (
        <View className="flex-row gap-2">
          <Button
            label={fillMessage(t('requests.acceptName'), { name })}
            className="flex-1"
            testID={`requests.accept.${request.id}`}
            disabled={off}
            onPress={() => void answer.accept(request)}
          />
          <Button
            label={fillMessage(t('requests.declineName'), { name })}
            variant="secondary"
            className="flex-1"
            testID={`requests.decline.${request.id}`}
            disabled={off}
            onPress={() => answer.decline(request)}
          />
        </View>
      )}
      {answer.failed?.id === request.id ? (
        <>
          <ErrorText testID={`requests.failed.${request.id}`}>{answer.failed.text}</ErrorText>
          <UpsellButton upsell={answer.failed.upsell} testID={`requests.upsell.${request.id}`} />
        </>
      ) : null}
    </View>
  );
};
