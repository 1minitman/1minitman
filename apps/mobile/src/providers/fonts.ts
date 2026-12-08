import {
  Manrope_500Medium,
  Manrope_600SemiBold,
  Manrope_700Bold,
  Manrope_800ExtraBold,
  useFonts,
} from '@expo-google-fonts/manrope';

const LOADED = { Manrope_500Medium, Manrope_600SemiBold, Manrope_700Bold, Manrope_800ExtraBold };

/** Manrope ships inside the app (no network). Family names match tailwind.config.js. */
export const useAppFonts = () => useFonts(LOADED);

/**
 * Family names for the few places that cannot take a class name (the tab bar's labels). Each
 * must be a font loaded above, which the type checks; the roles are tailwind.config.js's.
 */
export const FONT = {
  caption: 'Manrope_600SemiBold',
  display: 'Manrope_800ExtraBold',
} as const satisfies Record<string, keyof typeof LOADED>;
