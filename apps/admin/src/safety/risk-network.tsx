import {
  Button,
  CopyButton,
  DataTable,
  EmptyState,
  Field,
  Notice,
  Select,
  StatusBadge,
  TextArea,
  useToast,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { LoadFailed, Loading, ReasonField, ViewRequest, type SentRequest } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { useCursorStack } from '../lib/cursor-stack';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { problemMessage, problemOf } from '../lib/problem';
import {
  BAN_REASON_MAX,
  DEVICE_FILTERS,
  IP_FILTERS,
  PAGE_SIZE,
  banReasonOk,
  deviceAction,
  percent,
  reasonOk,
  shortHash,
  type DeviceFilters,
  type IpFilters,
  type RiskDevice,
  type RiskIp,
  type TriFilter,
} from '../lib/risk';
import { useRiskActions } from './risk-actions';
import { flagText, triFilterLabel } from './risk-labels';
import { devicesQuery, ipsQuery } from './risk-queries';

// A17's device and IP reputation (MOD-09-ADM-03 part c, P-0795): platform-wide, so they need
// `network.read` held globally; a grant for some countries is refused (403 `permission`,
// GAP-MOD09-71) and said as such. Their filters stay in the page, never in the URL, and an IP
// address is never put in one (coordinator Q5). A device ban or its lifting needs `users.ban`
// (global) and is an approval request; a device whose request waits shows it, with no action.
// Risk reasons are shown as their codes: they have no catalogue yet (GAP-MOD09-96). A ban is
// enforced: the device cannot sign in, sign up or keep a session (P-0864, GAP-MOD09-68).

const TRI: readonly TriFilter[] = ['', 'true', 'false'];

/** The view's refusal: a grant that is not global gets its own words, anything else the usual. */
function NetworkFailed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (problemOf(error).reason === 'permission') {
    return (
      <div data-testid="risk.needs_global">
        <EmptyState title={t('admin.risk.needs_global')} body={t('admin.risk.needs_global_body')} />
      </div>
    );
  }
  return <LoadFailed title={t('admin.risk.load_failed')} error={error} onRetry={onRetry} />;
}

