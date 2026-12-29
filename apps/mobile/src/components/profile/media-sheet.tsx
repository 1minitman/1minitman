import { Button, Text, useReduceMotion } from '@1minitman/ui-native';
import { useState, type ComponentRef } from 'react';
import { Modal, Pressable, View, type Text as NativeText } from 'react-native';
import { ErrorText } from '@/components/feedback';
import { toAppError } from '@/lib/errors';
import { errorText, useTranslate } from '@/lib/i18n';
import { faceStatus, profileCalls, slotBadge, type FaceStatus } from '@/lib/profile';
import type { Me } from '@/lib/settings';
import { useFocusOnMount } from '@/lib/a11y-focus';

type MediaSlot = Me['media'][number];

/**
 * PM2 (MOD-04-MOB-02c, P-0670): one photo's or clip's sheet, opened from its slot on PM1. It says
 * where the file stands (checking, not yet verified, doesn't match you, review requested, not
 * approved) and offers what the API allows: make a photo the main one, ask for a review of a
 * mismatch (once, rule 10), delete. The main photo is not deleted (rule 11): the sheet says so
 * and offers to make the next photo main first. Adding a photo or clip waits for the picker
 * (P-0668), so empty slots open nothing yet.
 */
export const MediaSheet = ({
  slot,
  position,
  nextPhoto,
  disabled,
  onChanged,
  onDeleted,
  onClose,
}: {
  slot: MediaSlot;
  /** The slot's place in its kind, from 1. */
  position: number;
  /** The photo that would become main if this main photo is to go; null when there is none. */
  nextPhoto: MediaSlot | null;
  /** Offline: nothing can change. */
  disabled: boolean;
  /** Something changed: the member is read again. */
  onChanged: () => void;
  /** Deleted, restorable until `undoUntil`. */
  onDeleted: (slot: MediaSlot, undoUntil: string) => void;
  onClose: () => void;
}) => {
  // P-1077 (1MM-STD-03 section 7.3): with reduced motion the sheet fades in, never slides.
  const reduceMotion = useReduceMotion();
  // P-1076: the sheet's heading takes the screen reader's focus when it opens.
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const t = useTranslate();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [explainMain, setExplainMain] = useState(false);
  const badge = slotBadge(slot);
  const face: FaceStatus = faceStatus(slot);
  const isPhoto = slot.kind === 'photo';
  const usable = slot.status === 'active' && badge !== 'rejected';

  const act = async (run: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await run();
    } catch (thrown) {
      setFailure(errorText(t, toAppError(thrown)));
    } finally {
      setBusy(false);
    }
  };

  const status =
    badge === 'rejected'
      ? t('pm2.status.rejected')
      : badge === 'failed'
        ? t('pm2.status.failed')
        : badge === 'checking'
          ? t('pm2.status.checking')
          : isPhoto
            ? t(`pm2.status.${face}`)
            : null;

  return (
    <Modal
      transparent
      animationType={reduceMotion ? 'fade' : 'slide'}
      onRequestClose={onClose}
      visible
    >
      <Pressable
        className="flex-1 bg-black/40"
        accessibilityRole="button"
        accessibilityLabel={t('pm2.close')}
        onPress={onClose}
        testID="pm2.backdrop"
      />
      <View className="gap-3 rounded-t-lg bg-bg px-4 pb-8 pt-4" testID="pm2">
        <Text ref={titleRef} variant="title" accessibilityRole="header">
          {`${t(`pm1.${slot.kind}`)} ${position}`}
        </Text>
        {status ? (
          <Text muted testID="pm2.status" accessibilityLiveRegion="polite">
            {status}
          </Text>
        ) : null}
        {failure ? <ErrorText testID="pm2.error">{failure}</ErrorText> : null}

        {explainMain ? (
          <View className="gap-2" testID="pm2.mainExplain">
            <Text>{t('pm2.main.cannotDelete')}</Text>
            {nextPhoto ? (
              <Button
                label={t('pm2.main.makeNext')}
                variant="secondary"
                testID="pm2.makeNextMain"
                disabled={busy || disabled}
                onPress={() =>
                  void act(async () => {
                    await profileCalls.makeMain(nextPhoto.media_id);
                    onChanged();
                    onClose();
                  })
                }
              />
            ) : null}
          </View>
        ) : null}

        {isPhoto && !slot.is_main && usable ? (
          <Button
            label={t('pm2.makeMain')}
            variant="secondary"
            testID="pm2.makeMain"
            disabled={busy || disabled}
            onPress={() =>
              void act(async () => {
                await profileCalls.makeMain(slot.media_id);
                onChanged();
                onClose();
              })
            }
          />
        ) : null}
        {face === 'noMatch' ? (
          <Button
            label={t('pm2.review')}
            variant="secondary"
            testID="pm2.review"
            disabled={busy || disabled}
            onPress={() =>
              void act(async () => {
                await profileCalls.requestReview(slot.media_id);
                onChanged();
              })
            }
          />
        ) : null}
        <Button
          label={t('pm2.delete')}
          variant="ghost"
          testID="pm2.delete"
          disabled={busy || disabled}
          onPress={() => {
            if (slot.is_main) {
              setExplainMain(true);
              return;
            }
            void act(async () => {
              const undoUntil = await profileCalls.remove(slot.media_id);
              onDeleted(slot, undoUntil);
              onClose();
            });
          }}
        />
        <Button label={t('pm2.close')} variant="ghost" testID="pm2.close" onPress={onClose} />
      </View>
    </Modal>
  );
};
