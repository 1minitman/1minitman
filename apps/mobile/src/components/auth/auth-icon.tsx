import { useThemeColor } from '@1minitman/ui-native';
import { View } from 'react-native';
import Svg, { Line, Path, Polyline, Rect } from 'react-native-svg';

export type AuthIconName = 'key' | 'mail' | 'phone';

/**
 * The 56-point ringed icon under the header on R1, R2 and P1 (MOD-03-MOB-07; boards M-R1, M-R2,
 * M-P1). Decorative: the heading says what the screen is.
 */
export const AuthIcon = ({ name }: { name: AuthIconName }) => {
  const fg = useThemeColor('fg');
  const stroke = {
    stroke: fg,
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="mt-6 h-14 w-14 items-center justify-center rounded-full border-2 border-fg"
      testID={`authIcon.${name}`}
    >
      <Svg width={26} height={26} viewBox="0 0 24 24" fill="none">
        {name === 'key' ? (
          <Path
            {...stroke}
            d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"
          />
        ) : null}
        {name === 'mail' ? (
          <>
            <Path
              {...stroke}
              d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"
            />
            <Polyline {...stroke} points="22,6 12,13 2,6" />
          </>
        ) : null}
        {name === 'phone' ? (
          <>
            <Rect {...stroke} x={5} y={2} width={14} height={20} rx={2} ry={2} />
            <Line {...stroke} x1={12} y1={18} x2={12.01} y2={18} />
          </>
        ) : null}
      </Svg>
    </View>
  );
};
