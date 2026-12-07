import { Chart, JsonDiff, SlaTimer, StatTile } from '@1minitman/ui-web';
import { useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { chartLabels, diffLabels, formatSla } from '../lib/labels';
import {
  SAMPLE_BARS,
  SAMPLE_COHORTS,
  SAMPLE_DAYS,
  SAMPLE_DIFF,
  SAMPLE_FUNNEL,
  SAMPLE_LINE,
  SAMPLE_STACK,
} from './fixtures';
import { GallerySection, Specimen } from './section';

const MINUTE = 60_000;

export const DataDisplaySection = () => {
  // Fixed when the gallery opens, so the three timers show the three states.
  const [opened] = useState(() => Date.now());
  const link = (props: { className: string; children: ReactNode }) => (
    <a href="#display" {...props} />
  );
  const tile = {
    asOf: t('admin.design.stat_as_of'),
    linkLabel: t('admin.common.view_records'),
    renderLink: link,
  };
  const period = t('admin.design.stat_period');
  const day = chartLabels(t('admin.design.chart_day'));

  return (
    <GallerySection id="display" screen="A-A01e-Display" title={t('admin.design.data_display')}>
      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile
          {...tile}
          label={t('admin.design.stat_reports')}
          value="27"
          comparison={{ direction: 'down', value: '−9', period }}
          sparkline={[36, 34, 33, 31, 30, 28, 27]}
        />
        <StatTile
          {...tile}
          label={t('admin.design.stat_members')}
          value="1,204"
          comparison={{ direction: 'up', value: '+58', period }}
          sparkline={[1100, 1120, 1146, 1160, 1175, 1190, 1204]}
        />
        <StatTile
          {...tile}
          label={t('admin.design.stat_revenue')}
          value="$0.00"
          comparison={{ direction: 'flat', value: '0', period }}
          sparkline={[0, 0, 0, 0, 0, 0, 0]}
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Chart
          kind="line"
          title={t('admin.design.chart_line')}
          categories={SAMPLE_DAYS}
          series={SAMPLE_LINE}
          labels={day}
        />
        <Chart
          kind="bar"
          title={t('admin.design.chart_bar')}
          categories={SAMPLE_DAYS}
          series={SAMPLE_BARS}
          labels={day}
        />
        <Chart
          kind="stacked-bar"
          title={t('admin.design.chart_stacked')}
          categories={SAMPLE_DAYS}
          series={SAMPLE_STACK}
          labels={day}
        />
        <Chart
          kind="funnel"
          title={t('admin.design.chart_funnel')}
          categories={SAMPLE_FUNNEL.steps}
          series={SAMPLE_FUNNEL.series}
          labels={chartLabels(t('admin.design.chart_step'))}
        />
        <Chart
          kind="heatmap"
          title={t('admin.design.chart_heatmap')}
          categories={SAMPLE_COHORTS.weeks}
          series={SAMPLE_COHORTS.series}
          formatValue={(value) => `${value}%`}
          labels={chartLabels(t('admin.design.chart_week'))}
          className="lg:col-span-2"
        />
      </div>

      <Specimen title={t('admin.design.sla')}>
        <div className="flex flex-wrap gap-4">
          <SlaTimer dueAt={new Date(opened + 312 * MINUTE)} formatLabel={formatSla} />
          <SlaTimer dueAt={new Date(opened + 45 * MINUTE)} formatLabel={formatSla} />
          <SlaTimer dueAt={new Date(opened - 25 * MINUTE)} formatLabel={formatSla} />
        </div>
      </Specimen>

      <Specimen title={t('admin.design.diff_caption')}>
        <JsonDiff
          caption={t('admin.design.diff_caption')}
          rows={SAMPLE_DIFF}
          labels={diffLabels()}
        />
      </Specimen>
    </GallerySection>
  );
};
