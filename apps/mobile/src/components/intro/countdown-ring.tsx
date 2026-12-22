import { useThemeColor } from '@1minitman/ui-native';
import { View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';

const SIZE = 160;
const STROKE = 6;
const RADIUS = (SIZE - STROKE) / 2;
const LENGTH = 2 * Math.PI * RADIUS;

/**
 * D6's ring (P-0812): the share of the intro left, drawn from the top clockwise. It is decoration:
 * the time remaining is the text beside it, so screen readers skip the ring.
 */
export function CountdownRing({ share }: { share: number }) {
  const track = useThemeColor('border');
  const fill = useThemeColor('fg');
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="intro.ring"
    >
      <Svg width={SIZE} height={SIZE}>
        <Circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={RADIUS}
          stroke={track}
          strokeWidth={STROKE}
          fill="none"
        />
        <Circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={RADIUS}
          stroke={fill}
          strokeWidth={STROKE}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={`${LENGTH} ${LENGTH}`}
          strokeDashoffset={LENGTH * (1 - share)}
          transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
          testID="intro.ring.fill"
        />
      </Svg>
    </View>
  );
}
