import {
  Button,
  Dialog,
  EmptyState,
  KeyValueList,
  Notice,
  StatusBadge,
  useToast,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import {
  ErrorSummary,
  LoadFailed,
  Loading,
  ReasonField,
  SentNotices,
  ViewRequest,
  useSent,
} from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { problemMessage, problemOf } from '../lib/problem';
import { adminName, hoursLeft, shortId } from '../lib/rbac';
import {
  failing,
  hasSecret,
  healthText,
  notConnected,
  percentText,
  reasonError,
  requestKind,
  secretText,
  settingLines,
  vendorName,
  vendorWhat,
  type Vendor,
  type VendorKey,
} from '../lib/vendors';
import { isStepUpCancelled } from '../platform/config-queries';
import { PendingBadge, platformCrumbs } from '../platform/flag-ui';
import { useVendorRequests, useVendorRotate, vendorsQuery } from '../platform/ops-queries';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A31 `/platform/vendors` (MOD-02-ADM-02b), board A31h: one card per vendor with its
// health, non-secret settings and secret metadata (never the secret or its name, rule 16,
// GAP-MOD02-27). The one action is asking for a secret rotation (GAP-MOD02-25): a request a second
// admin approves, behind "Confirm it's you"; once approved the secret is marked due and the super
// admins rotate it outside the console. Editing settings waits for a board (GAP-MOD02-82); there
// is no on-demand test (GAP-MOD02-81). Rotating needs 1024 px (Q17).

export const Route = createFileRoute('/platform/vendors')({ component: Vendors });

function Vendors() {
  const wide = useMediaQuery('(min-width: 1024px)');
  const { holds } = useHolds();
  const query = useQuery(vendorsQuery);
  const { sent, add } = useSent();
  const [rotating, setRotating] = useState<VendorKey>();
  const canRotate = wide && holds('config.vendors');

  return (
    <>
      <PageHeader
        title={t('admin.vendors.title')}
        description={t('admin.vendors.description')}
        crumbs={platformCrumbs({ label: t('admin.vendors.title') })}
      />
      <SentNotices sent={sent} />
      {query.isError ? (
        <LoadFailed
          title={t('admin.vendors.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <>
          <FailingNotices rows={query.data} />
          <RequestNotices />
          {query.data.length === 0 ? (
            <EmptyState title={t('admin.vendors.empty')} />
          ) : (
            <ul className="grid gap-4 lg:grid-cols-2" data-testid="vendors.cards">
              {query.data.map((row) => (
                <VendorCard
                  key={row.vendor}
                  row={row}
                  onRotate={canRotate && hasSecret(row) ? () => setRotating(row.vendor) : undefined}
                />
              ))}
            </ul>
          )}
        </>
      )}
      {!wide ? <Notice className="mt-4" title={t('admin.vendors.larger_screen')} /> : null}
      {rotating !== undefined ? (
        <RotateDialog
          vendor={query.data?.find((row) => row.vendor === rotating)}
          onClose={() => setRotating(undefined)}
          onSent={(request) => {
            add([request]);
            setRotating(undefined);
          }}
        />
      ) : null}
    </>
  );
}

/** "<vendor> is failing": one per vendor whose probes fail (GAP-MOD02-76). */
function FailingNotices({ rows }: { rows: readonly Vendor[] }) {
  const bad = failing(rows);
  if (bad.length === 0) return null;
  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="vendors.failing">
      {bad.map((row) => (
        <Notice
          key={row.vendor}
          tone="error"
          title={t('admin.vendors.failing_title', { vendor: vendorName(row.vendor) })}
        >
          {row.health.ok_rate_24h === null
            ? t('admin.vendors.failing_body_no_rate')
            : t('admin.vendors.failing_body', { rate: percentText(row.health.ok_rate_24h) })}
        </Notice>
      ))}
    </div>
  );
}

/** Each vendor request still waiting (the GAP-MOD02-48 rule). */
function RequestNotices() {
  const { requests, onlyMine } = useVendorRequests();
  const { names } = useAdminNames();
  if (requests.length === 0) return null;
  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="vendors.pending">
      {requests.map((request) => (
        <Notice
          key={request.id}
          tone="warning"
          title={t(onlyMine ? 'admin.flags.pending_title_mine' : 'admin.flags.pending_title')}
          action={<ViewRequest id={request.id} />}
        >
          {requestKind(request.action)} ·{' '}
          <span className="font-bold">
            {request.target_id ? vendorName(request.target_id as VendorKey) : ''}
          </span>{' '}
          ·{' '}
          {t('admin.flags.pending_sentence', {
            admin: adminName(request.requested_by, names),
            hours: hoursLeft(request.expires_at),
          })}{' '}
          · <span className="font-mono">{shortId(request.id)}</span>
        </Notice>
      ))}
    </div>
  );
}

const HEALTH_FORM = { ok: 'solid', failing: 'outline', not_monitored: 'dashed' } as const;

function VendorCard({ row, onRotate }: { row: Vendor; onRotate: (() => void) | undefined }) {
  const { pendingFor } = useVendorRequests();
  const name = vendorName(row.vendor);
  const settings = settingLines(row.settings);
  const off = notConnected(row.vendor);
  return (
    <li
      className="flex flex-col gap-3 rounded border border-border p-4"
      aria-label={name}
      data-testid="vendors.card"
    >
      <span className="flex flex-wrap items-start justify-between gap-2">
        <span className="flex flex-col">
          <span className="text-h4 font-bold">{name}</span>
          <span className="text-fg-2">{vendorWhat(row.vendor)}</span>
        </span>
        <span className="flex flex-wrap items-center gap-1">
          <StatusBadge form={off ? 'dashed' : HEALTH_FORM[row.health.status]}>
            {healthText(row)}
          </StatusBadge>
          {pendingFor(row.vendor).length > 0 ? <PendingBadge /> : null}
        </span>
      </span>
      {settings.length > 0 || row.webhook_url !== null ? (
        <KeyValueList
          items={[
            ...settings.map((line) => ({
              id: `setting-${line.key}`,
              label: line.key,
              value: line.value,
              code: true,
            })),
            ...(row.webhook_url === null
              ? []
              : [
                  {
                    id: 'webhook',
                    label: t('admin.vendors.webhook_url'),
                    value: row.webhook_url,
                    code: true,
                  },
                ]),
          ]}
        />
      ) : null}
      <p className="text-body-sm" data-testid="vendors.secret">
        {secretText(row)}
      </p>
      {onRotate ? (
        <span>
          <Button
            variant="secondary"
            size="compact"
            onClick={onRotate}
            aria-label={t('admin.vendors.rotate_label', { vendor: name })}
            data-testid="vendors.rotate"
          >
            {t('admin.vendors.rotate')}
          </Button>
        </span>
      ) : null}
    </li>
  );
}

const REASON_ID = 'vendor-rotate-reason';

/** "Rotate the <vendor> secret?": what approval does (GAP-MOD02-83), the secret now, a reason. */
function RotateDialog({
  vendor,
  onClose,
  onSent,
}: {
  vendor: Vendor | undefined;
  onClose: () => void;
  onSent: (request: { approval_id: string; expires_at: string }) => void;
}) {
  const rotate = useVendorRotate();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { focusInvalid } = useInvalidSubmit();
  if (!vendor) return null;
  const error = reasonError(reason);
  const name = vendorName(vendor.vendor);

  const submit = () => {
    setTried(true);
    if (error) {
      focusInvalid();
      return;
    }
    rotate.mutate(
      { vendor: vendor.vendor, reason: reason.trim() },
      {
        onSuccess: onSent,
        onError: (failure) => {
          if (isStepUpCancelled(failure)) return;
          toast.show({ tone: 'error', message: problemMessage(problemOf(failure)) });
        },
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !rotate.isPending) onClose();
      }}
      title={t('admin.vendors.rotate_title', { vendor: name })}
      closeLabel={t('admin.common.close')}
      data-testid="vendors.dialog"
    >
      <div className="flex flex-col gap-4">
        <p>{t('admin.vendors.rotate_body')}</p>
        <p className="text-body-sm">
          <span className="font-bold">{t('admin.vendors.secret_now')}</span> {secretText(vendor)}
        </p>
        <ErrorSummary
          errors={tried && error ? [{ id: REASON_ID, message: t(error) }] : []}
          focused
        />
        <ReasonField
          id={REASON_ID}
          value={reason}
          onChange={setReason}
          error={tried && error ? t(error) : undefined}
        />
        <p className="text-fg-2">{t('admin.vendors.rotate_approval')}</p>
        <span className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={onClose} data-testid="vendors.cancel">
            {t('admin.common.cancel')}
          </Button>
          <Button onClick={submit} disabled={rotate.isPending} data-testid="vendors.send">
            {t('admin.vendors.send')}
          </Button>
        </span>
      </div>
    </Dialog>
  );
}
