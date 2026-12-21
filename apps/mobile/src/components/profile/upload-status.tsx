import { Button, Text } from '@1minitman/ui-native';
import { View } from 'react-native';
import { ErrorText } from '@/components/feedback';
import { messageKeyFor } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import type { Refusal, UploadState } from '@/lib/media-upload';

const MB = 1_000_000;

/** Why a file was refused, in words (PM1's, reused by H3's screenshots). */
export const refusalText = (t: ReturnType<typeof useTranslate>, refusal: Refusal): string => {
  switch (refusal.reason) {
    case 'unreadable':
      return t('pm1.upload.refused.unreadable');
    case 'unsupported_type':
      return t('pm1.upload.refused.unsupported_type');
    case 'too_large':
      return fillMessage(t('pm1.upload.refused.too_large'), {
        mb: Math.floor(refusal.limit / MB),
      });
    case 'too_long':
      return fillMessage(t('pm1.upload.refused.too_long'), {
        seconds: Math.round(refusal.limit / 1000),
      });
    case 'unavailable':
      return t('pm1.upload.refused.unavailable');
  }
};

/**
 * Where PM1's add stands (P-0668): getting the file ready, the upload's progress, the finish,
 * then "added, being checked"; or why it was refused or failed, with a way to dismiss it. The
 * progress is announced politely, never on every byte: only the line's text changes.
 */
export const UploadStatus = ({
  state,
  onDismiss,
}: {
  state: UploadState;
  onDismiss: () => void;
}) => {
  const t = useTranslate();
  if (state.phase === 'refused' || state.phase === 'failed') {
    const text =
      state.phase === 'refused'
        ? refusalText(t, state.refusal)
        : messageOr(t, messageKeyFor(state.error), 'error.internal');
    return (
      <View className="mt-3 gap-2" testID="pm1.upload.error">
        <ErrorText testID="pm1.upload.refusal">{text}</ErrorText>
        <Button
          variant="ghost"
          label={t('pm1.upload.dismiss')}
          onPress={onDismiss}
          testID="pm1.upload.dismiss"
        />
      </View>
    );
  }
  const line =
    state.phase === 'preparing'
      ? t('pm1.upload.preparing')
      : state.phase === 'uploading'
        ? fillMessage(t('pm1.upload.uploading'), { percent: Math.round(state.progress * 100) })
        : state.phase === 'finishing'
          ? t('pm1.upload.finishing')
          : t('pm1.upload.done');
  return (
    <Text
      variant="body-sm"
      muted
      className="mt-3"
      accessibilityLiveRegion="polite"
      testID={`pm1.upload.${state.phase}`}
    >
      {line}
    </Text>
  );
};
