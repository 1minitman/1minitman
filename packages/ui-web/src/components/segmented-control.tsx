import { cn } from '../lib/cn';

export interface SegmentedOption<TValue extends string> {
  value: TValue;
  label: string;
}

export interface SegmentedControlProps<TValue extends string> {
  /** Names the group ("Theme"). */
  label: string;
  options: readonly SegmentedOption<TValue>[];
  value: TValue;
  onChange: (value: TValue) => void;
  className?: string;
  /** P-1079 (TRX-855): an error tied to the group, from `useGroupError`. */
  'aria-invalid'?: true;
  /** The id of the group's error, from `useGroupError`. */
  'aria-describedby'?: string;
  'data-testid'?: string;
}

/**
 * A short set of choices where one is always on (theme, density). Each choice is a button
 * with `aria-pressed`; the chosen one is inverted, so the state never rests on colour alone.
 */
export const SegmentedControl = <TValue extends string>({
  label,
  options,
  value,
  onChange,
  className,
  ...rest
}: SegmentedControlProps<TValue>) => (
  <div
    role="group"
    aria-label={label}
    className={cn('inline-flex rounded-sm border border-border-strong p-0.5', className)}
    {...rest}
  >
    {options.map((option) => {
      const pressed = option.value === value;
      return (
        <button
          key={option.value}
          type="button"
          aria-pressed={pressed}
          onClick={() => onChange(option.value)}
          className={cn(
            'inline-flex min-h-9 items-center justify-center rounded-sm px-3 text-body-sm font-bold whitespace-nowrap',
            pressed ? 'bg-inverse-bg text-inverse-fg' : 'text-fg-2 hover:bg-surface hover:text-fg',
          )}
        >
          {option.label}
        </button>
      );
    })}
  </div>
);
