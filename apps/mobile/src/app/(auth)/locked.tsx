import { Button, Text, useThemeColor } from '@1minitman/ui-native';
import { useRouter, type Href } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Circle } from 'react-native-svg';
import { AuthHeader } from '@/components/auth/auth-header';
import { linkFor } from '@/lib/auth/sign-in-links';
import { clock } from '@/lib/auth/sign-in';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { useSignInStore } from '@/stores/sign-in';

const RING = 2 * Math.PI * 80;

/**
 * X1 Too many tries (MOD-03-MOB-06; board M-X1): the pause the API set (`locked` with `until`),
 * counted down on the ring; at zero, back to L1. The board's note that a message with steps was
 * sent is not shown: the API sends none on a lockout (GAP-MOD03-83). "Reset password" and its
 * sentence appear once R1 exists (MOD-03-MOB-07).
 */
export default function Locked() {
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const track = useThemeColor('border');
  const until = useSignInStore((state) => state.lockedUntil);
  const [now, setNow] = useState(() => Date.now());
  const forgot = linkFor('forgot');

  const end = until ? new Date(until).getTime() : now;
  // The pause as it was when this screen opened, so the ring empties from full.
  const [total] = useState(() => Math.max(1, end - now));
  const left = Math.max(0, end - now);

  useEffect(() => {
    if (left <= 0) {
      router.replace('/sign-in');
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [left, router]);

  // The title names the whole pause, as the board's "15 minutes"; the ring counts it down.
  const minutes = Math.max(1, Math.round(total / 60_000));
  const title = fillMessage(
    t(minutes === 1 ? 'auth.locked.title.one' : 'auth.locked.title.other'),
    { minutes },
  );

  return (
    <SafeAreaView className="flex-1 bg-bg px-4 pb-4" testID="locked">
      <AuthHeader onBack={null} />
      <View className="flex-1 items-center justify-center gap-8">
        <View className="h-44 w-44 items-center justify-center">
          <Svg
            width={176}
            height={176}
            viewBox="0 0 176 176"
            style={{ position: 'absolute', transform: [{ rotate: '-90deg' }] }}
          >
            <Circle cx={88} cy={88} r={80} fill="none" stroke={track} strokeWidth={4} />
            <Circle
              cx={88}
              cy={88}
              r={80}
              fill="none"
              stroke={fg}
              strokeWidth={4}
              strokeLinecap="round"
              strokeDasharray={RING}
              strokeDashoffset={RING * (1 - left / total)}
            />
          </Svg>
          <Text
            variant="display"
            accessibilityRole="timer"
            accessibilityLabel={t('auth.locked.timerLabel')}
            testID="locked.timer"
          >
            {clock(left)}
          </Text>
          <Text variant="caption" className="text-fg-3">
            {t('auth.locked.until')}
          </Text>
        </View>
        <View className="max-w-[340px] gap-2">
          <Text variant="h1" accessibilityRole="header" className="text-center">
            {title}
          </Text>
          <Text muted className="text-center" testID="locked.body">
            {forgot
              ? `${t('auth.locked.body')} ${t('auth.locked.resetNow')}`
              : t('auth.locked.body')}
          </Text>
        </View>
      </View>
      <View className="gap-2">
        {forgot ? (
          <Button
            label={t('auth.signIn.resetPassword')}
            testID="locked.reset"
            onPress={() => router.push(forgot as Href)}
          />
        ) : null}
        <Button
          label={t('auth.locked.back')}
          variant={forgot ? 'ghost' : 'primary'}
          testID="locked.home"
          onPress={() => router.replace('/')}
        />
      </View>
    </SafeAreaView>
  );
}
