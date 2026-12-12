import { size } from '@1minitman/tokens';
import { Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import type { MessageKey } from '@1minitman/i18n';
import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { messageKeyFor, type AppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { messageOr, useTranslate } from '@/lib/i18n';
import { SIGN_UP_STEPS } from '@/lib/sign-up/rules';
import { ErrorText } from '@/components/feedback';

export { ErrorText, useAnnounce, useAnnounceChange } from '@/components/feedback';

type Translate = (key: MessageKey) => string;

/**
 * The error module's message for a refusal the boards give no state of their own (1MM-STD-13
 * §6.1), with the values its wording names filled in.
 */
export const errorMessage = (t: Translate, error: AppError): string =>
  fillMessage(messageOr(t, messageKeyFor(error), 'error.internal'), {
    ...(error.retryAfterSeconds !== null ? { seconds: error.retryAfterSeconds } : {}),
    ...(error.requestId ? { request_id: error.requestId } : {}),
  });

/**
 * How full each of the bar's three segments is at a step: the M-E and M-C boards split the ten
 * steps 4 + 4 + 2 (account, about you, finish), drawn 5fr 4fr 3fr wide (MOD-03-MOB-05).
 */
export const progressSegments = (step: number): [number, number, number] => {
  const fill = (value: number) => Math.max(0, Math.min(1, value));
  return [fill(step / 4), fill((step - 4) / 4), fill((step - 8) / 2)];
};
const SEGMENT_FLEX = [5, 4, 3] as const;

/**
 * SignUpProgress: Back, the 1–10 bar in three segments and "n/10". Back is drawn only when there
 * is a screen to go back to; a member who resumes at a step (rule 19) has none in this session.
 */
export const SignUpProgress = ({ step }: { step: number }) => {
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const canGoBack = router.canGoBack();
  return (
    <View className="h-touch flex-row items-center gap-3">
      {canGoBack ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('auth.back')}
          onPress={() => router.back()}
          className="h-touch min-w-touch items-center justify-center"
          testID="nav.back"
        >
          <Feather name="chevron-left" size={size.icon} color={fg} />
        </Pressable>
      ) : (
        <View className="min-w-touch" />
      )}
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={t('auth.signUp.progress.label')}
        accessibilityValue={{ min: 1, max: SIGN_UP_STEPS, now: step }}
        className="flex-1 flex-row gap-1"
        testID="signUp.progress"
      >
        {progressSegments(step).map((filled, index) => (
          <View
            key={SEGMENT_FLEX[index]}
            className="h-1 overflow-hidden rounded-full bg-border"
            style={{ flex: SEGMENT_FLEX[index] }}
            testID={`signUp.progress.segment${index + 1}`}
          >
            <View className="h-1 bg-fg" style={{ width: `${Math.round(filled * 100)}%` }} />
          </View>
        ))}
      </View>
      <Text variant="caption" muted className="min-w-touch text-right">
        {fillMessage(t('auth.signUp.progress.count'), { step, total: SIGN_UP_STEPS })}
      </Text>
    </View>
  );
};

export interface SignUpFrameProps {
  step: number;
  /** The overline above the title: "ACCOUNT" (E1–E5) unless given ("ABOUT YOU", "FINISH"). */
  overline?: string;
  title: string;
  body: ReactNode;
  children: ReactNode;
  /** The main button and anything that sits with it at the bottom. */
  footer: ReactNode;
  testID: string;
}

/** The shared frame of E1–E5 and C1–C6: progress, the overline, the title and body, the form. */
export const SignUpFrame = ({
  step,
  overline,
  title,
  body,
  children,
  footer,
  testID,
}: SignUpFrameProps) => {
  const t = useTranslate();
  return (
    <SafeAreaView className="flex-1 bg-bg" testID={testID}>
      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View className="px-4">
          <SignUpProgress step={step} />
        </View>
        <ScrollView
          className="flex-1"
          contentContainerClassName="gap-6 px-5 pb-6 pt-4"
          keyboardShouldPersistTaps="handled"
        >
          <View className="gap-2">
            <Text variant="label" muted>
              {overline ?? t('auth.signUp.overline')}
            </Text>
            <Text variant="h1" accessibilityRole="header">
              {title}
            </Text>
            <Text muted>{body}</Text>
          </View>
          {children}
        </ScrollView>
        <View className="gap-3 px-5 pb-4">{footer}</View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

/**
 * A bordered message: the boards' boxed error states. Only `message` is the alert; `children`
 * (a ticking countdown, links) sit outside the live region, so a tick is never read out.
 */
export const AlertBox = ({
  message,
  children,
  testID,
}: {
  message: string;
  children?: ReactNode;
  testID: string;
}) => (
  <View className="gap-3 rounded-sm border border-error p-4" testID={testID}>
    <ErrorText className="text-fg" testID={`${testID}.message`}>
      {message}
    </ErrorText>
    {children}
  </View>
);

/** A text link with a 44 point target. */
export const TextLink = ({
  label,
  onPress,
  testID,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  testID: string;
  disabled?: boolean;
}) => (
  <Pressable
    accessibilityRole="link"
    accessibilityLabel={label}
    accessibilityState={{ disabled }}
    disabled={disabled}
    onPress={onPress}
    className={`min-h-touch justify-center self-start ${disabled ? 'opacity-50' : ''}`}
    testID={testID}
  >
    <Text className="font-title underline">{label}</Text>
  </Pressable>
);
