import { Image } from 'expo-image';

/**
 * Empties the image caches, memory and disk (P-1044, TRX-820): at sign-out (1MM-STD-12 section
 * 3.5), and when a member is blocked, so none of their photos stays on the device. Never
 * throws: a cache that cannot be emptied must not stop a sign-out.
 */
export const clearImageCaches = async (): Promise<void> => {
  await Promise.allSettled([Image.clearMemoryCache(), Image.clearDiskCache()]);
};
