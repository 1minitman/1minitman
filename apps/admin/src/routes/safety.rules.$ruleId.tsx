import {
  Button,
  DataTable,
  Notice,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, SentNotices, type SentRequest } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  draftFromRule,
  hasPattern,
  isPatternPath,
  isPending,
  type AbuseRule,
  type AbuseRuleHits,
  type RuleDraft,
} from '../lib/abuse-rules';
import { useCursorStack } from '../lib/cursor-stack';
import { t } from '../lib/i18n';
import type { ApiProblem } from '../lib/problem';
import { dataTableLabels } from '../lib/labels';
import { RuleDryRun, RuleForm, RulePending } from '../safety/rule-editor';
import { ruleActionLabel, ruleKindLabel } from '../safety/rule-labels';
import { ruleHitsQuery, ruleQuery1 } from '../safety/rule-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A17 `/safety/rules/:id` (MOD-09-ADM-04, P-0792; rules 28–31; coordinator, 22 Dec
// 2026): one abuse rule, its hits (totals by day, surface and action, the members it hit most, the
// recent hits: never the matched text, rule 31), its dry run (cases.read; the unsaved form as the
// draft) and, with abuse_rules.manage, its change form, sent for approval. While a change waits
// for a second admin, the form is replaced by a link to it (Q2).

export const Route = createFileRoute('/safety/rules/$ruleId')({ component: RulePage });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function RulePage() {
  const { ruleId } = Route.useParams();
  const valid = UUID.test(ruleId);
  const query = useQuery({ ...ruleQuery1(ruleId), enabled: valid });
  // Kept here, not in the body: a sent change reloads the rule, which remounts the body.
  const [sent, setSent] = useState<SentRequest[]>([]);
  const crumbs = (label: string) => [
    ...breadcrumbsFor('/safety/rules').map((crumb) =>
      crumb.to ? crumb : { ...crumb, to: '/safety/rules' },
    ),
    { label },
  ];
  const title = t('admin.rules.rule');
  if (!valid || (query.isSuccess && query.data === null)) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs(title)} />
        <div data-testid="rule.not_found">
          <Notice tone="error" title={t('admin.rules.not_found')} />
        </div>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs(title)} />
        <LoadFailed
          title={t('admin.rules.rule_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending || !query.data) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs(title)} />
        <Loading />
      </>
    );
  }
  const rule = query.data;
  return (
    <>
      <PageHeader title={rule.key} description={rule.name} crumbs={crumbs(rule.key)} />
      <SentNotices sent={sent} />
      <RuleBody
        key={`${rule.id}:${rule.version}:${rule.pending_approval_id ?? ''}`}
        rule={rule}
        onReload={() => void query.refetch()}
        onSent={(request) => {
          setSent((list) => [request, ...list]);
          void query.refetch();
        }}
      />
    </>
  );
}

function RuleBody({
  rule,
  onReload,
  onSent,
}: {
  rule: AbuseRule;
  onReload: () => void;
  onSent: (request: SentRequest) => void;
}) {
  const { holds } = useHolds();
  const [draft, setDraftState] = useState<RuleDraft>(() => draftFromRule(rule));
  // P-1021 (X8 (k)): the dry run's refusal of the pattern, under the pattern until the draft changes.
  const [tried, setTried] = useState<ApiProblem>();
  const setDraft = (next: RuleDraft) => {
    setTried(undefined);
    setDraftState(next);
  };
  const canManage = holds('abuse_rules.manage');
  const showsPattern = !isPending(rule) && canManage && hasPattern(draft.kind);
  return (
    <>
      <RuleDetails rule={rule} />
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        {isPending(rule) ? (
          <RulePending approvalId={rule.pending_approval_id!} />
        ) : canManage ? (
          <Panel title={t('admin.rules.change')} testId="rule.change">
            <RuleForm
              rule={rule}
              draft={draft}
              onDraft={setDraft}
              onReload={onReload}
              onSent={onSent}
              tried={tried}
            />
          </Panel>
        ) : (
          <p className="text-body-sm text-fg-2" data-testid="rule.read_only">
            {t('admin.rules.read_only')}
          </p>
        )}
        <RuleDryRun
          rule={rule}
          draft={draft}
          onRefused={(problem) => {
            if (!showsPattern || !problem.errors.some((error) => isPatternPath(error.path))) {
              return false;
            }
            setTried(problem);
            return true;
          }}
        />
      </div>
      <RuleHits rule={rule} canOpenMembers={holds('users.read')} />
    </>
  );
}

