import { useId, useState, type ReactNode } from 'react';
import { cn } from '../lib/cn';

export interface ChartSeries {
  name: string;
  /** One value per category, in category order. `null` where there is no data yet. */
  values: (number | null)[];
}

export type ChartKind = 'line' | 'bar' | 'stacked-bar' | 'funnel' | 'heatmap';

export interface ChartProps {
  kind: ChartKind;
  /** Names the chart for assistive technology and captions its table. */
  title: string;
  /** The x-axis labels (days, weeks, funnel steps, heatmap columns). */
  categories: string[];
  /** One series, or several for line, stacked bar and heatmap (heatmap: one series per row). */
  series: ChartSeries[];
  /** Formats a value for labels and the table ("412", "62%"). */
  formatValue?: (value: number) => string;
  labels: {
    /** Accessible name of the view switch ("View as"). */
    viewAs: string;
    chart: string;
    /** "Show as table" */
    table: string;
    /** Header of the first table column ("Day", "Step", "Sign-up week"). */
    category: string;
    /** Shown in the table where a value is missing ("No data"). */
    empty: string;
  };
  /** Start on the table instead of the chart. */
  defaultView?: 'chart' | 'table';
  className?: string;
}

// Series are told apart without hue (admin spec section 1.8): each has its own line style and
// marker, and is labelled directly at its last point.
const LINE_STYLES = [
  { dash: undefined, marker: 'circle' },
  { dash: '6 4', marker: 'square' },
  { dash: '2 4', marker: 'diamond' },
  { dash: '10 4 2 4', marker: 'triangle' },
] as const;
// Stacked segments: solid Ink, then textures, so they differ in print and for colour-blind readers.
const SEGMENT_FILLS = ['solid', 'hatch', 'dots', 'outline'] as const;
// The sequential neutral ramp for the heatmap, light to dark, with the text colour that keeps
// each cell's number readable.
const RAMP = [
  'bg-sunken text-fg',
  'bg-border text-fg',
  'bg-fg-3 text-bg',
  'bg-fg-2 text-bg',
  'bg-fg text-bg',
] as const;

const W = 560;
const H = 220;
const PAD = { top: 16, right: 96, bottom: 28, left: 44 };

const niceMax = (max: number) => {
  if (max <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * magnitude >= max) ?? 10;
  return step * magnitude;
};

const Marker = ({
  shape,
  x,
  y,
}: {
  shape: (typeof LINE_STYLES)[number]['marker'];
  x: number;
  y: number;
}) => {
  const common = { className: 'fill-bg stroke-fg', strokeWidth: 2 } as const;
  if (shape === 'circle') return <circle cx={x} cy={y} r={4} {...common} />;
  if (shape === 'square') return <rect x={x - 4} y={y - 4} width={8} height={8} {...common} />;
  if (shape === 'diamond')
    return <path d={`M${x} ${y - 5}L${x + 5} ${y}L${x} ${y + 5}L${x - 5} ${y}Z`} {...common} />;
  return <path d={`M${x} ${y - 5}L${x + 5} ${y + 4}L${x - 5} ${y + 4}Z`} {...common} />;
};

const Axes = ({ max, format }: { max: number; format: (value: number) => string }) => (
  <g className="text-fg-2">
    {[0, 0.5, 1].map((share) => {
      const y = PAD.top + (H - PAD.top - PAD.bottom) * (1 - share);
      return (
        <g key={share}>
          <line
            x1={PAD.left}
            x2={W - PAD.right}
            y1={y}
            y2={y}
            className="stroke-border"
            strokeWidth={1}
          />
          <text x={PAD.left - 8} y={y + 4} textAnchor="end" className="fill-current text-caption">
            {format(max * share)}
          </text>
        </g>
      );
    })}
  </g>
);

const CategoryLabels = ({
  categories,
  xAt,
}: {
  categories: string[];
  xAt: (index: number) => number;
}) => (
  <g className="text-fg-2">
    {categories.map((category, index) => (
      <text
        key={category}
        x={xAt(index)}
        y={H - 8}
        textAnchor="middle"
        className="fill-current text-caption"
      >
        {category}
      </text>
    ))}
  </g>
);

