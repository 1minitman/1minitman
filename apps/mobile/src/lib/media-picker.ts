import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import {
  launchImageLibraryAsync,
  UIImagePickerPreferredAssetRepresentationMode,
  type ImagePickerOptions,
  type ImagePickerResult,
} from 'expo-image-picker';
import {
  isPassThroughKind,
  photoResize,
  type PhotoResize,
  type PickedFile,
  type PreparedFile,
  type UploadKind,
} from './media-upload';

/**
 * The device side of PM1's "add" (P-0668, TRX-448): the photo library picker and the photo
 * re-encode. The library only (coordinator, 20 Dec 2026): no camera, no microphone.
 *
 * Privacy: a photo never leaves the phone as picked. Every photo, small or large, is decoded and
 * written again as a new JPEG by the image manipulator, which keeps the pixels and none of the
 * file's location. The platform encoder still writes a small EXIF block of its own (colour space,
 * size), so the upload client cuts every metadata segment out of the bytes it sends
 * (`stripJpegMetadata` in media-upload.ts), and a re-encode that kept anything more loses it there. A clip is sent as picked; the server's transcoder strips its metadata
 * (GAP-MOD04-47).
 */

export type LaunchPicker = (options: ImagePickerOptions) => Promise<ImagePickerResult>;

/** What the picker is asked for: one file of one kind, from the library, with no EXIF read. */
export const pickerOptions = (kind: UploadKind): ImagePickerOptions => ({
  mediaTypes: kind === 'clip' ? ['videos'] : ['images'],
  allowsMultipleSelection: false,
  allowsEditing: false,
  exif: false,
  base64: false,
  quality: 1,
  // iOS hands over a widely readable copy (H.264, JPEG) rather than the stored original.
  preferredAssetRepresentationMode: UIImagePickerPreferredAssetRepresentationMode.Compatible,
});

const CLIP_TYPES: Record<string, string> = { mp4: 'video/mp4', mov: 'video/quicktime' };

/** A picked file's type: the picker's when it says, else from the name; '' when unknown. */
const mimeOf = (kind: UploadKind, mimeType: string | undefined, uri: string) => {
  if (mimeType) return mimeType;
  if (kind !== 'clip') return 'image/jpeg';
  const extension = /\.([a-z0-9]+)(?:\?|$)/i.exec(uri)?.[1]?.toLowerCase() ?? '';
  return CLIP_TYPES[extension] ?? '';
};

/** Opens the library for one photo or clip; null when the member cancels. */
export const pickMedia = async (
  kind: UploadKind,
  launch: LaunchPicker = launchImageLibraryAsync,
): Promise<PickedFile | null> => {
  const result = await launch(pickerOptions(kind));
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return null;
  return {
    uri: asset.uri,
    kind,
    mimeType: mimeOf(kind, asset.mimeType, asset.uri),
    width: asset.width || undefined,
    height: asset.height || undefined,
    durationMs:
      kind === 'clip' && typeof asset.duration === 'number'
        ? Math.round(asset.duration)
        : undefined,
  };
};

/** Decodes a photo and writes it again as a JPEG, resized when asked; returns the new file. */
export type ReEncode = (
  uri: string,
  resize: PhotoResize['resize'],
  compress: number,
) => Promise<{ uri: string }>;

export const nativeReEncode: ReEncode = async (uri, resize, compress) => {
  const context = ImageManipulator.manipulate(uri);
  if (resize) context.resize(resize);
  const image = await context.renderAsync();
  try {
    return await image.saveAsync({ format: SaveFormat.JPEG, compress, base64: false });
  } finally {
    image.release();
    context.release();
  }
};

/**
 * The upload client's `prepare`: a photo is always re-encoded (never sent as picked, whatever
 * its size), a clip is described as picked. The size is the upload client's to measure.
 */
export const createPrepare =
  (reEncode: ReEncode = nativeReEncode) =>
  async (file: PickedFile, resize: PhotoResize | null): Promise<PreparedFile> => {
    // A clip goes as picked, a voice note as recorded (P-0800, P-0817): none is an image.
    if (isPassThroughKind(file.kind)) {
      return {
        uri: file.uri,
        kind: file.kind,
        mimeType: file.mimeType,
        bytes: 0,
        durationMs: file.durationMs,
      };
    }
    const plan = resize ?? photoResize(file.width, file.height);
    const written = await reEncode(file.uri, plan.resize, plan.compress);
    return { uri: written.uri, kind: file.kind, mimeType: 'image/jpeg', bytes: 0 };
  };
