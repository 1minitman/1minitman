import { Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useRouter } from 'expo-router';
import { Pressable, View } from 'react-native';
import Svg, { ClipPath, Defs, Path, Rect } from 'react-native-svg';
import { welcomeRoute } from '@/lib/auth/welcome-routes';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { CountdownRing } from './countdown-ring';

const HEART =
  'M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z';

/** A3's half heart: "Somewhat". */
const HalfHeart = ({ color }: { color: string }) => (
  <Svg width={24} height={24} viewBox="0 0 24 24">
    <Defs>
      <ClipPath id="somewhat-half">
        <Rect x={0} y={0} width={12} height={24} />
      </ClipPath>
    </Defs>
    <Path d={HEART} fill={color} clipPath="url(#somewhat-half)" />
    <Path d={HEART} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" />
  </Svg>
);

/**
 * A3's picture (board M-A3): a sample of the 1-minute intro, the ring and the three reactions. The
 * ring opens the next screen; the reactions are only shown, as the intro will offer them.
 */
export const IntroSample = () => {
  const t = useTranslate();
  const router = useRouter();
  const fg = useThemeColor('fg');
  const bg = useThemeColor('bg');
  const tap = useHaptic('selection');
  const reactions = [
    {
      key: 'pass',
      label: t('welcome.3.pass'),
      icon: <Feather name="x" size={24} color={fg} />,
      filled: false,
    },
    {
      key: 'somewhat',
      label: t('welcome.3.somewhat'),
      icon: <HalfHeart color={fg} />,
      filled: false,
    },
    {
      key: 'like',
      label: t('welcome.3.like'),
      icon: (
        <Svg width={24} height={24} viewBox="0 0 24 24">
          <Path d={HEART} fill={bg} stroke={bg} strokeWidth={2} strokeLinejoin="round" />
        </Svg>
      ),
      filled: true,
    },
  ];

  return (
    <View className="flex-1 items-center justify-center gap-7">
      <Text variant="caption" className="font-display tracking-[1.44px] text-fg-2">
        {t('welcome.3.overline')}
      </Text>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={fillMessage(t('welcome.next'), { title: t('welcome.4.title') })}
        testID="welcome.hero"
        onPress={() => {
          tap();
          router.push(welcomeRoute(4) as never);
        }}
      >
        <CountdownRing />
      </Pressable>
      <View
        accessibilityRole="none"
        accessibilityLabel={t('welcome.3.reactions')}
        className="flex-row items-start gap-7"
      >
        {reactions.map((reaction) => (
          <View key={reaction.key} className="items-center gap-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={reaction.label}
              testID={`reaction.${reaction.key}`}
              onPress={tap}
              className={`h-[60px] w-[60px] items-center justify-center rounded-full border-2 border-fg ${reaction.filled ? 'bg-fg' : 'bg-bg'}`}
            >
              {reaction.icon}
            </Pressable>
            <Text variant="caption" className="font-title text-fg-2">
              {reaction.label}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
};