function FilterSelect<V extends string>({
  label,
  value,
  testId,
  options,
  onChange,
}: {
  label: string;
  value: V;
  testId: string;
  options: readonly { value: V; label: string }[];
  onChange: (value: V) => void;
}) {
  return (
    <label className="inline-flex items-center gap-2 text-body-sm font-bold">
      {label}
      <Select
        value={value}
        frameClassName="w-44"
        data-testid={testId}
        onChange={(event) => onChange(event.target.value as V)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
    </label>
  );
}

const triOptions = TRI.map((value) => ({ value, label: triFilterLabel(value) }));

function pagerProps({
  nextCursor,
  cursors,
  setCursors,
}: {
  nextCursor: string | null;
  cursors: string[];
  setCursors: (update: (list: string[]) => string[]) => void;
}) {
  return nextCursor || cursors.length > 0
    ? {
        pager: {
          summary: '',
          hasPrevious: cursors.length > 0,
          hasNext: nextCursor !== null,
          onPrevious: () => setCursors((list) => list.slice(0, -1)),
          onNext: () => nextCursor && setCursors((list) => [...list, nextCursor]),
        },
      }
    : {};
}

export function DevicesTab({
  canBan,
  onSent,
}: {
  canBan: boolean;
  onSent: (request: SentRequest) => void;
}) {
  const [filters, setFilters] = useState<DeviceFilters>(DEVICE_FILTERS);
  const [cursors, setCursors] = useCursorStack(filters);
  const [acting, setActing] = useState<RiskDevice | null>(null);
  const query = useQuery({
    ...devicesQuery(filters, cursors.at(-1)),
    placeholderData: keepPreviousData,
  });
  const change = (next: DeviceFilters) => {
    setCursors([]);
    setActing(null);
    setFilters(next);
  };

  const columns: DataTableColumn<RiskDevice>[] = [
    {
      id: 'device',
      header: t('admin.risk.column_device'),
      priority: true,
      cell: (device) => (
        <span className="inline-flex items-center gap-1">
          <span className="font-mono" title={device.fingerprint_hash} data-testid="devices.hash">
            {shortHash(device.fingerprint_hash)}
          </span>
          <CopyButton
            value={device.fingerprint_hash}
            label={t('admin.risk.copy_hash')}
            copiedLabel={t('admin.common.copied')}
          />
        </span>
      ),
    },
    {
      id: 'score',
      header: t('admin.risk.column_score'),
      cell: (device) => (
        <span className="font-mono" data-testid="devices.score">
          {percent(device.risk_score)}
        </span>
      ),
    },
    {
      id: 'reasons',
      header: t('admin.risk.column_reasons'),
      cell: (device) =>
        device.risk_reasons.length === 0 ? (
          '—'
        ) : (
          <span className="font-mono text-body-sm" data-testid="devices.reasons">
            {device.risk_reasons.join(', ')}
          </span>
        ),
    },
    {
      id: 'linked',
      header: t('admin.risk.column_linked_users'),
      cell: (device) => <span className="font-mono">{device.linked_users}</span>,
    },
    {
      id: 'ban',
      header: t('admin.risk.column_ban'),
      cell: (device) => (
        <span data-testid="devices.ban">
          {device.pending_approval_id ? (
            <StatusBadge tone="warning">{t('admin.risk.waiting')}</StatusBadge>
          ) : device.banned_at ? (
            <>
              <StatusBadge tone="error">{t('admin.risk.banned')}</StatusBadge>
              <span className="block text-caption text-fg-2">
                {t('admin.risk.banned_detail', {
                  at: formatDayTime(device.banned_at),
                  name: device.banned_by?.display_name ?? t('admin.risk.unknown'),
                })}
              </span>
              {device.ban_reason ? (
                <span className="block max-w-xs truncate text-caption text-fg-2">
                  {device.ban_reason}
                </span>
              ) : null}
            </>
          ) : (
            t('admin.risk.not_banned')
          )}
        </span>
      ),
    },
    {
      id: 'seen',
      header: t('admin.risk.column_seen'),
      cell: (device) => (
        <span className="text-body-sm">
          {formatDayTime(device.last_seen_at)}
          <span className="block text-caption text-fg-2">
            {t('admin.risk.first_seen', { at: formatDayTime(device.first_seen_at) })}
          </span>
        </span>
      ),
    },
  ];

  const rowActions = (device: RiskDevice): ReactNode => {
    const action = deviceAction(device);
    if (action === 'waiting') return <ViewRequest id={device.pending_approval_id!} />;
    if (!canBan) return null;
    return (
      <Button
        variant="ghost"
        size="compact"
        data-testid={`devices.do_${action}`}
        onClick={() => setActing(device)}
      >
        {t(action === 'ban' ? 'admin.risk.ban' : 'admin.risk.unban')}
      </Button>
    );
  };

  return (
    <div data-testid="risk.devices">
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <FilterSelect
          label={t('admin.risk.sort')}
          value={filters.sort}
          testId="devices.sort"
          options={[
            { value: 'risk_score:desc', label: t('admin.risk.sort_risk') },
            { value: 'last_seen_at:desc', label: t('admin.risk.sort_last_seen') },
          ]}
          onChange={(sort) => change({ ...filters, sort })}
        />
        <FilterSelect
          label={t('admin.risk.banned_filter')}
          value={filters.banned}
          testId="devices.banned_filter"
          options={triOptions}
          onChange={(banned) => change({ ...filters, banned })}
        />
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <NetworkFailed error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data.items.length === 0 ? (
        <div data-testid="devices.none">
          <EmptyState title={t('admin.risk.devices_none')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.risk.devices_caption')}
          columns={columns}
          rows={query.data.items}
          getRowId={(device) => device.fingerprint_hash}
          getRowLabel={(device) => shortHash(device.fingerprint_hash)}
          rowActions={rowActions}
          labels={dataTableLabels<RiskDevice>(PAGE_SIZE)}
          data-testid="devices.table"
          {...pagerProps({ nextCursor: query.data.next_cursor, cursors, setCursors })}
        />
      )}
      {acting ? (
        <BanPanel
          key={acting.fingerprint_hash}
          device={acting}
          onSent={(request) => {
            setActing(null);
            onSent(request);
          }}
          onCancel={() => setActing(null)}
        />
      ) : null}
    </div>
  );
}

function BanPanel({
  device,
  onSent,
  onCancel,
}: {
  device: RiskDevice;
  onSent: (request: SentRequest) => void;
  onCancel: () => void;
}) {
  const actions = useRiskActions();
  const toast = useToast();
  const banning = deviceAction(device) === 'ban';
  const [banReason, setBanReason] = useState('');
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // P-1079 (TRX-855): a refused send moves focus to the first field to fix.
  const { scopeRef, focusInvalid } = useInvalidSubmit();
  const send = async () => {
    setTried(true);
    if ((banning && !banReasonOk(banReason)) || !reasonOk(reason)) {
      focusInvalid();
      return;
    }
    const outcome = banning
      ? await actions.banDevice(device.fingerprint_hash, banReason, reason.trim())
      : await actions.unbanDevice(device.fingerprint_hash, reason.trim());
    if (outcome.kind === 'done') onSent(outcome.value);
    else if (outcome.kind === 'refused') {
      // P-1016 (A4): the device changed meanwhile (already banned, or no longer). The list is
      // read again (risk-actions); the panel, made from the old row, closes rather than offer
      // the same refused action, and says why.
      toast.show({ tone: 'error', message: problemMessage(outcome.problem) });
      onCancel();
    } else if (outcome.kind === 'invalid') {
      setProblem(problemMessage(outcome.problem));
    }
  };

  return (
    <section
      ref={scopeRef}
      className="mt-6 max-w-2xl rounded border border-border p-4"
      aria-labelledby="devices-ban-title"
      data-testid="devices.panel"
    >
      {/* P-1080 (TRX-856): an h2, the first level under the page's h1. */}
      <h2 id="devices-ban-title" className="mb-1 text-heading-sm font-bold">
        {t(banning ? 'admin.risk.ban_title' : 'admin.risk.unban_title', {
          device: shortHash(device.fingerprint_hash),
        })}
      </h2>
      <p className="mb-4 text-body-sm text-fg-2">
        {t(banning ? 'admin.risk.ban_body' : 'admin.risk.unban_body', {
          count: device.linked_users,
        })}
      </p>
      {problem ? (
        <div className="mb-4" data-testid="devices.problem">
          <Notice tone="error" title={problem} />
        </div>
      ) : null}
      {banning ? (
        <div className="mb-4">
          <Field
            id="devices-ban-reason"
            label={t('admin.risk.ban_reason')}
            requirement={t('admin.risk.ban_reason_requirement')}
            required
            error={tried && !banReasonOk(banReason) ? t('admin.risk.ban_reason_needed') : undefined}
            counter={{ value: banReason, max: BAN_REASON_MAX }}
          >
            {(control) => (
              <TextArea
                {...control}
                rows={2}
                value={banReason}
                onChange={(event) => setBanReason(event.target.value)}
                data-testid="devices.ban_reason"
              />
            )}
          </Field>
        </div>
      ) : null}
      <ReasonField
        id="devices-reason"
        value={reason}
        onChange={setReason}
        {...(tried && !reasonOk(reason) ? { error: t('admin.risk.reason_needed') } : {})}
      />
      <div className="mt-4 flex gap-3">
        <Button disabled={actions.busy} onClick={() => void send()} data-testid="devices.send">
          {t(banning ? 'admin.risk.ban_send' : 'admin.risk.unban_send')}
        </Button>
        <Button variant="ghost" onClick={onCancel} data-testid="devices.cancel">
          {t('admin.risk.cancel')}
        </Button>
      </div>
    </section>
  );
}

export function IpsTab() {
  const [filters, setFilters] = useState<IpFilters>(IP_FILTERS);
  const [cursors, setCursors] = useCursorStack(filters);
  const query = useQuery({
    ...ipsQuery(filters, cursors.at(-1)),
    placeholderData: keepPreviousData,
  });
  const change = (next: IpFilters) => {
    setCursors([]);
    setFilters(next);
  };

  const columns: DataTableColumn<RiskIp>[] = [
    {
      id: 'ip',
      header: t('admin.risk.column_ip'),
      priority: true,
      cell: (ip) => (
        <span className="font-mono" data-testid="ips.ip">
          {ip.ip}
        </span>
      ),
    },
    {
      id: 'network',
      header: t('admin.risk.column_network'),
      cell: (ip) =>
        ip.asn === null && ip.as_org === null ? (
          t('admin.risk.unknown')
        ) : (
          <span>
            {ip.as_org ?? t('admin.risk.unknown')}
            {ip.asn !== null ? (
              <span className="block font-mono text-caption text-fg-2">AS{ip.asn}</span>
            ) : null}
          </span>
        ),
    },
    {
      id: 'country',
      header: t('admin.risk.column_country'),
      cell: (ip) => <span className="font-mono">{ip.country ?? t('admin.risk.unknown')}</span>,
    },
    {
      id: 'vpn',
      header: t('admin.risk.column_vpn'),
      cell: (ip) => <span data-testid="ips.vpn">{flagText(ip.is_vpn)}</span>,
    },
    {
      id: 'hosting',
      header: t('admin.risk.column_hosting'),
      cell: (ip) => <span data-testid="ips.hosting">{flagText(ip.is_hosting)}</span>,
    },
    {
      id: 'score',
      header: t('admin.risk.column_score'),
      cell: (ip) => (
        <span className="font-mono" data-testid="ips.score">
          {percent(ip.risk_score)}
        </span>
      ),
    },
    {
      id: 'updated',
      header: t('admin.risk.column_updated'),
      cell: (ip) => formatDayTime(ip.updated_at),
    },
  ];

  return (
    <div data-testid="risk.ips">
      <p className="mb-4 text-body-sm text-fg-2">{t('admin.risk.ips_note')}</p>
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <FilterSelect
          label={t('admin.risk.sort')}
          value={filters.sort}
          testId="ips.sort"
          options={[
            { value: 'risk_score:desc', label: t('admin.risk.sort_risk') },
            { value: 'updated_at:desc', label: t('admin.risk.sort_updated') },
          ]}
          onChange={(sort) => change({ ...filters, sort })}
        />
        <FilterSelect
          label={t('admin.risk.column_vpn')}
          value={filters.is_vpn}
          testId="ips.vpn_filter"
          options={triOptions}
          onChange={(is_vpn) => change({ ...filters, is_vpn })}
        />
        <FilterSelect
          label={t('admin.risk.column_hosting')}
          value={filters.is_hosting}
          testId="ips.hosting_filter"
          options={triOptions}
          onChange={(is_hosting) => change({ ...filters, is_hosting })}
        />
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <NetworkFailed error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data.items.length === 0 ? (
        <div data-testid="ips.none">
          <EmptyState title={t('admin.risk.ips_none')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.risk.ips_caption')}
          columns={columns}
          rows={query.data.items}
          getRowId={(ip) => ip.ip}
          getRowLabel={(ip) => ip.ip}
          labels={dataTableLabels<RiskIp>(PAGE_SIZE)}
          data-testid="ips.table"
          {...pagerProps({ nextCursor: query.data.next_cursor, cursors, setCursors })}
        />
      )}
    </div>
  );
}
