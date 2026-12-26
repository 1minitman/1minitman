import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DateRangeFilter,
  resolveDateRange,
  type AnyDateRange,
  type DatePreset,
  type DateRangeValue,
} from './date-range-filter';
import { FilterBar, SEARCH_DEBOUNCE_MS, type FilterBarProps } from './filter-bar';

const labels = { moreFilters: 'More filters', clearAll: 'Clear all', closeMoreFilters: 'Close' };
const bar = (props: Partial<FilterBarProps> = {}) => {
  const handlers = { onSearch: vi.fn(), onRemoveChip: vi.fn(), onClearAll: vi.fn() };
  const view = (value: string) => (
    <FilterBar
      label="Filter members"
      search={{
        value,
        onChange: handlers.onSearch,
        label: 'Search members',
        placeholder: 'Search name, short id, phone or email',
      }}
      chips={[
        { id: 'country', label: 'Country: Nigeria', removeLabel: 'Remove filter Country: Nigeria' },
      ]}
      onRemoveChip={handlers.onRemoveChip}
      onClearAll={handlers.onClearAll}
      labels={labels}
      {...props}
    />
  );
  const utils = render(view(''));
  return { ...handlers, rerender: (value: string) => utils.rerender(view(value)) };
};
const type = (value: string) =>
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search members' }), {
    target: { value },
  });
const pass = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

describe('FilterBar', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('is a search landmark that says which fields it searches', () => {
    bar();
    expect(screen.getByRole('search', { name: 'Filter members' })).toBeVisible();
    expect(screen.getByPlaceholderText('Search name, short id, phone or email')).toBeVisible();
  });

  it('waits 300 ms after the last keystroke before searching', () => {
    const { onSearch } = bar();
    type('ad');
    pass(200);
    type('ada');
    pass(299);
    expect(onSearch).not.toHaveBeenCalled();
    pass(1);
    expect(onSearch).toHaveBeenCalledExactlyOnceWith('ada');
  });

  it('needs two characters, except for an exact identifier or an emptied field', () => {
    const { onSearch } = bar();
    type('a');
    pass(1000);
    expect(onSearch).not.toHaveBeenCalled();
    type('ad');
    pass(300);
    type('');
    pass(300);
    expect(onSearch.mock.calls).toEqual([['ad'], ['']]);
  });

  it('searches a one-character exact identifier at once the wait has passed', () => {
    const onSearch = vi.fn();
    bar({
      search: {
        value: '',
        onChange: onSearch,
        label: 'Search members',
        placeholder: 'Search',
        isExactIdentifier: (value) => /^\d+$/.test(value),
      },
    });
    type('7');
    pass(300);
    expect(onSearch).toHaveBeenCalledExactlyOnceWith('7');
  });

  it('follows the URL when the value changes from outside', () => {
    const { rerender, onSearch } = bar();
    rerender('zara');
    expect(screen.getByRole('searchbox')).toHaveValue('zara');
    pass(1000);
    expect(onSearch).not.toHaveBeenCalled();
  });

  it('removes one filter from its chip and everything from Clear all', () => {
    const { onRemoveChip, onClearAll } = bar();
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Country: Nigeria' }));
    expect(onRemoveChip).toHaveBeenCalledExactlyOnceWith('country');
    type('zara');
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(onClearAll).toHaveBeenCalledOnce();
    expect(screen.getByRole('searchbox')).toHaveValue('');
  });

  // P-1108 (TRX-882): a "flaky" admin e2e found this. Under load the router writes the URL a
  // render after Clear all; the wait for the emptied search box then wrote `without('q')` from the
  // filters of that earlier render, and `?result=failed` came back.
  type Url = { q?: string; result?: string };
  const Screen = ({ routerLagMs }: { routerLagMs: number }) => {
    const [url, setUrl] = useState<Url>({ q: 'bola', result: 'failed' });
    const without = (): Url => {
      const next = { ...url };
      delete next.q;
      return next;
    };
    return (
      <>
        <FilterBar
          label="Filter attempts"
          search={{
            value: url.q ?? '',
            // As the screens do: the rest of the URL from this render's filters.
            onChange: (value) => setUrl(value ? { ...url, q: value } : without()),
            label: 'Search attempts',
            placeholder: 'Search',
          }}
          chips={[]}
          onRemoveChip={() => undefined}
          onClearAll={() => setTimeout(() => setUrl({}), routerLagMs)}
          labels={labels}
        />
        <button type="button" onClick={() => setUrl({ ...url, result: undefined })}>
          Any result
        </button>
        <output aria-label="url">{JSON.stringify(url)}</output>
      </>
    );
  };

  it.each([0, 50, 299])(
    'Clear all leaves no filter behind when the URL changes %i ms later (P-1108)',
    (lag) => {
      render(<Screen routerLagMs={lag} />);
      fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
      pass(lag);
      pass(SEARCH_DEBOUNCE_MS * 3);
      expect(screen.getByRole('status', { name: 'url' })).toHaveTextContent('{}');
      expect(screen.getByRole('searchbox')).toHaveValue('');
    },
  );

  it('a search typed just before another filter changes keeps that change (P-1108)', () => {
    render(<Screen routerLagMs={0} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zara' } });
    pass(100);
    fireEvent.click(screen.getByRole('button', { name: 'Any result' }));
    pass(SEARCH_DEBOUNCE_MS);
    expect(screen.getByRole('status', { name: 'url' })).toHaveTextContent('{"q":"zara"}');
  });

  it('Clear all schedules no search write of its own (P-1108)', () => {
    const { onSearch, rerender } = bar();
    rerender('bola');
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    pass(SEARCH_DEBOUNCE_MS * 3);
    expect(onSearch).not.toHaveBeenCalled();
  });

  it('a wait that ends after the URL already holds its value writes nothing (P-1108)', () => {
    const { onSearch, rerender } = bar();
    type('zara');
    pass(100);
    rerender('zara'); // the back button, or a saved view, set the same text meanwhile
    pass(SEARCH_DEBOUNCE_MS);
    expect(onSearch).not.toHaveBeenCalled();
  });

  it('hides Clear all when nothing is set, and opens the other filters in a dialog', () => {
    bar({ chips: [], moreFilters: { title: 'More filters for members', content: <p>Plan</p> } });
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More filters' }));
    expect(screen.getByRole('dialog', { name: 'More filters for members' })).toHaveTextContent(
      'Plan',
    );
  });
});

