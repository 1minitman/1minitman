import { Button, Text, useReduceMotion } from '@1minitman/ui-native';
import type { ComponentRef } from 'react';
import { Modal, Pressable, View, type Text as NativeText } from 'react-native';
import { ErrorText } from '@/components/feedback';
import { useFocusOnMount } from '@/lib/a11y-focus';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import type { SensitiveConsentKind } from '@/lib/privacy';

/**
 * LG6's step before a sensitive switch changes (P-1439; api-coordinator, 2 Jan 2027). Genotype
 * and faith are special-category data, so switching one on is an explicit consent: the purpose,
 * the Privacy Policy (a link, and the version the member is agreeing to when it is known) and
 * "I agree"; a bare toggle is not enough. The server stamps the version it records. Switching
 * one off asks first, saying the data is taken off the profile and deleted; the date it goes
 * (`erase_by`, known once withdrawn) is then shown on the switch.
 */
export const SensitiveConsentSheet = ({
  kind,
  turningOn,
  policyVersion,
  busy,
  failure,
  onConfirm,
  onPolicy,
  onClose,
}: {
  kind: SensitiveConsentKind;
  turningOn: boolean;
  /** The current Privacy Policy's version; null until read (the line is then left out). */
  policyVersion: string | null;
  busy: boolean;
  failure: string | null;
  onConfirm: () => void;
  onPolicy: () => void;
  onClose: () => void;
}) => {
  const t = useTranslate();
  const reduceMotion = useReduceMotion();
  const titleRef = useFocusOnMount<ComponentRef<typeof NativeText>>();
  const name = t(`lg6.kind.${kind}`);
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
        accessibilityLabel={t(turningOn ? 'lg6.on.cancel' : 'lg6.off.cancel')}
        onPress={onClose}
        testID="lg6.sheet.backdrop"
      />
      <View className="gap-3 rounded-t-lg bg-bg px-4 pb-8 pt-4" testID="lg6.sheet">
        <Text ref={titleRef} variant="title" accessibilityRole="header">
          {fillMessage(t(turningOn ? 'lg6.on.title' : 'lg6.off.title'), { kind: name })}
        </Text>
        {turningOn ? (
          <>
            <Text testID="lg6.sheet.purpose">{t('lg6.on.purpose')}</Text>
            {policyVersion ? (
              <Text muted testID="lg6.sheet.version">
                {fillMessage(t('lg6.on.version'), { version: policyVersion })}
              </Text>
            ) : null}
            <Pressable accessibilityRole="link" onPress={onPolicy} testID="lg6.sheet.policy">
              <Text className="font-title underline">{t('lg6.on.policy')}</Text>
            </Pressable>
          </>
        ) : (
          <Text testID="lg6.sheet.off">{t('lg6.off.bodyNoDate')}</Text>
        )}
        {failure ? <ErrorText testID="lg6.sheet.error">{failure}</ErrorText> : null}
        <Button
          label={t(turningOn ? 'lg6.on.agree' : 'lg6.off.confirm')}
          variant="primary"
          disabled={busy}
          onPress={onConfirm}
          testID="lg6.sheet.confirm"
        />
        <Button
          label={t(turningOn ? 'lg6.on.cancel' : 'lg6.off.cancel')}
          variant="ghost"
          disabled={busy}
          onPress={onClose}
          testID="lg6.sheet.cancel"
        />
      </View>
    </Modal>
  );
};
