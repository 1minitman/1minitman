import { Button, Text } from '@1minitman/ui-native';
import { ComposerTool } from './composer-tool';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { UploadStatus } from '@/components/profile/upload-status';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { useMediaUpload } from '@/lib/use-media-upload';
import type { Message } from '@/lib/thread';
import { RemoteImage } from '@/components/remote-image';

/**
 * D9's photo attach (P-0817): one photo at a time from the library, re-encoded with no metadata
 * like a profile photo (`chat_image`), up to `chat.images_per_message_max`. Each uploaded photo is a
 * chip that can be removed before sending; the upload's progress or refusal shows below.
 */
export const ImageAttach = ({
  images,
  max,
  disabled,
  onAdd,
  onRemove,
  compact = false,
}: {
  images: readonly string[];
  max: number;
  disabled: boolean;
  onAdd: (mediaId: string) => void;
  onRemove: (index: number) => void;
  /** P-1249: the add button as an icon, in the composer's one tool row (keyboard up). */
  compact?: boolean;
}) => {
  const t = useTranslate();
  const upload = useMediaUpload((asset) => onAdd(asset.media_id));
  const full = images.length >= max;
  return (
    <View className="gap-2">
      {images.length > 0 ? (
        <View className="flex-row flex-wrap gap-2" testID="chat.images">
          {images.map((mediaId, index) => (
            <Button
              key={mediaId}
              label={fillMessage(t('chat.image.chip'), { position: index + 1 })}
              accessibilityLabel={fillMessage(t('chat.image.remove'), { position: index + 1 })}
              variant="secondary"
              testID={`chat.image.${index}`}
              onPress={() => onRemove(index)}
            />
          ))}
        </View>
      ) : null}
      {compact ? (
        <ComposerTool
          icon="image"
          label={t('chat.image.add')}
          testID="chat.image.add"
          disabled={disabled || full || upload.busy}
          onPress={() => void upload.start('chat_image')}
        />
      ) : (
        <Button
          label={t('chat.image.add')}
          variant="ghost"
          testID="chat.image.add"
          disabled={disabled || full || upload.busy}
          onPress={() => void upload.start('chat_image')}
        />
      )}
      {full ? (
        <Text variant="caption" muted testID="chat.image.full">
          {fillMessage(t('chat.image.full'), { max })}
        </Text>
      ) : null}
      {upload.state && upload.state.phase !== 'done' ? (
        <UploadStatus state={upload.state} onDismiss={upload.dismiss} onCancel={upload.cancel} />
      ) : null}
    </View>
  );
};

/**
 * An image message's photos (P-0817): the signed addresses the API gives (valid for minutes; the
 * thread is read again when one fails to load). With data saver on they load only on tap
 * (plan §348). A photo the API cannot show (`url` null: removed, or not ready) says so.
 */
export const ImageGrid = ({
  message,
  dataSaver,
  onBroken,
  from = null,
}: {
  message: Pick<Message, 'id' | 'attachments'>;
  dataSaver: boolean;
  onBroken: () => void;
  /** The other member's name for their photos (P-1076); null for the member's own. */
  from?: string | null;
}) => {
  const t = useTranslate();
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  const ordered = [...message.attachments].sort((a, b) => a.position - b.position);
  return (
    <View className="flex-row flex-wrap gap-1" testID={`chat.photos.${message.id}`}>
      {ordered.map((attachment) => {
        const label = fillMessage(t(from ? 'chat.image.labelFrom' : 'chat.image.label'), {
          position: attachment.position + 1,
          count: ordered.length,
          ...(from ? { name: from } : {}),
        });
        if (!attachment.url) {
          return (
            <View
              key={attachment.id}
              className="h-32 w-32 items-center justify-center rounded bg-border"
              accessible
              accessibilityLabel={`${label}, ${t('chat.image.unavailable')}`}
              testID={`chat.photo.none.${attachment.id}`}
            >
              <Text variant="caption" muted>
                {t('chat.image.unavailable')}
              </Text>
            </View>
          );
        }
        if (dataSaver && !shown.has(attachment.id)) {
          return (
            <Pressable
              key={attachment.id}
              className="h-32 w-32 items-center justify-center rounded bg-border"
              accessibilityRole="button"
              accessibilityLabel={`${label}, ${t('chat.image.tapToLoad')}`}
              onPress={() => setShown((now) => new Set(now).add(attachment.id))}
              testID={`chat.photo.load.${attachment.id}`}
            >
              <Text variant="caption">{t('chat.image.tapToLoad')}</Text>
            </Pressable>
          );
        }
        return (
          <RemoteImage
            key={attachment.id}
            uri={attachment.url}
            accessibilityLabel={label}
            className="h-32 w-32 rounded"
            onError={onBroken}
            testID={`chat.photo.${attachment.id}`}
          />
        );
      })}
    </View>
  );
};
