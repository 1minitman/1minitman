import { palette, size } from '@1minitman/tokens';
import { Button, Text, TextField, useThemeColor, useReduceMotion } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState, type ComponentRef } from 'react';
import { Modal, Pressable, StyleSheet, View, type Text as NativeText } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ErrorText, errorMessage, SignUpFrame } from '@/components/sign-up/parts';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { clearLocalData } from '@/lib/sign-out';
import { birthLabel, digitsOnly, parseBirth } from '@/lib/sign-up/birthday';
import { realSetUpRoute, routeForStep } from '@/lib/sign-up/calls';
import { isAgeGateBlocked, saveSetUpStep } from '@/lib/sign-up/setup-calls';
import { usePreferencesStore } from '@/stores/preferences';
import { useSetUpStore } from '@/stores/set-up';
import { useSheetFocus } from '@/lib/a11y-focus';

/** The confirm sheet's scrim (M-C1 board): Ink at 56% (P-1327: the colour from the tokens). */
const SCRIM_OPACITY = 0.56;

/** Where C1 sends a member the API turned away for age. */
export const AGE_BLOCKED_ROUTE = '/age-blocked';

/**
 * C1 · Your birthday (M-C1 board, MOD-03-MOB-05), onboarding step 5. Day, month and year (digits
 * only); a line saying the age the member will appear as once the date is whole; Continue opens
 * the confirm sheet ("You’re {age}. Is that right?"), and only "Yes, that’s right" sends
 * `birth_date`. The API decides the age gate: under 18 it deletes the account and pauses sign-up
 * on the device for 30 days (403 `age_gate_blocked`), so this clears the session on the device
 * and shows C1·X. "Change date" closes the sheet with the fields kept.
 */