describe('resolveDateRange', () => {
  const lagos = 'Africa/Lagos';
  // 7 Dec 2026, 00:30 in Lagos (UTC+1): still 6 Dec in UTC.
  const now = new Date('2026-12-06T23:30:00Z');
  const iso = (range: { from: Date; to: Date }) => [
    range.from.toISOString(),
    range.to.toISOString(),
  ];

  it.each<[DateRangeValue, string, string]>([
    [{ preset: 'today' }, '2026-12-06T23:00:00.000Z', '2026-12-07T23:00:00.000Z'],
    [{ preset: '7d' }, '2026-11-30T23:00:00.000Z', '2026-12-07T23:00:00.000Z'],
    [{ preset: '30d' }, '2026-11-07T23:00:00.000Z', '2026-12-07T23:00:00.000Z'],
    [{ preset: '90d' }, '2026-09-08T23:00:00.000Z', '2026-12-07T23:00:00.000Z'],
    [{ preset: 'this_month' }, '2026-11-30T23:00:00.000Z', '2026-12-07T23:00:00.000Z'],
    [
      { preset: 'custom', from: '2026-08-01', to: '2026-08-31' },
      '2026-07-31T23:00:00.000Z',
      '2026-08-31T23:00:00.000Z',
    ],
  ])('%j starts and ends at midnight in the console zone', (value, from, to) => {
    expect(iso(resolveDateRange(value, now, lagos))).toEqual([from, to]);
  });

  it('"24h" is the last 24 hours up to now, in any zone', () => {
    expect(iso(resolveDateRange({ preset: '24h' }, now, lagos))).toEqual([
      '2026-12-05T23:30:00.000Z',
      '2026-12-06T23:30:00.000Z',
    ]);
  });

  it('follows the zone: the same instant is a different day in UTC', () => {
    expect(iso(resolveDateRange({ preset: 'today' }, now, 'UTC'))).toEqual([
      '2026-12-06T00:00:00.000Z',
      '2026-12-07T00:00:00.000Z',
    ]);
  });

  it('keeps midnight right across a daylight-saving change', () => {
    // London leaves summer time on 25 Oct 2026: that day is 25 hours long.
    const range = resolveDateRange(
      { preset: 'custom', from: '2026-10-25', to: '2026-10-25' },
      now,
      'Europe/London',
    );
    expect(iso(range)).toEqual(['2026-10-24T23:00:00.000Z', '2026-10-26T00:00:00.000Z']);
  });
});

