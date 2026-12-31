import { Button, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText } from '@/components/feedback';
import { UndoToast } from '@/components/undo-toast';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import { blockCalls, blockSurfaceOf, noteBlocked, noteUnblocked, type Block } from '@/lib/safety';
import { handOffSheet, useHandedSheet } from '@/lib/safety';
import { forgetMember } from '@/lib/forget-member';

/**
 * H4 Block (MOD-09-MOB-01, P-0747, TRX-524; plan §7 row 2): a sheet. Confirm ("Block {name}",
 * the `warning` haptic), then blocked, with the Undo toast until `undo_until`, then the way out.
 * Instant and silent (rule 9). Online only: it is never queued, so offline the button is off and
 * says why. A double tap sends once (the API also answers an existing block with 200).
 * "Block and report" opens H3 with "also block" set (rule 7, P-0748); "Blocked list" opens H5 (P-0751). The opener passes `userId`, the `surface` it is (`BLOCK_SURFACES`) and the `name` to show.
 */
export default function BlockSheet() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const warn = useHaptic('warning');
  const select = useHaptic('selection');
  const params = useLocalSearchParams<{ userId?: string; surface?: string }>();
  const surface = blockSurfaceOf(params.surface);
  const userId = typeof params.userId === 'string' ? params.userId : null;
  // From the screen that opened H4, never from the link (P-1045): a link says "this member".
  const name = useHandedSheet(userId)?.name?.trim() || null;
  const [block, setBlock] = useState<Block | null>(null);
  const [undoOpen, setUndoOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);

  const say = (thrown: unknown) => setError(errorText(t, toAppError(thrown)));

  const confirm = async () => {
    if (!userId || !surface || sending.current) return;
    sending.current = true;
    warn();
    setBusy(true);
    setError(null);
    try {
      const made = await blockCalls.block(userId, surface);
      noteBlocked(userId);
      setBlock(made);
      setUndoOpen(true);
      // The pair stop seeing each other at once: nothing of theirs stays cached (P-1044), and
      // every list is read again.
      forgetMember(queryClient, [userId]);
      void queryClient.invalidateQueries();
    } catch (thrown) {
      say(thrown);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const undo = async () => {
    if (!block || sending.current) return;
    sending.current = true;
    select();
    setBusy(true);
    setError(null);
    try {
      await blockCalls.unblock(block.id);
      if (userId) noteUnblocked(userId);
      void queryClient.invalidateQueries();
      router.back();
    } catch (thrown) {
      say(thrown);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const expire = useCallback(() => setUndoOpen(false), []);
  const who = name ?? t('h4.someone');

  return (
    <SafeAreaView edges={['bottom']} className="flex-1 bg-bg px-4 pt-4" testID="screen.H4">
      {!userId || !surface ? (
        <View className="gap-3">
          <ErrorText testID="h4.invalid">{t('common.problemNoRef')}</ErrorText>
          <Button
            label={t('h4.cancel')}
            variant="ghost"
            onPress={() => router.back()}
            testID="h4.cancel"
          />
        </View>
      ) : block ? (
        <View className="gap-4" testID="h4.blocked">
          <Text variant="h3" accessibilityRole="header">
            {fillMessage(t('h4.blocked.title'), { name: who })}
          </Text>
          <Text muted>{t('h4.blocked.body')}</Text>
          {undoOpen ? (
            <UndoToast
              message={fillMessage(t('h4.blocked.title'), { name: who })}
              undoLabel={t('h4.undo')}
              until={block.undo_until}
              onUndo={() => void undo()}
              onExpire={expire}
              disabled={busy || !online}
              testID="h4.toast"
            />
          ) : null}
          <Button
            label={t('h4.backToChats')}
            onPress={() => router.replace('/chats')}
            testID="h4.backToChats"
          />
          {/* H5 (P-0751). */}
          <Button
            label={t('h4.blockedList')}
            variant="ghost"
            onPress={() => router.replace('/settings/blocked')}
            testID="h4.blockedList"
          />
        </View>
      ) : (
        <View className="gap-4" testID="h4.confirm">
          <Text variant="h3" accessibilityRole="header">
            {fillMessage(t('h4.title'), { name: who })}
          </Text>
          <Text muted>{t('h4.body')}</Text>
          {!online ? (
            <Text muted testID="h4.offline">
              {t('h4.offline')}
            </Text>
          ) : null}
          <Button
            label={fillMessage(t('h4.confirm'), { name: who })}
            onPress={() => void confirm()}
            disabled={busy || !online}
            testID="h4.block"
          />
          {/* H3 files the report with also_block (rule 7, P-0748). */}
          <Button
            label={t('h4.blockAndReport')}
            variant="secondary"
            onPress={() => {
              handOffSheet(userId, { name, alsoBlock: true });
              router.replace({
                pathname: '/report/[userId]',
                params: { userId, context: 'block_sheet' },
              });
            }}
            disabled={busy}
            testID="h4.blockAndReport"
          />
          <Button
            label={t('h4.cancel')}
            variant="ghost"
            onPress={() => router.back()}
            testID="h4.cancel"
          />
        </View>
      )}
      {error ? <ErrorText testID="h4.error">{error}</ErrorText> : null}
    </SafeAreaView>
  );
}
