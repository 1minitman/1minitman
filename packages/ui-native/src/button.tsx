import type { ComponentRef, Ref } from 'react';
import { Pressable, type PressableProps } from 'react-native';
import { Text } from './text';

export interface ButtonProps extends Omit<PressableProps, 'children'> {
  label: string;
  /** `ghost` is a text button: no fill and no border, for the lesser of two actions. */
  variant?: 'primary' | 'secondary' | 'ghost';
  /** Copied from the design's data-testid, e.g. "welcome.cta.getStarted". */
  testID: string; /** React 19 passes it through as a prop: a sheet's opener or first action takes focus (P-1076). */
  ref?: Ref<ComponentRef<typeof Pressable>>;
}

const SURFACE = {
  primary: 'bg-inverse-bg',
  secondary: 'border border-border-strong bg-bg',
  ghost: '',
} as const;

/**
 * At least 48 px high, 4 px radius, monochrome. The label is the accessible name. It grows with
 * the system text size and wraps rather than clip (P-1075; 1MM-STD-03 section 7.1: buttons grow).
 */
export const Button = ({
  label,
  variant = 'primary',
  disabled,
  className = '',
  ...props
}: ButtonProps) => (
  <Pressable
    accessibilityRole="button"
    accessibilityLabel={label}
    accessibilityState={{ disabled: Boolean(disabled) }}
    disabled={disabled}
    className={`min-h-12 min-w-touch items-center justify-center rounded-sm px-5 py-3 active:opacity-80 ${
      SURFACE[variant]
    } ${disabled ? 'opacity-50' : ''} ${className}`}
    {...props}
  >
    <Text
      variant="title"
      className={`text-center ${variant === 'primary' ? 'text-inverse-fg' : 'text-fg'}`}
    >
      {label}
    </Text>
  </Pressable>
);
