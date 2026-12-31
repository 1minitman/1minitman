import { useThemeColor } from '@1minitman/ui-native';
import { View } from 'react-native';
import { RemoteImage } from '@/components/remote-image';
import type { Tier } from '@/lib/profile';

/** The tier ring's colour token (`tier-*`, [TOK]); the plan name is always given in text too. */
export const RING_COLOUR = {
  basic: 'tier-basic',
  blackBadge: 'tier-black-badge',
  premium: 'tier-premium',
  gold: 'tier-gold',
} as const satisfies Record<Tier, string>;

/**
 * The member's main photo, or the blank avatar, inside the tier ring when the member shows it
 * (`show_plan_ring`). D14 (P-0663) and, since P-1191, D1's header. `testID` is the prefix of the
 * ids: `<prefix>.avatar`, `<prefix>.photo`, `<prefix>.photo.none`.
 */
export const TierAvatar = ({
  uri,
  ring,
  dashed,
  label,
  size,
  testID,
}: {
  uri: string | null;
  ring: (typeof RING_COLOUR)[Tier] | null;
  dashed: boolean;
  /** Null when a parent names it (a button around it). */
  label: string | null;
  size: number;
  testID: string;
}) => {
  const ringColour = useThemeColor(ring ?? 'border');
  const blank = useThemeColor('border');
  const border = size >= 64 ? 3 : 2;
  const outer = size + border * 2 + 2;
  return (
    <View
      testID={`${testID}.avatar`}
      {...(label === null ? {} : { accessibilityLabel: label })}
      style={{
        width: outer,
        height: outer,
        borderRadius: outer / 2,
        borderWidth: ring ? border : 0,
        borderStyle: dashed ? 'dashed' : 'solid',
        borderColor: ringColour,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {uri ? (
        <RemoteImage
          uri={uri}
          // The avatar's View carries the label; the photo itself is not a separate stop.
          accessible={false}
          testID={`${testID}.photo`}
          style={{ width: size, height: size, borderRadius: size / 2 }}
        />
      ) : (
        <View
          testID={`${testID}.photo.none`}
          style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: blank }}
        />
      )}
    </View>
  );
};
