import type { ComponentProps, ReactNode } from 'react';
import { cn } from '../lib/cn';

// 48 px (36 px in Compact), control border from `border-strong` (3:1), 2 px error border.
// The error state is carried by `aria-invalid`, which Field sets together with the message
// and its icon, so the border colour is never the only signal.
const frame =
  'flex w-full items-center gap-2 rounded-sm border border-border-strong bg-bg px-3 text-body text-fg compact:text-body-sm focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-fg has-aria-invalid:border-2 has-aria-invalid:border-error has-disabled:border-dashed has-disabled:bg-sunken has-disabled:text-fg-2';
const bare =
  'min-w-0 flex-1 bg-transparent outline-none placeholder:text-fg-3 disabled:cursor-not-allowed';

export interface TextInputProps extends ComponentProps<'input'> {
  /** An icon or fixed text inside the frame, before the value ("/help/"). */
  leading?: ReactNode;
  /** After the value: a unit, a clear button. */
  trailing?: ReactNode;
  frameClassName?: string;
}

export const TextInput = ({
  leading,
  trailing,
  className,
  frameClassName,
  ...props
}: TextInputProps) => (
  <div className={cn(frame, 'h-12 compact:h-9', frameClassName)}>
    {leading}
    <input className={cn(bare, 'h-full', className)} {...props} />
    {trailing}
  </div>
);

export interface TextAreaProps extends ComponentProps<'textarea'> {
  frameClassName?: string;
}

export const TextArea = ({ className, frameClassName, rows = 4, ...props }: TextAreaProps) => (
  <div className={cn(frame, 'py-2', frameClassName)}>
    <textarea rows={rows} className={cn(bare, 'resize-y', className)} {...props} />
  </div>
);

export interface SelectProps extends ComponentProps<'select'> {
  frameClassName?: string;
}

/** The platform select: the right control for a short closed list, on every device. */
export const Select = ({ className, frameClassName, children, ...props }: SelectProps) => (
  <div className={cn(frame, 'h-12 compact:h-9', frameClassName)}>
    <select className={cn(bare, 'h-full cursor-pointer', className)} {...props}>
      {children}
    </select>
  </div>
);

export interface CheckboxProps extends Omit<ComponentProps<'input'>, 'type'> {
  /** Shows the mixed state of a "select all" box when only some rows are selected. */
  indeterminate?: boolean;
}

/** A real checkbox, 20 px in a 32 px hit area, monochrome through `accent-color`. */
export const Checkbox = ({ indeterminate = false, className, ...props }: CheckboxProps) => (
  <span className="inline-flex size-8 shrink-0 items-center justify-center">
    <input
      type="checkbox"
      ref={(node) => {
        if (node) node.indeterminate = indeterminate;
      }}
      className={cn('size-5 cursor-pointer accent-fg disabled:cursor-not-allowed', className)}
      {...props}
    />
  </span>
);
