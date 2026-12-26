import {
  argumentNames,
  createTranslator,
  isWellFormed,
  LOCALES,
  translate,
  type Locale,
  type MessageKey,
} from '@1minitman/i18n';
import { z } from 'zod';
import { create } from 'zustand';
import { defineKey, kv, type KvKey } from './storage/kv';

/**
 * The published catalogue overlay (MOD-02-MOB-01, P-0714; GAP-MOD02-04 (a), TRX-036). The
 * bundled `packages/i18n` catalogue is the floor and works with no network; when the config
 * names a newer published version for the member's language, `GET /v1/i18n/{locale}` is asked
 * (with `If-None-Match`), and its strings are laid over the bundle.
 *
 * Only strings the bundle knows are taken, and only when they name the same `{placeholders}`:
 * the app fills `{name}` itself, so a published string with other placeholders (or ICU syntax)
 * would show raw. Such a string keeps the bundled wording. A failure keeps what the device has.
 * The overlay is public copy, kept through sign-out.
 */

const OverlaySchema = z
  .object({
    version: z.number().int().nonnegative(),
    etag: z.string().nullable(),
    strings: z.record(z.string(), z.string()),
  })
  .nullable();
export type Overlay = z.infer<typeof OverlaySchema>;

export const OVERLAY_KEYS = Object.fromEntries(
  LOCALES.map((locale) => [
    locale,
    defineKey<Overlay>(`i18n.overlay.v1.${locale}`, OverlaySchema, null, { keepOnSignOut: true }),
  ]),
) as Record<Locale, KvKey<Overlay>>;

interface CatalogueState {
  overlays: Partial<Record<Locale, Overlay>>;
  set: (locale: Locale, overlay: Overlay) => void;
}

export const useCatalogueStore = create<CatalogueState>()((set) => ({
  overlays: Object.fromEntries(LOCALES.map((locale) => [locale, kv.get(OVERLAY_KEYS[locale])])),
  set: (locale, overlay) =>
    set((state) => ({ overlays: { ...state.overlays, [locale]: overlay } })),
}));

// P-1085 (GAP-STD17-01): ICU arguments count as values too, so a published plural can stand in
// for a bundled one, as long as it parses and names the same values.
const sameArguments = (a: string, b: string) =>
  argumentNames(a).join('\u0000') === argumentNames(b).join('\u0000');

/** The published strings that may stand in for the bundle's. */
export const usableStrings = (locale: Locale, strings: Record<string, string>) => {
  const usable: Record<string, string> = {};
  for (const [key, value] of Object.entries(strings)) {
    const bundled = translate(locale, key as MessageKey) as string | undefined;
    if (typeof bundled !== 'string' || !value.trim()) continue;
    if (isWellFormed(value) && sameArguments(bundled, value)) usable[key] = value;
  }
  return usable;
};

/** The wording of `key` in `locale`: the published overlay first, then the bundle. */
export const createOverlayTranslator = (locale: Locale, overlay: Overlay | undefined) => {
  const bundled = createTranslator(locale);
  return (key: MessageKey): string => overlay?.strings[key] ?? bundled(key);
};