describe('DateRangeFilter', () => {
  const presets = {
    '24h': 'Last 24 hours',
    today: 'Today',
    '7d': '7 days',
    '30d': '30 days',
    '90d': '90 days',
    this_month: 'This month',
    custom: 'Custom',
  };
  const Filter = ({ only }: { only?: DatePreset[] }) => {
    const [value, setValue] = useState<DateRangeValue>({ preset: '7d' });
    return (
      <DateRangeFilter
        {...(only ? { presets: only } : {})}
        label="Joined"
        value={value}
        onChange={setValue}
        timeZone="Africa/Lagos"
        timeZoneLabel="WAT"
        now={() => new Date('2026-12-06T23:30:00Z')}
        labels={{ presets, from: 'From', to: 'To', utc: 'UTC' }}
      />
    );
  };

  it('offers only the presets a page lists, in its order', () => {
    render(<Filter only={['24h', '7d', 'custom']} />);
    const select = screen.getByRole('combobox', { name: 'Joined' });
    expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
      'Last 24 hours',
      '7 days',
      'Custom',
    ]);
  });

  it('lists the six presets and shows the range in the console zone, with UTC on hover', () => {
    render(<Filter />);
    const select = screen.getByRole('combobox', { name: 'Joined' });
    expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
      'Today',
      '7 days',
      '30 days',
      '90 days',
      'This month',
      'Custom',
    ]);
    const range = screen.getByText(/WAT/);
    expect(range).toHaveTextContent('1 Dec 2026, 00:00 – 7 Dec 2026, 23:59 WAT');
    expect(range).toHaveAttribute('title', '30 Nov 2026, 23:00 – 7 Dec 2026, 22:59 UTC');
    expect(select).toHaveAccessibleDescription(expect.stringContaining('UTC'));
  });

  it('asks for two dates on Custom and shows no range until both are set', () => {
    render(<Filter />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Joined' }), {
      target: { value: 'custom' },
    });
    expect(screen.queryByText(/WAT/)).toBeNull();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-08-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-08-31' } });
    expect(screen.getByText(/WAT/)).toHaveTextContent('1 Aug 2026, 00:00 – 31 Aug 2026, 23:59 WAT');
  });

  it('offers "any time" first where the range is optional, with no range shown for it', () => {
    const AnyFilter = () => {
      const [value, setValue] = useState<DateRangeValue | AnyDateRange>({ preset: 'any' });
      return (
        <DateRangeFilter
          presets={['7d', 'custom']}
          anyLabel="Any time"
          label="Requested"
          value={value}
          onChange={setValue}
          timeZone="Africa/Lagos"
          timeZoneLabel="WAT"
          now={() => new Date('2026-12-06T23:30:00Z')}
          labels={{ presets, from: 'From', to: 'To', utc: 'UTC' }}
        />
      );
    };
    render(<AnyFilter />);
    const select = screen.getByRole('combobox', { name: 'Requested' });
    expect([...select.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
      'Any time',
      '7 days',
      'Custom',
    ]);
    expect(select).toHaveValue('any');
    expect(screen.queryByText(/WAT/)).toBeNull();
    fireEvent.change(select, { target: { value: '7d' } });
    expect(screen.getByText(/WAT/)).toHaveTextContent('1 Dec 2026, 00:00 – 7 Dec 2026, 23:59 WAT');
    fireEvent.change(select, { target: { value: 'any' } });
    expect(screen.queryByText(/WAT/)).toBeNull();
  });
});
