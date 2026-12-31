import { Children, useEffect, type ComponentRef, type ReactNode, type Ref } from 'react';
import {
  AccessibilityInfo,
  Platform,
  Text as NativeText,
  type TextProps as NativeTextProps,
} from 'react-native';

// The type scale from tokens.json (typography.*). Manrope only; nothing below 12 px. Each
// `text-<style>` carries the style's size, line height and letter spacing (P-1327: generated into
// the tokens' NativeWind preset, so none is written by hand here).
const VARIANTS = {
  display: 'font-display text-display',
  h1: 'font-display text-h1',
  h2: 'font-title text-h2',
  h3: 'font-title text-h3',
  title: 'font-title text-title',
  body: 'font-body text-body',
  'body-sm': 'font-body text-body-sm',
  caption: 'font-caption text-caption',
  label: 'font-display text-label uppercase',
} as const;

export interface TextProps extends NativeTextProps {
  variant?: keyof typeof VARIANTS;
  /** Secondary text colour (fg-2). */
  muted?: boolean;
  /** React 19 passes it through as a prop: a screen's title takes focus through it (P-1076). */
  ref?: Ref<ComponentRef<typeof NativeText>>;
}

/** The words of a Text's children when they are plain text, else null. */
export const plainText = (children: ReactNode): string | null => {
  const parts: string[] = [];
  let plain = true;
  Children.forEach(children, (child) => {
    if (typeof child === 'string' || typeof child === 'number') parts.push(String(child));
    else if (child !== null && child !== undefined && typeof child !== 'boolean') plain = false;
  });
  const text = parts.join('').trim();
  return plain && text ? text : null;
};

export const Text = ({ variant = 'body', muted = false, className = '', ...props }: TextProps) => {
  // P-1076 (1MM-STD-03 section 7.4 rule 5): iOS has no live regions, so a live-region Text
  // announces its words itself, each time they change, as TalkBack does on Android.
  const live = props.accessibilityLiveRegion;
  const words = live && live !== 'none' ? plainText(props.children) : null;
  useEffect(() => {
    if (words && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(words);
  }, [words]);
  return (
    <NativeText
      // Font scaling up to 200% without clipping (accessibility rule 2.4).
      maxFontSizeMultiplier={2}
      className={`${VARIANTS[variant]} ${muted ? 'text-fg-2' : 'text-fg'} ${className}`}
      {...props}
    />
  );
};
