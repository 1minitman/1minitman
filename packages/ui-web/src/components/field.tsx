import { CircleAlert } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { cn } from '../lib/cn';

/** Length as PostgreSQL `char_length()` counts it: code points, so an emoji counts once. */
export const countCharacters = (value: string) => [...value].length;

/** A counter is always shown for short limits, and otherwise from 80 % of the limit. */
const COUNTER_ALWAYS_UP_TO = 200;
const COUNTER_FROM_SHARE = 0.8;

export interface FieldControlProps {
  id: string;
  'aria-describedby': string | undefined;
  'aria-invalid': true | undefined;
  'aria-required': true | undefined;
}

export interface FieldProps {
  label: string;
  /** "Required" or "Optional", written next to the label: never an asterisk alone. */
  requirement?: string;
  /** Marks the control `aria-required`. */
  required?: boolean;
  /** Help text under the field. */
  hint?: ReactNode;
  /** The failure message under the field: what is wrong and how to fix it. */
  error?: ReactNode;
  /** Shows "used / limit" for a limited field. `value` is the current text. */
  counter?: { value: string; max: number };
  /** Use a fixed id (for an error summary link); otherwise one is generated. */
  id?: string;
  className?: string;
  /** Renders the control. Spread the props onto the input, select or textarea. */
  children: (control: FieldControlProps) => ReactNode;
}

/**
 * Label above, control, then hint, counter and error below, wired for assistive technology:
 * the control is described by its hint, its counter and its error (1MM-STD-21 section 8).
 */
export const Field = ({
  label,
  requirement,
  required,
  hint,
  error,
  counter,
  id: fixedId,
  className,
  children,
}: FieldProps) => {
  const generatedId = useId();
  const id = fixedId ?? generatedId;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const counterId = `${id}-count`;

  const used = counter ? countCharacters(counter.value) : 0;
  const over = counter ? used > counter.max : false;
  const showCounter =
    counter !== undefined &&
    (counter.max <= COUNTER_ALWAYS_UP_TO || used >= counter.max * COUNTER_FROM_SHARE);

  const describedBy =
    [error ? errorId : null, hint ? hintId : null, showCounter ? counterId : null]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-body-sm font-bold">
          {label}
        </label>
        {requirement ? <span className="text-caption text-fg-2">{requirement}</span> : null}
      </div>
      {children({
        id,
        'aria-describedby': describedBy,
        'aria-invalid': error ? true : undefined,
        'aria-required': required ? true : undefined,
      })}
      {hint || showCounter ? (
        <div className="flex items-baseline justify-between gap-2 text-body-sm text-fg-2">
          <span id={hintId}>{hint}</span>
          {showCounter && counter ? (
            <span
              id={counterId}
              // Announced only once the limit is passed (WCAG 4.1.3), not on every keystroke.
              aria-live={over ? 'polite' : 'off'}
              className={cn('shrink-0 font-code text-caption', over && 'font-bold text-fg')}
            >
              {used} / {counter.max}
            </span>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p id={errorId} className="flex items-start gap-1 text-body-sm font-bold">
          <CircleAlert
            aria-hidden
            focusable={false}
            className="mt-0.5 size-4 shrink-0 text-error"
          />
          {error}
        </p>
      ) : null}
    </div>
  );
};
