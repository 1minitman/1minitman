import { Chart, Select, TextInput } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { chartLabels } from '../lib/labels';
import { memberLabel } from '../lib/reports';
import {
  DAYS_CHOICES,
  DAYS_DEFAULT,
  daySeries,
  percent,
  warnedByPair,
  type MemberRef,
  type RiskSearch,
} from '../lib/risk';
import { surfaceLabel } from './risk-labels';
import { blocksQuery, crossBorderQuery } from './risk-queries';

// A17's count views (MOD-09-ADM-03 part c, P-0795): cross-border risk and block analytics over a
// window of days, for the admin's countries. Counts only: no message text, and never who blocked
// whom. The day series are bar charts with their table view (coordinator, 22 Dec 2026).

const PAIRS_SHOWN = 50;

/** The window and the country, both kept in the URL. */
export function WindowFilters({
  search,
  onChange,
}: {
  search: RiskSearch;
  onChange: (next: RiskSearch) => void;
}) {
  const days = search.days ?? DAYS_DEFAULT;
  const choices: number[] = DAYS_CHOICES.includes(days as never)
    ? [...DAYS_CHOICES]
    : [...DAYS_CHOICES, days].sort((a, b) => a - b);
  return (
    <div className="mb-4 flex flex-wrap items-end gap-4">
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.risk.window')}
        <Select
          value={String(days)}
          frameClassName="w-36"
          data-testid="risk.days"
          onChange={(event) => {
            const next: RiskSearch = { ...search, days: Number(event.target.value) };
            if (next.days === DAYS_DEFAULT) delete next.days;
            onChange(next);
          }}
        >
          {choices.map((value) => (
            <option key={value} value={value}>
              {t('admin.risk.days', { count: value })}
            </option>
          ))}
        </Select>
      </label>
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.risk.country')}
        <TextInput
          defaultValue={search.country ?? ''}
          maxLength={2}
          frameClassName="w-20"
          placeholder="NG"
          data-testid="risk.country"
          onChange={(event) => {
            const value = event.target.value.toUpperCase();
            if (value !== '' && value.length !== 2) return;
            const next = { ...search };
            if (value === '') delete next.country;
            else next.country = value;
            onChange(next);
          }}
        />
      </label>
      <p className="text-body-sm text-fg-2">{t('admin.risk.scope_note')}</p>
    </div>
  );
}

const memberName = (member: MemberRef) =>
  memberLabel(member, t('admin.cases.erased'), t('admin.reports.no_member'));

/**
 * A member, linked to their page while they have one. A member outside the admin's countries
 * comes with their id only (GAP-MOD09-71): it is shown as such, with no link, as their page would
 * be refused.
 */
export function MemberName({ member }: { member: MemberRef }) {
  if (member.user_id && !member.erased && member.nickname === null) {
    return (
      <span data-testid="risk.member_outside">
        <span className="font-mono text-body-sm">{member.user_id}</span>{' '}
        <span className="text-caption text-fg-2">{t('admin.risk.outside_scope')}</span>
      </span>
    );
  }
  return member.user_id && !member.erased ? (
    <Link
      to="/members/$memberId"
      params={{ memberId: member.user_id }}
      className="font-bold underline"
    >
      {memberName(member)}
    </Link>
  ) : (
    <span>{memberName(member)}</span>
  );
}

function Section({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <section className="mb-6" data-testid={testId}>
      {/* P-1080 (TRX-856): the first level under the page's h1. */}
      <h2 className="mb-2 text-heading-sm font-bold">{title}</h2>
      {children}
    </section>
  );
}