export const BirthdayScreen = ({ now = () => new Date() }: { now?: () => Date }) => {
  // P-1077 (1MM-STD-03 section 7.3): with reduced motion the sheet fades in, never slides.
  const reduceMotion = useReduceMotion();
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const tap = useHaptic('selection');
  const muted = useThemeColor('fg-2');
  const locale = usePreferencesStore((state) => state.locale);
  const fields = useSetUpStore((state) => state.birth);
  const setFields = useSetUpStore((state) => state.setBirth);
  const [sheet, setSheet] = useState(false);
  // P-1076: the sheet's title takes focus when it opens; Continue gets it back when it closes.
  const [sheetTitleRef, sheetOpenerRef] = useSheetFocus<
    ComponentRef<typeof NativeText>,
    ComponentRef<typeof Pressable>
  >(sheet);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const birth = parseBirth(fields, now());

  const edit = (part: 'day' | 'month' | 'year', max: number) => (text: string) => {
    setFields({ ...fields, [part]: digitsOnly(text, max) });
    if (formError) setFormError(null);
  };

  const confirm = async () => {
    if (!birth) return;
    tap();
    setSaving(true);
    setFormError(null);
    try {
      const next = await saveSetUpStep({ step: 'birth_date', birth_date: birth.iso });
      setSheet(false);
      router.push(routeForStep(next));
    } catch (thrown) {
      const failure = toAppError(thrown);
      setSheet(false);
      if (isAgeGateBlocked(failure)) {
        // The account is gone: nothing of it may stay on the device (1MM-STD-12 §3.5).
        await clearLocalData(queryClient).catch(() => undefined);
        useSetUpStore.getState().clear();
        router.replace(AGE_BLOCKED_ROUTE);
        return;
      }
      // 409 `illegal_state`: the app's idea of the step is stale; go to where set-up really
      // stands (P-1011, M2). If even that read fails, the error stays on this screen.
      if (failure.reason === 'illegal_state') {
        try {
          router.replace(await realSetUpRoute());
          return;
        } catch {
          // Shown below.
        }
      }
      setFormError(errorMessage(t, failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SignUpFrame
        step={5}
        overline={t('auth.setUp.overline.aboutYou')}
        title={t('auth.setUp.birthday.title')}
        body={t('auth.setUp.birthday.body')}
        testID="birthday"
        footer={
          <>
            {formError ? <ErrorText testID="birthday.error">{formError}</ErrorText> : null}
            <Button
              ref={sheetOpenerRef}
              label={t('auth.signUp.continue')}
              disabled={!birth || saving}
              onPress={() => {
                tap();
                setSheet(true);
              }}
              testID="birthday.continue"
            />
          </>
        }
      >
        <View
          accessibilityRole="none"
          accessibilityLabel={t('auth.setUp.birthday.legend')}
          className="flex-row gap-2"
        >
          <View className="flex-1">
            <TextField
              label={t('auth.setUp.birthday.day')}
              placeholder={t('auth.setUp.birthday.dayPlaceholder')}
              hint={t('auth.setUp.birthday.dayPlaceholder')}
              value={fields.day}
              onChangeText={edit('day', 2)}
              keyboardType="number-pad"
              maxLength={2}
              autoComplete="birthdate-day"
              textContentType="none"
              nativeID="dob-day"
              testID="birthday.day"
            />
          </View>
          <View className="flex-1">
            <TextField
              label={t('auth.setUp.birthday.month')}
              placeholder={t('auth.setUp.birthday.monthPlaceholder')}
              hint={t('auth.setUp.birthday.monthPlaceholder')}
              value={fields.month}
              onChangeText={edit('month', 2)}
              keyboardType="number-pad"
              maxLength={2}
              autoComplete="birthdate-month"
              textContentType="none"
              nativeID="dob-month"
              testID="birthday.month"
            />
          </View>
          <View style={{ flex: 1.6 }}>
            <TextField
              label={t('auth.setUp.birthday.year')}
              placeholder={t('auth.setUp.birthday.yearPlaceholder')}
              hint={t('auth.setUp.birthday.yearPlaceholder')}
              value={fields.year}
              onChangeText={edit('year', 4)}
              keyboardType="number-pad"
              maxLength={4}
              autoComplete="birthdate-year"
              textContentType="none"
              nativeID="dob-year"
              testID="birthday.year"
            />
          </View>
        </View>
        <Text accessibilityLiveRegion="polite" muted testID="birthday.preview">
          {birth
            ? fillMessage(t('auth.setUp.birthday.preview'), { age: birth.age })
            : t('auth.setUp.birthday.incomplete')}
        </Text>
        <View className="flex-row items-start gap-2 rounded-sm bg-surface p-3">
          <Feather name="shield" size={size.icon - 6} color={muted} />
          <Text variant="body-sm" muted className="flex-1">
            {t('auth.setUp.birthday.adultsNote')}
          </Text>
        </View>
      </SignUpFrame>
      <Modal
        visible={sheet && birth !== null}
        transparent
        animationType={reduceMotion ? 'fade' : 'slide'}
        onRequestClose={() => setSheet(false)}
      >
        <View className="flex-1 justify-end">
          <View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: palette.ink, opacity: SCRIM_OPACITY },
            ]}
            testID="birthday.scrim"
          />
          {/* The scrim closes the sheet on a tap; a screen reader closes it with the sheet's own
              buttons, so the scrim is not a stop (P-1383). */}
          <Pressable
            accessible={false}
            importantForAccessibility="no"
            className="flex-1"
            onPress={() => setSheet(false)}
          />
          <SafeAreaView
            edges={['bottom']}
            accessibilityViewIsModal
            className="gap-5 rounded-t-sheet bg-bg px-4 pb-4 pt-3"
            testID="birthday.confirmSheet"
          >
            <View className="h-1 self-center rounded-full bg-border" style={{ width: 36 }} />
            <View className="gap-2">
              <Text ref={sheetTitleRef} variant="h2" accessibilityRole="header">
                {fillMessage(t('auth.setUp.birthday.confirmTitle'), { age: birth?.age ?? '' })}
              </Text>
              <Text muted>
                {fillMessage(t('auth.setUp.birthday.confirmBody'), {
                  date: birth ? birthLabel(birth, locale) : '',
                })}
              </Text>
            </View>
            <View className="gap-2">
              <Button
                label={t('auth.setUp.birthday.confirm')}
                disabled={saving}
                onPress={() => void confirm()}
                testID="birthday.confirm"
              />
              <Button
                label={t('auth.setUp.birthday.change')}
                variant="ghost"
                disabled={saving}
                onPress={() => setSheet(false)}
                testID="birthday.change"
              />
            </View>
          </SafeAreaView>
        </View>
      </Modal>
    </>
  );
};
