import { Image, type ImageProps } from 'expo-image';
import { cssInterop } from 'nativewind';

/**
 * Every image of a member that comes from the API (photos, avatars, chat images) goes through
 * this component (P-1044, TRX-820): expo-image keeps them in a cache the app can empty
 * (`clearImageCaches`), at sign-out and when a member is blocked (1MM-STD-12 section 3.5). React
 * Native's own Image keeps a disk cache the app cannot reach. Local assets (the splash, the
 * welcome art) stay on React Native's Image.
 */
cssInterop(Image, { className: 'style' });

export type RemoteImageProps = Omit<ImageProps, 'source'> & {
  uri: string;
  className?: string;
};

export const RemoteImage = ({ uri, contentFit = 'cover', ...props }: RemoteImageProps) => (
  <Image
    source={{ uri }}
    contentFit={contentFit}
    cachePolicy="disk"
    // P-1076: expo-image is not an accessibility element by default; a labelled photo is a stop.
    accessible={props.accessible ?? Boolean(props.accessibilityLabel)}
    {...props}
  />
);