function MemberCounts({
  rows,
  testId,
  note,
}: {
  rows: readonly { member: MemberRef; count: number }[];
  testId: string;
  note?: (count: number) => string | null;
}) {
  if (rows.length === 0) return <p className="text-body-sm text-fg-2">{t('admin.risk.none')}</p>;
  return (
    <ol className="list-decimal pl-5 text-body-sm" data-testid={testId}>
      {rows.map((row, index) => (
        <li key={row.member.user_id ?? `erased-${index}`} data-testid={`${testId}.item`}>
          <MemberName member={row.member} /> · <span className="font-mono">{row.count}</span>
          {note?.(row.count) ? (
            <span className="ml-2 font-bold" data-testid={`${testId}.note`}>
              {note(row.count)}
            </span>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function DayChart({
  title,
  rows,
}: {
  title: string;
  rows: readonly { day: string; count: number }[];
}) {
  const series = daySeries(rows);
  return (
    <Chart
      kind="bar"
      title={title}
      categories={series.categories}
      series={[{ name: title, values: series.values }]}
      labels={chartLabels(t('admin.risk.day'))}
    />
  );
}

export function CrossBorderTab({ search }: { search: RiskSearch }) {
  const query = useQuery(crossBorderQuery(search));
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.risk.load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const data = query.data;
  const pairs = warnedByPair(data.warned_messages);
  return (
    <div data-testid="risk.cross_border">
      <Section title={t('admin.risk.new_gold_abroad')} testId="risk.new_gold_abroad">
        <p className="mb-2 text-body-sm text-fg-2">
          {t('admin.risk.new_gold_abroad_limit', { limit: data.new_gold_abroad_limit })}
        </p>
        <MemberCounts
          rows={data.new_gold_abroad}
          testId="risk.new_gold_abroad.list"
          note={(count) => (count >= data.new_gold_abroad_limit ? t('admin.risk.at_limit') : null)}
        />
      </Section>
      <div className="mb-6 grid gap-6 lg:grid-cols-2">
        <DayChart
          title={t('admin.risk.filtered_dm_requests')}
          rows={data.filtered_dm_requests_by_day}
        />
        <DayChart
          title={t('admin.risk.money_scam_escalations')}
          rows={data.money_scam_escalations_by_day}
        />
      </div>
      <Section title={t('admin.risk.money_report_members')} testId="risk.money_report_members">
        <MemberCounts rows={data.money_report_members} testId="risk.money_report_members.list" />
      </Section>
      <Section title={t('admin.risk.warned_messages')} testId="risk.warned_messages">
        <p className="mb-2 text-body-sm text-fg-2">{t('admin.risk.warned_messages_note')}</p>
        {pairs.length === 0 ? (
          <p className="text-body-sm text-fg-2">{t('admin.risk.none')}</p>
        ) : (
          <table className="text-body-sm">
            <caption className="sr-only">{t('admin.risk.warned_messages')}</caption>
            <thead>
              <tr>
                <th scope="col" className="pr-6 text-left">
                  {t('admin.risk.sender_country')}
                </th>
                <th scope="col" className="pr-6 text-left">
                  {t('admin.risk.receiver_country')}
                </th>
                <th scope="col" className="text-right">
                  {t('admin.risk.count')}
                </th>
              </tr>
            </thead>
            <tbody>
              {pairs.slice(0, PAIRS_SHOWN).map((pair) => (
                <tr
                  key={`${pair.sender ?? ''}>${pair.receiver ?? ''}`}
                  data-testid="risk.warned_messages.row"
                >
                  <td className="pr-6 font-mono">{pair.sender ?? t('admin.risk.unknown')}</td>
                  <td className="pr-6 font-mono">{pair.receiver ?? t('admin.risk.unknown')}</td>
                  <td className="text-right font-mono">{pair.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </div>
  );
}

export function BlocksTab({ search }: { search: RiskSearch }) {
  const query = useQuery(blocksQuery(search));
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.risk.load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const data = query.data;
  return (
    <div data-testid="risk.blocks">
      <p className="mb-4 text-body-sm text-fg-2">{t('admin.risk.blocks_note')}</p>
      <div className="mb-6 grid gap-6 lg:grid-cols-2">
        <DayChart title={t('admin.risk.blocks_by_day')} rows={data.by_day} />
        <div className="flex flex-col gap-4">
          <p className="text-body" data-testid="risk.unblock_rate">
            <span className="font-bold">{t('admin.risk.unblock_rate')}</span>{' '}
            <span className="font-mono">{percent(data.unblock_rate)}</span>
            <span className="block text-body-sm text-fg-2">
              {t('admin.risk.unblock_rate_note')}
            </span>
          </p>
          <Section title={t('admin.risk.by_surface')} testId="risk.by_surface">
            {data.by_surface.length === 0 ? (
              <p className="text-body-sm text-fg-2">{t('admin.risk.none')}</p>
            ) : (
              <ul className="text-body-sm">
                {data.by_surface.map((item) => (
                  <li key={item.surface} data-testid="risk.by_surface.item">
                    {surfaceLabel(item.surface)} · <span className="font-mono">{item.count}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      </div>
      <Section title={t('admin.risk.blocked_by_many')} testId="risk.blocked_by_many">
        <p className="mb-2 text-body-sm text-fg-2">{t('admin.risk.blocked_by_many_note')}</p>
        <MemberCounts rows={data.blocked_by_many} testId="risk.blocked_by_many.list" />
      </Section>
    </div>
  );
}