const LineChart = ({ categories, series, format }: DrawProps) => {
  const max = niceMax(Math.max(...series.flatMap((s) => s.values.map((value) => value ?? 0))));
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const xAt = (index: number) =>
    PAD.left + (categories.length > 1 ? (plotW * index) / (categories.length - 1) : plotW / 2);
  const yAt = (value: number) => PAD.top + plotH * (1 - value / max);
  return (
    <>
      <Axes max={max} format={format} />
      <CategoryLabels categories={categories} xAt={xAt} />
      {series.map((item, seriesIndex) => {
        const style = LINE_STYLES[seriesIndex % LINE_STYLES.length]!;
        const points = item.values
          .map((value, index) => (value === null ? null : ([xAt(index), yAt(value)] as const)))
          .filter((point) => point !== null);
        const last = points.at(-1);
        return (
          <g key={item.name}>
            <polyline
              points={points.map(([x, y]) => `${x},${y}`).join(' ')}
              fill="none"
              className="stroke-fg"
              strokeWidth={2}
              strokeDasharray={style.dash}
              strokeLinejoin="round"
            />
            {points.map(([x, y]) => (
              <Marker key={x} shape={style.marker} x={x} y={y} />
            ))}
            {last ? (
              <text x={last[0] + 10} y={last[1] + 4} className="fill-fg text-caption font-bold">
                {item.name}
              </text>
            ) : null}
          </g>
        );
      })}
    </>
  );
};

const BarChart = ({
  categories,
  series,
  format,
  stacked,
  patternId,
}: DrawProps & { stacked: boolean; patternId: string }) => {
  const totals = categories.map((_, index) =>
    series.reduce((sum, item) => sum + (item.values[index] ?? 0), 0),
  );
  const max = niceMax(
    Math.max(...(stacked ? totals : series.flatMap((s) => s.values.map((v) => v ?? 0)))),
  );
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const band = plotW / categories.length;
  const barW = Math.min(40, band * 0.6);
  const xAt = (index: number) => PAD.left + band * index + band / 2;
  const fillFor = (index: number) => {
    const fill = SEGMENT_FILLS[index % SEGMENT_FILLS.length];
    if (fill === 'solid') return { className: 'fill-fg stroke-fg' };
    if (fill === 'outline') return { className: 'fill-bg stroke-fg' };
    return { fill: `url(#${patternId}-${fill})`, className: 'stroke-fg' };
  };
  return (
    <>
      <defs>
        <pattern
          id={`${patternId}-hatch`}
          width="6"
          height="6"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width="6" height="6" className="fill-bg" />
          <line x1="0" y1="0" x2="0" y2="6" className="stroke-fg" strokeWidth="3" />
        </pattern>
        <pattern id={`${patternId}-dots`} width="6" height="6" patternUnits="userSpaceOnUse">
          <rect width="6" height="6" className="fill-bg" />
          <circle cx="3" cy="3" r="1.5" className="fill-fg" />
        </pattern>
      </defs>
      <Axes max={max} format={format} />
      <CategoryLabels categories={categories} xAt={xAt} />
      {categories.map((category, index) => {
        let top = PAD.top + plotH;
        const items = stacked ? series : series.slice(0, 1);
        return (
          <g key={category}>
            {items.map((item, seriesIndex) => {
              const value = item.values[index] ?? 0;
              const height = (plotH * value) / max;
              top -= height;
              return (
                <rect
                  key={item.name}
                  x={xAt(index) - barW / 2}
                  y={top}
                  width={barW}
                  height={height}
                  strokeWidth={1}
                  {...fillFor(seriesIndex)}
                />
              );
            })}
            <text
              x={xAt(index)}
              y={top - 6}
              textAnchor="middle"
              className="fill-fg text-caption font-bold"
            >
              {format(stacked ? (totals[index] ?? 0) : (series[0]?.values[index] ?? 0))}
            </text>
          </g>
        );
      })}
      {stacked
        ? series.map((item, index) => (
            <g
              key={item.name}
              transform={`translate(${W - PAD.right + 12} ${PAD.top + index * 20})`}
            >
              <rect width={12} height={12} strokeWidth={1} {...fillFor(index)} />
              <text x={18} y={10} className="fill-fg text-caption font-bold">
                {item.name}
              </text>
            </g>
          ))
        : null}
    </>
  );
};

interface DrawProps {
  categories: string[];
  series: ChartSeries[];
  format: (value: number) => string;
}

const Funnel = ({ categories, series, format }: DrawProps) => {
  const values = series[0]?.values ?? [];
  const first = values[0] ?? 0;
  return (
    <ol className="flex flex-col gap-3">
      {categories.map((category, index) => {
        const value = values[index] ?? 0;
        const share = first > 0 ? value / first : 0;
        return (
          <li key={category}>
            <div className="flex justify-between gap-3 text-body-sm font-bold">
              <span>{category}</span>
              <span className="tabular-nums">
                {format(value)} · {Math.round(share * 100)}%
              </span>
            </div>
            <div aria-hidden className="mt-1 h-3 rounded-sm bg-sunken">
              <div
                className="h-3 rounded-sm bg-fg"
                style={{ width: `${Math.max(share * 100, 1)}%` }}
              />
            </div>
          </li>
        );
      })}
    </ol>
  );
};

