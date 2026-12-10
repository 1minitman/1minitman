import {
  Button,
  CodeBlock,
  JsonDiff,
  KeyValueList,
  Notice,
  StatusBadge,
  type KeyValueItem,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { auditEntryQuery } from '../access/audit-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { actionLabel, approvalChanges, targetLabel } from '../lib/approvals';
import {
  actorText,
  auditTargetLink,
  auditTime,
  chainBadge,
  prettyJson,
  shortHash,
  type AuditDetail,
} from '../lib/audit';
import { t } from '../lib/i18n';
import { diffLabels } from '../lib/labels';
import { problemOf } from '../lib/problem';
import { shortId } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';

// Admin spec A07 `/access/audit/:created_at/:id` (MOD-01-ADM-05a), board A07b. One row, read
// only: every column, what changed, the raw record in a collapsible region, and the hashes with
// the row's place in the latest finished tamper check. Times in the admin's own zone with UTC
// beside them (GAP-MOD01-49).

export const Route = createFileRoute('/access/audit/$createdAt/$id')({
  component: AuditRecordPage,
});

function AuditRecordPage() {
  const { createdAt, id } = Route.useParams();
  const query = useQuery(auditEntryQuery(createdAt, id));
  const crumbs = accessCrumbs({ label: t('admin.audit.title'), to: '/access/audit' });

  if (query.isPending) {
    return (
      <>
        <PageHeader title={t('admin.audit.record_title')} crumbs={crumbs} />
        <Loading />
      </>
    );
  }
  if (query.isError) {
    const status = problemOf(query.error).status;
    return (
      <>
        <PageHeader title={t('admin.audit.record_title')} crumbs={crumbs} />
        {status === 404 || status === 422 ? (
          <Notice tone="info" title={t('admin.audit.not_found')} action={<BackLink />} />
        ) : (
          <LoadFailed
            title={t('admin.audit.load_one_failed')}
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        )}
      </>
    );
  }
  return <AuditRecord entry={query.data} crumbs={crumbs} />;
}

const BackLink = () => (
  <Button asChild variant="ghost" size="compact">
    <Link to="/access/audit" data-testid="audit.back">
      {t('admin.audit.back')}
    </Link>
  </Button>
);

function AuditRecord({
  entry,
  crumbs,
}: {
  entry: AuditDetail;
  crumbs: ReturnType<typeof accessCrumbs>;
}) {
  const title = actionLabel(entry.action);
  const time = auditTime(entry.created_at);
  const chain = chainBadge(entry.chain.status);
  const link = auditTargetLink(entry);
  const target = `${targetLabel(entry.target_type)}${
    entry.target_id ? ` ${shortId(entry.target_id)}` : ''
  }`;
  const copied = t('admin.common.copied');
  const optional = (
    itemId: string,
    label: string,
    value: string | null,
    code = true,
  ): KeyValueItem[] => (value ? [{ id: itemId, label, value, code }] : []);

  const facts: KeyValueItem[] = [
    { id: 'actor', label: t('admin.audit.fact_actor'), value: actorText(entry) },
    { id: 'action', label: t('admin.audit.fact_action'), value: entry.action, code: true },
    {
      id: 'target',
      label: t('admin.audit.fact_target'),
      value: link ? (
        <Link {...link} className="underline" data-testid="audit.target">
          {target}
        </Link>
      ) : (
        target
      ),
    },
    ...optional('target-id', t('admin.audit.fact_target_id'), entry.target_id),
    ...optional('permission', t('admin.audit.fact_permission'), entry.permission_key),
    ...(entry.approval_id
      ? [
          {
            id: 'approval',
            label: t('admin.audit.fact_approval'),
            value: (
              <Link
                to="/access/approvals/$approvalId"
                params={{ approvalId: entry.approval_id }}
                className="font-mono underline"
                data-testid="audit.approval"
              >
                {shortId(entry.approval_id)}
              </Link>
            ),
          },
        ]
      : []),
    ...optional('session', t('admin.audit.fact_session'), entry.session_id),
    ...optional('ip', t('admin.audit.fact_ip'), entry.ip),
    ...optional('agent', t('admin.audit.fact_user_agent'), entry.user_agent, false),
    ...(entry.request_id
      ? [
          {
            id: 'request',
            label: t('admin.audit.fact_request'),
            value: entry.request_id,
            code: true,
            copy: { value: entry.request_id, label: t('admin.audit.copy_request_id') },
          },
        ]
      : []),
    { id: 'id', label: t('admin.audit.fact_id'), value: entry.id, code: true },
  ];

  const hashes: KeyValueItem[] = [
    ...(entry.chain_seq
      ? [{ id: 'seq', label: t('admin.audit.fact_chain_seq'), value: entry.chain_seq, code: true }]
      : []),
    ...(entry.row_hash
      ? [
          {
            id: 'row-hash',
            label: t('admin.audit.fact_row_hash'),
            value: <span title={entry.row_hash}>{shortHash(entry.row_hash)}</span>,
            code: true,
            copy: { value: entry.row_hash, label: t('admin.audit.copy_row_hash') },
          },
        ]
      : []),
    ...(entry.prev_hash
      ? [
          {
            id: 'prev-hash',
            label: t('admin.audit.fact_prev_hash'),
            value: <span title={entry.prev_hash}>{shortHash(entry.prev_hash)}</span>,
            code: true,
            copy: { value: entry.prev_hash, label: t('admin.audit.copy_prev_hash') },
          },
        ]
      : []),
  ];

  const chainHelp =
    entry.chain.status === 'verified'
      ? t('admin.audit.chain_help_verified', {
          time: entry.chain.checked_at ? auditTime(entry.chain.checked_at).local : '',
        })
      : entry.chain.status === 'broken'
        ? t('admin.audit.chain_help_broken')
        : t('admin.audit.chain_help_unchecked');

  return (
    <>
      <PageHeader
        title={title}
        description={t('admin.audit.record_description', {
          time: time.local,
          utc: time.utc,
        })}
        crumbs={[...crumbs, { label: title }]}
        actions={<StatusBadge form="dashed">{t('admin.audit.read_only')}</StatusBadge>}
      />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-6">
          {entry.reason ? (
            <section aria-labelledby="audit-reason">
              <h2 id="audit-reason" className="mb-2 text-heading-sm font-bold">
                {t('admin.audit.reason')}
              </h2>
              <p className="whitespace-pre-wrap" data-testid="audit.reason">
                {entry.reason}
              </p>
            </section>
          ) : null}
          <section aria-labelledby="audit-changes" className="overflow-x-auto">
            <h2 id="audit-changes" className="mb-2 text-heading-sm font-bold">
              {t('admin.audit.changes_title')}
            </h2>
            <JsonDiff
              rows={approvalChanges({ before: entry.before, after: entry.after ?? {} })}
              caption={t('admin.audit.changes_caption')}
              labels={diffLabels()}
            />
          </section>
          <section aria-labelledby="audit-raw">
            <details data-testid="audit.raw">
              <summary className="cursor-pointer">
                <h2 id="audit-raw" className="inline text-heading-sm font-bold">
                  {t('admin.audit.raw_title')}
                </h2>
              </summary>
              <CodeBlock
                className="mt-2"
                code={prettyJson({ before: entry.before, after: entry.after })}
                label={t('admin.audit.raw_title')}
                copyLabel={t('admin.audit.copy_raw')}
                copiedLabel={copied}
              />
            </details>
          </section>
        </div>
        <div className="flex min-w-0 flex-col gap-6">
          <section aria-labelledby="audit-chain" data-testid="audit.chain">
            <h2 id="audit-chain" className="mb-2 text-heading-sm font-bold">
              {t('admin.audit.tamper_title')}
            </h2>
            <p className="mb-2" data-testid="audit.chain-status">
              <StatusBadge
                {...(chain.tone ? { tone: chain.tone } : {})}
                {...(chain.form ? { form: chain.form } : {})}
              >
                {chain.label}
              </StatusBadge>
            </p>
            <p className="mb-3 text-body-sm text-fg-2">{chainHelp}</p>
            {hashes.length > 0 ? <KeyValueList items={hashes} copiedLabel={copied} /> : null}
          </section>
          <section aria-labelledby="audit-facts" data-testid="audit.facts">
            <h2 id="audit-facts" className="mb-2 text-heading-sm font-bold">
              {t('admin.audit.facts_title')}
            </h2>
            <KeyValueList items={facts} copiedLabel={copied} />
            <div className="mt-4">
              <BackLink />
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
