import { useId } from 'react';
import { cn } from '../lib/cn';
import { Field } from './field';
import { Select, TextInput } from './input';

/** The preset list of admin spec A01. */
export const DATE_PRESETS = ['today', '7d', '30d', '90d', 'this_month', 'custom'] as const;
/**
 * Every preset: A01's, and the rolling last 24 hours, which a page offers by listing it in
 * `presets` (the audit log's default, admin spec A07).
 */
export type DatePreset = (typeof DATE_PRESETS)[number] | '24h';

export type DateRangeValue =
  | { preset: Exclude<DatePreset, 'custom'> }
  /** Calendar dates (`YYYY-MM-DD`) in the console time zone. */
  | { preset: 'custom'; from: string; to: string };

const PRESET_DAYS = { '7d': 7, '30d': 30, '90d': 90 } as const;

const partsIn = (date: Date, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  };
};

/** The instant at which a wall-clock time occurs in a time zone. */
const zonedInstant = (year: number, month: number, day: number, timeZone: string) => {
  // Start from the same wall-clock reading in UTC, then correct by the zone's offset there.
  const guess = Date.UTC(year, month - 1, day);
  const seen = partsIn(new Date(guess), timeZone);
  const offset =
    Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second) - guess;
  return new Date(guess - offset);
};

/**
 * Turns a range choice into the half-open interval `[from, to)` of instants the API filters
 * by. Days begin at midnight in `timeZone`, the console's display zone.
 */
export const resolveDateRange = (value: DateRangeValue, now: Date, timeZone: string) => {
  const today = partsIn(now, timeZone);
  const startOfToday = zonedInstant(today.year, today.month, today.day, timeZone);
  const startOfTomorrow = zonedInstant(today.year, today.month, today.day + 1, timeZone);
  if (value.preset === 'custom') {
    const [fy = 0, fm = 1, fd = 1] = value.from.split('-').map(Number);
    const [ty = 0, tm = 1, td = 1] = value.to.split('-').map(Number);
    return { from: zonedInstant(fy, fm, fd, timeZone), to: zonedInstant(ty, tm, td + 1, timeZone) };
  }
  if (value.preset === '24h') return { from: new Date(now.getTime() - 86_400_000), to: now };
  if (value.preset === 'today') return { from: startOfToday, to: startOfTomorrow };
  if (value.preset === 'this_month') {
    return { from: zonedInstant(today.year, today.month, 1, timeZone), to: startOfTomorrow };
  }
  // "7 days" is today and the six days before it.
  const days = PRESET_DAYS[value.preset];
  return {
    from: zonedInstant(today.year, today.month, today.day - (days - 1), timeZone),
    to: startOfTomorrow,
  };
};

/** No range: the filter is off. Offered only where the page passes `anyLabel`. */
export interface AnyDateRange {
  preset: 'any';
}

interface DateRangeFilterBase {
  label: string;
  /** The console display zone (IANA name), for the range shown under the control. */
  timeZone: string;
  /** Short name of that zone shown to the admin ("WAT"). */
  timeZoneLabel: string;
  /** The presets offered, in order; A01's list when unset. */
  presets?: readonly DatePreset[];
  /** The clock, injectable for tests. */
  now?: () => Date;
  labels: {
    presets: Record<DatePreset, string>;
    from: string;
    to: string;
    /** "UTC" */
    utc: string;
  };
  className?: string;
}

export type DateRangeFilterProps = DateRangeFilterBase &
  (
    | { anyLabel?: undefined; value: DateRangeValue; onChange: (value: DateRangeValue) => void }
    | {
        /** Offers "any time" first, for a page where the range is optional. */
        anyLabel: string;
        value: DateRangeValue | AnyDateRange;
        onChange: (value: DateRangeValue | AnyDateRange) => void;
      }
  );

/**
 * A date range from the preset list, or a custom pair of dates. The chosen range is shown
 * in the console time zone, with the same range in UTC on hover and to screen readers.
 */
export const DateRangeFilter = ({
  label,
  value,
  onChange,
  timeZone,
  timeZoneLabel,
  presets = DATE_PRESETS,
  now = () => new Date(),
  labels,
  className,
  anyLabel,
}: DateRangeFilterProps) => {
  const choose = onChange as (choice: DateRangeValue | AnyDateRange) => void;
  const rangeId = useId();
  const format = (date: Date, zone: string) =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  const range =
    value.preset === 'any' || (value.preset === 'custom' && (value.from === '' || value.to === ''))
      ? undefined
      : resolveDateRange(value, now(), timeZone);
  // The interval is half-open; show its last included minute, as a person would read it.
  const lastMinute = range ? new Date(range.to.getTime() - 60_000) : undefined;

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <Field label={label}>
        {(control) => (
          <Select
            {...control}
            aria-describedby={range ? rangeId : undefined}
            value={value.preset}
            onChange={(event) => {
              const preset = event.target.value as DatePreset | 'any';
              choose(preset === 'custom' ? { preset, from: '', to: '' } : { preset });
            }}
          >
            {anyLabel ? <option value="any">{anyLabel}</option> : null}
            {presets.map((preset) => (
              <option key={preset} value={preset}>
                {labels.presets[preset]}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {value.preset === 'custom' ? (
        <div className="grid grid-cols-2 gap-2">
          <Field label={labels.from}>
            {(control) => (
              <TextInput
                {...control}
                type="date"
                value={value.from}
                max={value.to || undefined}
                onChange={(event) => choose({ ...value, from: event.target.value })}
              />
            )}
          </Field>
          <Field label={labels.to}>
            {(control) => (
              <TextInput
                {...control}
                type="date"
                value={value.to}
                min={value.from || undefined}
                onChange={(event) => choose({ ...value, to: event.target.value })}
              />
            )}
          </Field>
        </div>
      ) : null}
      {range && lastMinute ? (
        <p
          id={rangeId}
          className="text-body-sm text-fg-2 tabular-nums"
          title={`${format(range.from, 'UTC')} – ${format(lastMinute, 'UTC')} ${labels.utc}`}
        >
          {format(range.from, timeZone)} – {format(lastMinute, timeZone)} {timeZoneLabel}
          <span className="sr-only">
            {' '}
            ({format(range.from, 'UTC')} – {format(lastMinute, 'UTC')} {labels.utc})
          </span>
        </p>
      ) : null}
    </div>
  );
};