function RuleDetails({ rule }: { rule: AbuseRule }) {
  const row = (label: string, value: ReactNode, testId: string) => (
    <>
      <dt className="font-bold">{label}</dt>
      <dd data-testid={testId}>{value}</dd>
    </>
  );
  const threshold =
    rule.kind === 'velocity'
      ? t('admin.rules.threshold_velocity', {
          count: String(rule.threshold.count ?? ''),
          seconds: String(rule.threshold.window_seconds ?? ''),
        })
      : rule.kind === 'classifier'
        ? t('admin.rules.threshold_classifier', { score: String(rule.threshold.min_score ?? '') })
        : null;
  return (
    <dl
      className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body-sm"
      data-testid="rule.details"
    >
      {row(t('admin.rules.column_kind'), ruleKindLabel(rule.kind), 'rule.details_kind')}
      {rule.pattern !== null
        ? row(
            t('admin.rules.pattern'),
            <code className="font-mono break-all">{rule.pattern}</code>,
            'rule.details_pattern',
          )
        : null}
      {threshold ? row(t('admin.rules.threshold'), threshold, 'rule.details_threshold') : null}
      {row(t('admin.rules.column_action'), ruleActionLabel(rule.action), 'rule.details_action')}
      {row(
        t('admin.rules.surfaces'),
        <span className="font-mono">{rule.applies_to.join(', ')}</span>,
        'rule.details_surfaces',
      )}
      {row(
        t('admin.rules.locales'),
        rule.locales.length > 0 ? (
          <span className="font-mono">{rule.locales.join(', ')}</span>
        ) : (
          t('admin.rules.all_locales')
        ),
        'rule.details_locales',
      )}
      {row(
        t('admin.rules.column_state'),
        <StatusBadge tone={rule.is_active ? 'success' : 'neutral'}>
          {t(rule.is_active ? 'admin.rules.active' : 'admin.rules.inactive')}
        </StatusBadge>,
        'rule.details_active',
      )}
      {row(t('admin.rules.column_version'), rule.version, 'rule.details_version')}
      {row(
        t('admin.rules.updated'),
        rule.updated_by
          ? t('admin.rules.updated_by', {
              when: formatDayTime(rule.updated_at),
              admin: rule.updated_by.display_name,
            })
          : formatDayTime(rule.updated_at),
        'rule.details_updated',
      )}
    </dl>
  );
}

const HIT_DAYS = [7, 30, 90] as const;
type Hit = AbuseRuleHits['items'][number];

