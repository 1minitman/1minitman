import { Button, Text, TextField } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { FALLBACK_ROUTE, destinationFor, routeFor } from '@/lib/auth/guards';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { saveNickname } from '@/lib/sign-up/calls';
import {
  charCount,
  nicknameContact,
  nicknameRefusal,
  NICKNAME_MAX,
  NICKNAME_MIN,
  type NicknameRefusal,
} from '@/lib/sign-up/rules';
import { useSessionStore } from '@/stores/session';
import { errorMessage, SignUpFrame } from './parts';

/** The refusals shown under the field; any other is the form's message. */
type Shown = Exclude<NicknameRefusal, 'other'>;

/**
 * E4 · Your nickname (MOD-03-MOB-03), off the default path: C4 sends a member here when the first
 * name cannot be the nickname (GAP-MOD03-53). States: ready, contact details. Continue →
 * `PUT /v1/me/nickname` (204) → the member's saved step. The contact hint runs live as feedback
 * only (1MM-STD-21 §9); the server decides.
 *
 * The board's card preview ("{name}, 27" / "Lagos · 3 km", a stock photo) is left out: the member
 * has no age or city at this step, and the board has no wording for a card with the name alone.
 */
export const NicknameScreen = () => {
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const [nickname, setNickname] = useState('');
  const [refusal, setRefusal] = useState<Shown | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const label = t('auth.signUp.nickname.label');
  // Counted as the API counts it: trimmed, inner runs of white space made one space.
  const count = charCount(nickname.trim().replace(/\s+/g, ' '));

  // Live: a contact detail as it is typed; a refusal from the button stays until the next edit.
  const shown = refusal ?? nicknameContact(nickname);
  const messages: Record<Shown, string> = {
    phone: t('auth.signUp.nickname.phone'),
    handle: t('auth.signUp.nickname.handle'),
    too_short: fillMessage(t('auth.signUp.nickname.tooShort'), { min: NICKNAME_MIN }),
    too_long: fillMessage(t('error.field.too_long'), { label, max: NICKNAME_MAX }),
    reserved: fillMessage(t('error.field.reserved'), { label }),
  };

  const submit = async () => {
    tap();
    if (count < NICKNAME_MIN || count > NICKNAME_MAX) {
      setRefusal(count < NICKNAME_MIN ? 'too_short' : 'too_long');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      await saveNickname(nickname.trim());
      const member = useSessionStore.getState().member;
      router.replace(routeFor(destinationFor(member)) ?? FALLBACK_ROUTE);
    } catch (thrown) {
      const failure = toAppError(thrown);
      const reason = nicknameRefusal(failure, nickname);
      if (reason === 'other') setFormError(errorMessage(t, failure));
      else setRefusal(reason);
    } finally {
      setSaving(false);
    }
  };

  return (
    <SignUpFrame
      step={4}
      title={t('auth.signUp.nickname.title')}
      body={t('auth.signUp.nickname.body')}
      testID="signUpNickname"
      footer={
        <>
          {formError ? (
            <Text
              variant="body-sm"
              accessibilityRole="alert"
              className="text-error"
              testID="signUpNickname.error"
            >
              {formError}
            </Text>
          ) : null}
          <Button
            label={t('auth.signUp.continue')}
            disabled={saving}
            onPress={() => void submit()}
            testID="signUpNickname.continue"
          />
        </>
      }
    >
      <View className="gap-2">
        <TextField
          label={label}
          error={shown ? messages[shown] : null}
          value={nickname}
          onChangeText={(next) => {
            setNickname(next);
            setRefusal(null);
          }}
          autoComplete="nickname"
          textContentType="nickname"
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
          nativeID="nickname"
          testID="signUpNickname.input"
        />
        <Text
          variant="caption"
          muted
          className={`text-right ${count > NICKNAME_MAX ? 'text-error' : ''}`}
          accessibilityLiveRegion={count > NICKNAME_MAX ? 'polite' : 'none'}
          testID="signUpNickname.counter"
        >
          {fillMessage(t('auth.signUp.nickname.counter'), { count, max: NICKNAME_MAX })}
        </Text>
      </View>
    </SignUpFrame>
  );
};
