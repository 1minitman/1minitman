import {
  Manrope_500Medium,
  Manrope_600SemiBold,
  Manrope_700Bold,
  Manrope_800ExtraBold,
  useFonts,
} from '@expo-google-fonts/manrope';
import { FONT, useAppFonts } from './fonts';

jest.mock('@expo-google-fonts/manrope', () => ({
  Manrope_500Medium: 1,
  Manrope_600SemiBold: 2,
  Manrope_700Bold: 3,
  Manrope_800ExtraBold: 4,
  useFonts: jest.fn(() => [true, null]),
}));

describe('useAppFonts', () => {
  it('loads the four Manrope weights under the family names the styles use', () => {
    expect(useAppFonts()).toEqual([true, null]);
    expect(jest.mocked(useFonts)).toHaveBeenCalledWith({
      Manrope_500Medium,
      Manrope_600SemiBold,
      Manrope_700Bold,
      Manrope_800ExtraBold,
    });
  });

  it('names only families that are loaded', () => {
    useAppFonts();
    const loaded = Object.keys(jest.mocked(useFonts).mock.calls[0]?.[0] ?? {});
    expect(loaded).toHaveLength(4);
    expect(loaded).toEqual(expect.arrayContaining(Object.values(FONT)));
  });
});
