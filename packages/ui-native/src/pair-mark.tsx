import Svg, { Circle, G, Rect } from 'react-native-svg';

/**
 * The cut of the Pair symbol. Small sizes use heavier stems and a bigger open head so the two
 * figures stay readable (design board C1): `small` at 40 px rings, `tiny` at 24 px.
 */
export type PairCut = 'regular' | 'small' | 'tiny';

const CUTS = {
  regular: { head: 17, body: 24, open: 14.5 },
  small: { head: 18, body: 28, open: 14 },
  tiny: { head: 20, body: 32, open: 13 },
} as const;

export interface PairMarkProps {
  /** Drawn height in points; the width follows the artwork's 88:136 box. */
  height: number;
  color: string;
  cut?: PairCut;
  /** Stroke of the open head, in the artwork's own units. Thicker as the mark gets smaller. */
  openStroke?: number;
}

/**
 * The Pair symbol: two people leaning in, one solid, one open. This is the brand's artwork,
 * redrawn from the design's coordinates and never restyled. It is decoration here; the element
 * around it carries the accessible name.
 */
export const PairMark = ({ height, color, cut = 'regular', openStroke = 6 }: PairMarkProps) => {
  const { head, body, open } = CUTS[cut];
  return (
    <Svg width={(height * 88) / 136} height={height} viewBox="56 36 88 136">
      <G rotation={7} origin="76, 166">
        <Circle cx={76} cy={58} r={head} fill={color} />
        <Rect x={76 - body / 2} y={88} width={body} height={78} rx={body / 2} fill={color} />
      </G>
      <G rotation={-7} origin="124, 166">
        <Circle cx={124} cy={58} r={open} fill="none" stroke={color} strokeWidth={openStroke} />
        <Rect x={124 - body / 2} y={88} width={body} height={78} rx={body / 2} fill={color} />
      </G>
    </Svg>
  );
};
