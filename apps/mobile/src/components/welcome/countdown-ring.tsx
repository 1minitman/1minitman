import { Text, useReduceMotion, useThemeColor } from '@1minitman/ui-native';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';

const SIZE = 176;
const RADIUS = 80;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
/** The board's sample: the ring starts at 0:42 and starts again from 1:00 when it runs out. */
export const RING_START_SECONDS = 42;
const RING_SECONDS = 60;

export const timeLabel = (seconds: number): string =>
  seconds >= RING_SECONDS ? '1:00' : `0:${String(seconds).padStart(2, '0')}`;

/**
 * A3's 1-minute ring (data-component CountdownRing): a sample of the intro's countdown, not a real
 * one. It ticks once a second and buzzes softly twice at ten seconds, as the intro will; with
 * reduced motion it stands still at its first second.
 */
export const CountdownRing = () => {
  const t = useTranslate();
  const fg = useThemeColor('fg');
  const track = useThemeColor('border');
  const reduceMotion = useReduceMotion();
  const buzz = useHaptic('double-soft');
  const [seconds, setSeconds] = useState(RING_START_SECONDS);

  useEffect(() => {
    if (reduceMotion) return;
    const timer = setInterval(() => {
      setSeconds((current) => (current <= 0 ? RING_SECONDS : current - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [reduceMotion]);

  useEffect(() => {
    if (!reduceMotion && seconds === 10) buzz();
  }, [seconds, reduceMotion, buzz]);

  return (
    <View style={{ width: SIZE, height: SIZE }} testID="welcome.ring">
      <Svg
        width={SIZE}
        height={SIZE}
        style={{ position: 'absolute', transform: [{ rotate: '-90deg' }] }}
      >
        <Circle cx={88} cy={88} r={RADIUS} fill="none" stroke={track} strokeWidth={4} />
        <Circle
          cx={88}
          cy={88}
          r={RADIUS}
          fill="none"
          stroke={fg}
          strokeWidth={4}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - seconds / RING_SECONDS)}
        />
      </Svg>
      <View className="absolute inset-0 items-center justify-center gap-1">
        <Text
          accessibilityRole="timer"
          accessibilityLabel={t('welcome.3.timer')}
          className="font-display text-40 leading-[44px]"
          testID="welcome.ring.time"
        >
          {timeLabel(seconds)}
        </Text>
        <Text variant="caption" className="text-fg-3">
          {t('welcome.3.toSayHello')}
        </Text>
      </View>
    </View>
  );
};
