import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { cn } from '../lib/cn';
import { Chart, type ChartProps } from './chart';
import { JsonDiff, diffChange, diffRecords } from './json-diff';
import { MediaViewer, VoiceNote } from './media-viewer';

const chartLabels: ChartProps['labels'] = {
  viewAs: 'View as',
  chart: 'Chart',
  table: 'Show as table',
  category: 'Day',
  empty: 'No data',
};
const days = ['Mon', 'Tue', 'Wed'];

describe('Chart', () => {
  it('labels each line series by name in the chart, not by colour', () => {
    render(
      <Chart
        kind="line"
        title="Daily active members"
        categories={days}
        series={[
          { name: 'Lagos', values: [190, 184, 205] },
          { name: 'Nigeria beta', values: [108, 115, null] },
        ]}
        labels={chartLabels}
      />,
    );
    const chart = screen.getByRole('img', { name: 'Daily active members' });
    expect(within(chart).getByText('Lagos')).toBeInTheDocument();
    expect(within(chart).getByText('Nigeria beta')).toBeInTheDocument();
    const dashes = [...chart.querySelectorAll('polyline')].map((line) =>
      line.getAttribute('stroke-dasharray'),
    );
    expect(new Set(dashes).size).toBe(2);
  });

  it.each(['line', 'bar', 'stacked-bar', 'funnel', 'heatmap'] as const)(
    'offers "Show as table" with the same numbers for a %s chart',
    (kind) => {
      render(
        <Chart
          kind={kind}
          title="Intros started"
          categories={days}
          series={[
            { name: 'Text', values: [412, 455, 438] },
            { name: 'Voice', values: [40, 51, null] },
          ]}
          labels={chartLabels}
          formatValue={(value) => `${value}`}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Show as table' }));
      expect(screen.getByRole('button', { name: 'Show as table' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      const table = screen.getByRole('table', { name: 'Intros started' });
      expect(within(table).getByRole('columnheader', { name: 'Day' })).toBeVisible();
      expect(within(table).getByRole('row', { name: 'Tue 455 51' })).toBeVisible();
      expect(within(table).getByRole('row', { name: 'Wed 438 No data' })).toBeVisible();
    },
  );

  it('writes the number in every heatmap cell and leaves future cells empty', () => {
    render(
      <Chart
        kind="heatmap"
        title="Who keeps coming back"
        categories={['Wk 0', 'Wk 1']}
        series={[
          { name: 'Week of 20 Oct', values: [100, 62] },
          { name: 'Week of 27 Oct', values: [100, null] },
        ]}
        labels={{ ...chartLabels, category: 'Sign-up week' }}
        formatValue={(value) => `${value}%`}
      />,
    );
    expect(screen.getByRole('row', { name: 'Week of 20 Oct 100% 62%' })).toBeVisible();
    expect(screen.getByRole('row', { name: 'Week of 27 Oct 100% No data' })).toBeVisible();
  });

  it('gives each funnel step its count and its share of the first step', () => {
    render(
      <Chart
        kind="funnel"
        title="Sign-up to Black Badge"
        categories={['Signed up', 'Verified']}
        series={[{ name: 'Members', values: [2000, 500] }]}
        labels={chartLabels}
      />,
    );
    expect(screen.getByText('2000 · 100%')).toBeVisible();
    expect(screen.getByText('500 · 25%')).toBeVisible();
  });

  it('draws a chart with no values without failing', () => {
    render(
      <Chart
        kind="bar"
        title="Empty"
        categories={days}
        series={[{ name: 'Intros', values: [0, 0, 0] }]}
        labels={chartLabels}
        defaultView="chart"
      />,
    );
    expect(screen.getByRole('img', { name: 'Empty' })).toBeInTheDocument();
  });
});

describe('JsonDiff', () => {
  const labels = {
    field: 'Setting',
    before: 'Now',
    after: 'After approval',
    added: 'added',
    removed: 'removed',
    changed: 'changed',
    unchanged: 'unchanged',
    empty: 'Not set',
  };

  it('classifies each field', () => {
    expect(diffChange({ before: '5', after: '8' })).toBe('changed');
    expect(diffChange({ before: '5', after: '5' })).toBe('unchanged');
    expect(diffChange({ after: '8' })).toBe('added');
    expect(diffChange({ before: '5' })).toBe('removed');
    expect(diffChange({})).toBe('unchanged');
  });

  it('compares two records field by field', () => {
    expect(diffRecords({ cap: 25, offers: false }, { cap: 50, note: 'x' })).toEqual([
      { path: 'cap', field: 'cap', before: '25', after: '50' },
      { path: 'offers', field: 'offers', before: 'false', after: undefined },
      { path: 'note', field: 'note', before: undefined, after: 'x' },
    ]);
  });

  it('says the change in words on every row, with + and − on changed values', () => {
    render(
      <JsonDiff
        caption="What changes if this request is approved"
        labels={labels}
        rows={[
          { path: 'threshold', field: 'Low-supply notice', before: '5', after: '8' },
          { path: 'cap', field: 'Daily cap', before: '25', after: '25' },
          { path: 'flag', field: 'New flag', after: 'on' },
          { path: 'old', field: 'Old flag', before: 'on' },
        ]}
      />,
    );
    const table = screen.getByRole('table', { name: 'What changes if this request is approved' });
    expect(
      within(table).getByRole('row', { name: 'Low-supply notice 5 removed 8 changed' }),
    ).toBeVisible();
    expect(within(table).getByRole('row', { name: 'Daily cap 25 25 unchanged' })).toBeVisible();
    expect(within(table).getByRole('row', { name: 'New flag Not set on added' })).toBeVisible();
    expect(
      within(table).getByRole('row', { name: 'Old flag on removed Not set removed' }),
    ).toBeVisible();
  });
});

describe('MediaViewer', () => {
  const labels = {
    region: 'Photos of Zara',
    previous: 'Previous',
    next: 'Next',
    position: (current: number, total: number) => `${current} of ${total}`,
    loadFailedTitle: "Couldn't load evidence.",
    loadFailedBody: 'The media link expired.',
    reload: 'Get a new link',
  };
  const photos = [
    { id: 'a', src: 'https://media.invalid/a', alt: 'Photo 1 of 2 of Zara' },
    { id: 'b', src: 'https://media.invalid/b', alt: 'Photo 2 of 2 of Zara' },
  ];

  it('moves between photos by button and by arrow key, and stops at the ends', () => {
    render(
      <MediaViewer
        photos={photos}
        labels={labels}
        watermark="Tunde Bello · 7 Dec 2026, 21:04 WAT"
      />,
    );
    expect(screen.getByRole('img', { name: 'Photo 1 of 2 of Zara' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('img', { name: 'Photo 2 of 2 of Zara' })).toBeVisible();
    expect(screen.getByText('2 of 2')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('group', { name: 'Photos of Zara' }), { key: 'ArrowLeft' });
    expect(screen.getByRole('img', { name: 'Photo 1 of 2 of Zara' })).toBeVisible();
    expect(screen.getByText('Tunde Bello · 7 Dec 2026, 21:04 WAT')).toBeInTheDocument();
  });

  it('says so and offers a new link when the presigned URL has expired', () => {
    const onReload = vi.fn();
    render(<MediaViewer photos={photos} labels={labels} onReload={onReload} />);
    fireEvent.error(screen.getByRole('img'));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load evidence.");
    fireEvent.click(screen.getByRole('button', { name: 'Get a new link' }));
    expect(onReload).toHaveBeenCalledOnce();
  });

  it('renders nothing without photos', () => {
    const { container } = render(<MediaViewer photos={[]} labels={labels} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('VoiceNote', () => {
  const labels = {
    region: 'Voice note from Zara',
    play: 'Play voice note',
    pause: 'Pause voice note',
    position: 'Position',
    transcript: 'Transcript',
    keyboardHint: 'Space to play or pause.',
    loadFailedTitle: "Couldn't load the voice note.",
    loadFailedBody: 'The media link expired.',
  };

  it('has a labelled play button, a scrubber with its time in words, and the transcript', () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    render(
      <VoiceNote
        src="https://media.invalid/v"
        durationSeconds={18}
        transcript="Hi Tunde."
        labels={labels}
      />,
    );
    expect(screen.getByRole('slider', { name: 'Position' })).toHaveAttribute(
      'aria-valuetext',
      '0:00 / 0:18',
    );
    expect(screen.getByText('Hi Tunde.')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Play voice note' }));
    expect(play).toHaveBeenCalledOnce();
    fireEvent.play(document.querySelector('audio')!);
    expect(screen.getByRole('button', { name: 'Pause voice note' })).toBeVisible();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Pause voice note' }), {
      key: 'ArrowRight',
    });
    expect(screen.getByRole('slider', { name: 'Position' })).toHaveAttribute(
      'aria-valuetext',
      '0:05 / 0:18',
    );
    fireEvent.change(screen.getByRole('slider', { name: 'Position' }), { target: { value: '60' } });
    expect(screen.getByRole('slider', { name: 'Position' })).toHaveAttribute(
      'aria-valuetext',
      '0:18 / 0:18',
    );
    play.mockRestore();
  });

  it('reports a file that will not load', () => {
    render(<VoiceNote src="https://media.invalid/v" labels={labels} />);
    fireEvent.error(document.querySelector('audio')!);
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the voice note.");
  });
});

describe('cn', () => {
  it('keeps a type class when a colour class follows, and lets the later size win', () => {
    expect(cn('text-h1', 'text-fg-2')).toBe('text-h1 text-fg-2');
    expect(cn('text-body', 'text-body-sm')).toBe('text-body-sm');
  });
});
