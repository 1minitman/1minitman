import type { MessageKey } from '@1minitman/i18n';
import { Button, Text, useThemeColor } from '@1minitman/ui-native';
import { useState } from 'react';
import { TextInput, View } from 'react-native';
import { ErrorText } from '@/components/feedback';
import { useKeyedAction } from '@/lib/action-key';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, fieldErrorText, useTranslate } from '@/lib/i18n';
import { APPEAL_MAX, appealSendable, codePoints, type Appeal } from '@/lib/standing';

/**
 * Refusals that end the appeal (P-1028 (TRX-804) M12): 409 `already_requested` (one was sent,
 * perhaps from another device) and 410 `window_closed`. Each has its own appeal copy, not the
 * generic wording ("too late to undo that").
 */
export type AppealEnd = 'already_requested' | 'window_closed';
export const APPEAL_END_KEY = {
  already_requested: 'h6.appeal.already',
  window_closed: 'h6.appeal.closed',
} as const satisfies Record<AppealEnd, MessageKey>;
const isAppealEnd = (reason: string): reason is AppealEnd => Object.hasOwn(APPEAL_END_KEY, reason);

/**
 * The member's side of a decision (H6 "Tell us your side", AS1 "Tell us your side · optional";
 * P-0715): one text, 1–1500 code points (the contract's `AppealTextSchema`, coordinator ruling on
 * GAP-MOD05-05), sent once. Offline, it cannot be sent. When the API says the appeal is over
 * (`AppealEnd`), `onEnded` lets the screen re-read the status and close the form. The same text
 * sent again keeps its `Idempotency-Key` (P-1168), so a retry after a lost answer gets the appeal
 * that was filed, not `already_requested`.
 */
export const AppealForm = ({
  title,
  sendLabel,
  disabled,
  send,
  onSent,
  onEnded,
  onCancel,
  testID,
}: {
  title: string;
  sendLabel: string;
  disabled: boolean;
  send: (text: string, key: string) => Promise<Appeal>;
  onSent: (appeal: Appeal) => void;
  onEnded?: (end: AppealEnd) => void;
  onCancel?: () => void;
  testID: string;
}) => {
  const t = useTranslate();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const keyed = useKeyedAction();

  const submit = async () => {
    if (!appealSendable(text) || sending) return;
    setSending(true);
    setFailure(null);
    try {
      const body = text.trim();
      onSent(await keyed(`appeal:${body}`, (key) => send(body, key)));
    } catch (thrown) {
      // A 422 on the text says what is wrong with it (P-1012, X2); anything else, the refusal's.
      const error = toAppError(thrown);
      if (isAppealEnd(error.reason)) {
        setFailure(t(APPEAL_END_KEY[error.reason]));
        onEnded?.(error.reason);
        return;
      }
      setFailure(fieldErrorText(t, error, 'text', title) ?? errorText(t, error));
    } finally {
      setSending(false);
    }
  };

  return (
    <View className="gap-2" testID={testID}>
      <Text variant="title">{title}</Text>
      <TextInput
        placeholderTextColor={useThemeColor('fg-3')}
        maxFontSizeMultiplier={2}
        multiline
        value={text}
        onChangeText={setText}
        editable={!disabled && !sending}
        accessibilityLabel={title}
        className="min-h-[120px] rounded border border-border-strong p-3 text-16 text-fg"
        testID={`${testID}.text`}
      />
      <Text variant="caption" muted className="text-right" testID={`${testID}.count`}>
        {fillMessage(t('h6.appeal.count'), { count: codePoints(text), max: APPEAL_MAX })}
      </Text>
      {failure ? <ErrorText testID={`${testID}.error`}>{failure}</ErrorText> : null}
      <Button
        label={sendLabel}
        disabled={disabled || sending || !appealSendable(text)}
        onPress={() => void submit()}
        testID={`${testID}.send`}
      />
      {onCancel ? (
        <Button
          label={t('h6.appeal.cancel')}
          variant="ghost"
          onPress={onCancel}
          testID={`${testID}.cancel`}
        />
      ) : null}
    </View>
  );
};
