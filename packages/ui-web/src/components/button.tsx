import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from '../lib/cn';
import { Spinner } from './spinner';

// Brand rules: 4 px radius, 48 px default height (36 px in Compact), monochrome, no shadows.
// Disabled is shown by a dashed border and muted text, not by opacity, so the label keeps its
// contrast; the reason a control is disabled is stated next to it by the caller.
const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-sm text-body font-bold whitespace-nowrap transition-colors duration-150 disabled:cursor-not-allowed disabled:border disabled:border-dashed disabled:border-border-strong disabled:bg-sunken disabled:text-fg-2 aria-disabled:cursor-not-allowed aria-disabled:border aria-disabled:border-dashed aria-disabled:border-border-strong aria-disabled:bg-sunken aria-disabled:text-fg-2',
  {
    variants: {
      variant: {
        primary: 'bg-inverse-bg text-inverse-fg hover:opacity-90',
        secondary: 'border border-border-strong bg-bg text-fg hover:bg-surface',
        ghost: 'text-fg hover:bg-surface',
        destructive: 'bg-error text-inverse-fg hover:opacity-90',
        'destructive-outline': 'border border-error bg-bg text-error hover:bg-surface',
      },
      size: {
        default: 'h-12 px-5 compact:h-9 compact:px-3 compact:text-body-sm compact:font-bold',
        compact: 'h-9 px-3 text-body-sm font-bold',
        icon: 'size-12 compact:size-9',
      },
    },
    defaultVariants: { variant: 'primary', size: 'default' },
  },
);

export interface ButtonProps extends ComponentProps<'button'>, VariantProps<typeof buttonVariants> {
  /** Render the child element (for example a link) with button styling. */
  asChild?: boolean;
  /**
   * A write is in flight: the button keeps its label, adds a spinner and ignores presses
   * (admin spec A01, Form). It stays focusable so a keyboard user does not lose their place.
   */
  loading?: boolean;
}

export const Button = ({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  children,
  onClick,
  type = 'button',
  ...props
}: ButtonProps) => {
  const classes = cn(buttonVariants({ variant, size }), className);
  if (asChild) {
    return (
      <Slot className={classes} {...props}>
        {children}
      </Slot>
    );
  }
  return (
    <button
      {...props}
      type={type}
      className={classes}
      aria-busy={loading || undefined}
      aria-disabled={loading ? true : props['aria-disabled']}
      onClick={loading ? (event) => event.preventDefault() : onClick}
    >
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
};
