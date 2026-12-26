import { Children, useEffect, type ComponentRef, type ReactNode, type Ref } from 'react';
import {
  AccessibilityInfo,
  Platform,
  Text as NativeText,
  type TextProps as NativeTextProps,
} from 'react-native';

// The type scale from tokens.json (typography.*). Manrope only; nothing below 12 px.
const VARIANTS = {
  display: 'font-display text-40 leading-[44px] tracking-[-1.6px]',
  h1: 'font-display text-32 leading-[38px] tracking-[-0.96px]',
  h2: 'font-title text-24 leading-[30px]',
  h3: 'font-title text-20 leading-[26px]',
  title: 'font-title text-17 leading-[24px]',
  body: 'font-body text-16 leading-[24px]',
  'body-sm': 'font-body text-14 leading-[20px]',
  caption: 'font-caption text-12 leading-[16px]',
  label: 'font-display text-12 leading-[16px] uppercase tracking-[1.44px]',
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