function RuleHits({ rule, canOpenMembers }: { rule: AbuseRule; canOpenMembers: boolean }) {
  const [days, setDays] = useState<number>(30);
  const [cursors, setCursors] = useCursorStack({ rule: rule.id, days });
  const query = useQuery({
    ...ruleHitsQuery(rule.id, days, cursors.at(-1)),
    placeholderData: keepPreviousData,
  });
  // An erased member, or one without an account any more, is never a link.
  const member = (ref: Hit['member']) =>
    !ref ? (
      t('admin.rules.no_member')
    ) : ref.erased ? (
      <span data-testid="rule.hit_member">{t('admin.cases.erased')}</span>
    ) : canOpenMembers && ref.user_id ? (
      <Link
        to="/members/$memberId"
        params={{ memberId: ref.user_id }}
        className="underline"
        data-testid="rule.hit_member_link"
      >
        {ref.nickname ?? t('admin.rules.no_member')}
      </Link>
    ) : (
      <span data-testid="rule.hit_member">{ref.nickname ?? t('admin.rules.no_member')}</span>
    );
  const columns: DataTableColumn<Hit>[] = [
    {
      id: 'when',
      header: t('admin.rules.hit_when'),
      priority: true,
      cell: (hit) => formatDayTime(hit.created_at),
    },
    { id: 'member', header: t('admin.rules.hit_member'), cell: (hit) => member(hit.member) },
    {
      id: 'surface',
      header: t('admin.rules.surface'),
      cell: (hit) => <span className="font-mono">{hit.surface}</span>,
    },
    {
      id: 'action',
      header: t('admin.rules.hit_action'),
      cell: (hit) => ruleActionLabel(hit.action_taken),
    },
  ];
  const data = query.data;
  return (
    <section className="mt-6 flex flex-col gap-3" data-testid="rule.hits">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h2 className="text-heading-sm font-bold">{t('admin.rules.hits_title')}</h2>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.rules.hits_days')}
          <Select
            value={String(days)}
            frameClassName="w-28"
            data-testid="rule.hits_days"
            onChange={(event) => {
              setCursors([]);
              setDays(Number(event.target.value));
            }}
          >
            {HIT_DAYS.map((value) => (
              <option key={value} value={value}>
                {t('admin.rules.days', { days: value })}
              </option>
            ))}
          </Select>
        </label>
      </div>
      <p className="text-body-sm text-fg-2">{t('admin.rules.hits_no_text')}</p>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.rules.hits_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : data ? (
        <>
          <div className="grid gap-4 md:grid-cols-3">
            <Totals
              title={t('admin.rules.by_surface')}
              rows={data.summary.by_surface.map((item) => [item.surface, item.count])}
              testId="rule.by_surface"
            />
            <Totals
              title={t('admin.rules.by_action')}
              rows={data.summary.by_action.map((item) => [
                ruleActionLabel(item.action),
                item.count,
              ])}
              testId="rule.by_action"
            />
            <Totals
              title={t('admin.rules.by_day')}
              rows={data.summary.by_day
                .filter((item) => item.count > 0)
                .map((item) => [item.day, item.count])}
              testId="rule.by_day"
            />
          </div>
          <section data-testid="rule.top_members">
            <h3 className="mb-1 font-bold">{t('admin.rules.top_members')}</h3>
            {data.summary.top_members.length === 0 ? (
              <p className="text-body-sm text-fg-2">{t('admin.rules.none')}</p>
            ) : (
              <ol className="list-decimal pl-5 text-body-sm">
                {data.summary.top_members.map((item) => (
                  <li key={item.member.user_id ?? item.member.nickname ?? ''}>
                    {member(item.member)} · <span className="font-mono">{item.count}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>
          {data.items.length === 0 ? (
            <p className="text-body-sm text-fg-2" data-testid="rule.hits_empty">
              {t('admin.rules.hits_empty')}
            </p>
          ) : (
            <DataTable
              caption={t('admin.rules.hits_caption')}
              columns={columns}
              rows={data.items}
              getRowId={(hit) => hit.id}
              getRowLabel={(hit) => formatDayTime(hit.created_at)}
              labels={dataTableLabels<Hit>(50)}
              data-testid="rule.hits_table"
              {...(data.next_cursor || cursors.length > 0
                ? {
                    pager: {
                      summary: '',
                      hasPrevious: cursors.length > 0,
                      hasNext: data.next_cursor !== null,
                      onPrevious: () => setCursors((list) => list.slice(0, -1)),
                      onNext: () =>
                        data.next_cursor && setCursors((list) => [...list, data.next_cursor!]),
                    },
                  }
                : {})}
            />
          )}
        </>
      ) : null}
      <p>
        <Button asChild variant="ghost" size="compact">
          <Link to="/safety/rules">{t('admin.rules.back')}</Link>
        </Button>
      </p>
    </section>
  );
}

function Totals({
  title,
  rows,
  testId,
}: {
  title: string;
  rows: (readonly [string, number])[];
  testId: string;
}) {
  return (
    <section data-testid={testId}>
      <h3 className="mb-1 font-bold">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-body-sm text-fg-2">{t('admin.rules.none')}</p>
      ) : (
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 text-body-sm">
          {rows.map(([label, count]) => (
            <div key={label} className="contents">
              <dt className="font-mono">{label}</dt>
              <dd className="text-right font-mono">{count}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function Panel({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border p-4"
      data-testid={testId}
    >
      <h2 className="text-heading-sm font-bold">{title}</h2>
      {children}
    </section>
  );
}