const DataTableView = ({
  title,
  categories,
  series,
  format,
  labels,
  heat,
}: DrawProps & { title: string; labels: ChartProps['labels']; heat: boolean }) => {
  const all = series.flatMap((item) => item.values.filter((value) => value !== null));
  const min = Math.min(...all);
  const span = Math.max(...all) - min || 1;
  const rampFor = (value: number) =>
    RAMP[Math.min(RAMP.length - 1, Math.floor(((value - min) / span) * RAMP.length))];
  // A heatmap lists its series down the side and its categories across the top; every other
  // chart lists categories down the side, one column per series.
  const rows = heat ? series.map((item) => item.name) : categories;
  const columns = heat ? categories : series.map((item) => item.name);
  const valueAt = (row: number, column: number) =>
    heat ? series[row]?.values[column] : series[column]?.values[row];
  return (
    <table
      className={cn(
        'w-full text-left text-body-sm',
        heat ? 'border-separate border-spacing-1' : 'border-collapse',
      )}
    >
      <caption className="pb-2 text-left text-fg-2">{title}</caption>
      <thead>
        <tr className={heat ? undefined : 'border-b border-border-strong'}>
          <th scope="col" className="px-3 py-2 text-label text-fg-2 uppercase">
            {labels.category}
          </th>
          {columns.map((column) => (
            <th key={column} scope="col" className="px-3 py-2 text-label text-fg-2 uppercase">
              {column}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, rowIndex) => (
          <tr key={row} className={heat ? undefined : 'border-b'}>
            <th scope="row" className="px-3 py-2 font-bold whitespace-nowrap">
              {row}
            </th>
            {columns.map((column, columnIndex) => {
              const value = valueAt(rowIndex, columnIndex);
              if (value === null || value === undefined) {
                return (
                  <td
                    key={column}
                    className={cn('px-3 py-2 text-fg-2', heat && 'border border-dashed')}
                  >
                    <span className={heat ? 'sr-only' : undefined}>{labels.empty}</span>
                  </td>
                );
              }
              return (
                <td
                  key={column}
                  className={cn(
                    'px-3 py-2 tabular-nums',
                    heat && cn('border text-center font-bold', rampFor(value)),
                  )}
                >
                  {format(value)}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
};

/**
 * Line, bar, stacked bar, funnel and cohort heatmap. Every chart has a "Show as table" view
 * with the same numbers, and no chart depends on colour: series differ by line style, marker,
 * texture and direct labels. There is no 3D and no pie chart.
 */
export const Chart = ({
  kind,
  title,
  categories,
  series,
  formatValue = (value) => String(value),
  labels,
  defaultView = 'chart',
  className,
}: ChartProps) => {
  const [view, setView] = useState(defaultView);
  const patternId = useId().replace(/:/g, '');
  const draw = { categories, series, format: formatValue };

  let body: ReactNode;
  if (view === 'table') {
    body = <DataTableView {...draw} title={title} labels={labels} heat={false} />;
  } else if (kind === 'heatmap') {
    // The heatmap is already a table of numbers, shaded; "Show as table" drops the shading.
    body = <DataTableView {...draw} title={title} labels={labels} heat />;
  } else if (kind === 'funnel') {
    body = <Funnel {...draw} />;
  } else {
    body = (
      <svg
        role="img"
        aria-label={title}
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full font-sans"
      >
        {kind === 'line' ? (
          <LineChart {...draw} />
        ) : (
          <BarChart {...draw} stacked={kind === 'stacked-bar'} patternId={patternId} />
        )}
      </svg>
    );
  }

  const option = (value: 'chart' | 'table', label: string) => (
    <button
      type="button"
      aria-pressed={view === value}
      onClick={() => setView(value)}
      className={cn(
        'min-h-8 px-3 text-caption font-bold text-fg-2 -outline-offset-2',
        view === value && 'bg-sunken text-fg inset-ring-2 inset-ring-fg',
      )}
    >
      {label}
    </button>
  );

  return (
    <div className={cn('flex flex-col gap-3', className)} data-chart={kind} data-view={view}>
      <div
        role="group"
        aria-label={labels.viewAs}
        className="inline-flex self-end overflow-hidden rounded-sm border border-border-strong"
      >
        {option('chart', labels.chart)}
        {option('table', labels.table)}
      </div>
      {body}
    </div>
  );
};
