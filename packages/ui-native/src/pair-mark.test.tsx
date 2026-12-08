import { render } from '@testing-library/react-native';
import { PairMark } from './pair-mark';
import { nodesOfType } from './test-tree';

/** [solid head, open head], as the mark draws them. */
const heads = () =>
  nodesOfType('RNSVGCircle').map((node) => node.props as { r: number; strokeWidth?: number });
const box = () => nodesOfType('RNSVGSvgView')[0]!.props as { bbWidth: number; bbHeight: number };

describe('PairMark', () => {
  it('draws the regular cut with the standard stroke when it is told neither', async () => {
    await render(<PairMark height={136} color="#000000" />);

    const [solid, open] = heads();
    expect(solid?.r).toBe(17);
    expect(open?.r).toBe(14.5);
    expect(Number(open?.strokeWidth)).toBe(6);
  });

  it.each([
    ['small', 18, 14],
    ['tiny', 20, 13],
  ] as const)(
    'the %s cut has a bigger solid head and a smaller open one',
    async (cut, solidR, openR) => {
      await render(<PairMark height={24} color="#000000" cut={cut} openStroke={9} />);

      const [solid, open] = heads();
      expect(solid?.r).toBe(solidR);
      expect(open?.r).toBe(openR);
      expect(Number(open?.strokeWidth)).toBe(9);
    },
  );

  it('keeps the artwork’s 88 by 136 box at any height', async () => {
    await render(<PairMark height={68} color="#000000" />);

    expect(Number(box().bbHeight)).toBe(68);
    expect(Number(box().bbWidth)).toBe(44);
  });
});
