import { Button, ConfirmDialog, Notice } from '@1minitman/ui-web';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { formatDayTime } from '../auth/format';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import type { AppealDetail, AppealEvidence } from '../lib/appeals';
import { callSummary, mediaExpired, type AdminReport, type ReportEvidence } from '../lib/reports';

// A14's evidence viewer (MOD-09-ADM-02, P-0791; rules 16–17; admin spec A14; coordinator,
// 21 Dec 2026). The report's frozen `report_evidence` only, never live messages. Opening asks for
// a reason and a step-up within 5 minutes (the API's 403 `reauth_required` runs step-up and
// retries); each open is one audited read (`report.evidence.view`), and a 503 shows nothing.
// The evidence lives in this component's state only: never in the query cache, never read again
// on its own; closing, leaving the page or idling `idle_close_minutes` drops it, so seeing it
// again is a new audited open. The viewer's watermark (the admin's name and the open time, as the
// API gives them) is tiled over every pane; there is no download (no links to the media, no drag,
// no context menu). Hidden or unfocused, it blurs, and only a click shows it again, so a window
// focused by a screenshot tool reveals nothing.
//
// P-0793 (coordinator, 22 Dec 2026): the same viewer opens an appeal's screenshots
// (`POST /appeals/{id}/evidence`, audited `appeal.evidence.view`), with the same guarantees.

/** Whose frozen evidence the launcher opens. */
export type EvidenceSource =
  { kind: 'report'; report: AdminReport } | { kind: 'appeal'; appeal: AppealDetail };

/** An appeal's screenshot, as the viewer shows it beside a report's items. */
type AppealItem = AppealEvidence['items'][number] & { kind: 'appeal_screenshot' };
type ViewerItem = ReportEvidence['items'][number] | AppealItem;

/** What the viewer shows, from either source. */
export interface ViewerEvidence {
  ref: string;
  watermark: { display_name: string; opened_at: string };
  idle_close_minutes: number;
  items: ViewerItem[];
}

const fromReport = (evidence: ReportEvidence): ViewerEvidence => ({
  ref: evidence.public_ref,
  watermark: evidence.watermark,
  idle_close_minutes: evidence.idle_close_minutes,
  items: evidence.items,
});

const fromAppeal = (evidence: AppealEvidence, ref: string): ViewerEvidence => ({
  ref,
  watermark: evidence.watermark,
  idle_close_minutes: evidence.idle_close_minutes,
  items: evidence.items.map((item) => ({ ...item, kind: 'appeal_screenshot' as const })),
});

const sourceOf = (source: EvidenceSource) =>
  source.kind === 'report'
    ? { id: source.report.id, ref: source.report.public_ref, count: source.report.evidence_count }
    : { id: source.appeal.id, ref: source.appeal.public_ref, count: source.appeal.evidence_count };

const ACTIVITY = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

export function EvidenceLauncher({ source }: { source: EvidenceSource }) {
  const { id, ref, count } = sourceOf(source);
  const stepUp = useStepUp();
  const [asking, setAsking] = useState(false);
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [evidence, setEvidence] = useState<ViewerEvidence | undefined>();

  const open = async (reason: string) => {
    setBusy(true);
    setError(undefined);
    try {
      const answer = await stepUp.run(
        () =>
          source.kind === 'report'
            ? call(
                api.POST('/admin/v1/reports/{id}/evidence', {
                  params: { path: { id } },
                  body: { reason },
                } as never),
              ).then((body) => fromReport(body as ReportEvidence))
            : call(
                api.POST('/admin/v1/appeals/{id}/evidence', {
                  params: { path: { id } },
                  body: { reason },
                } as never),
              ).then((body) => fromAppeal(body as AppealEvidence, ref)),
        t('admin.evidence.open'),
      );
      setAsking(false);
      setEvidence(answer);
    } catch (failure) {
      if (isStepUpCancelled(failure)) return;
      const problem = problemOf(failure);
      setAsking(false);
      setError(
        problem.reason === 'dependency_unavailable'
          ? t('admin.evidence.unavailable')
          : problemMessage(problem),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby="evidence-heading"
      className="mt-4 rounded-md border border-border p-4"
      data-testid="evidence.section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="evidence-heading" className="text-heading-sm font-bold">
          {t('admin.evidence.heading')}
        </h2>
        {evidence ? null : (
          <Button
            variant="secondary"
            onClick={() => {
              setRound((n) => n + 1);
              setAsking(true);
            }}
            data-testid="evidence.open"
          >
            {t('admin.evidence.open')}
          </Button>
        )}
      </div>
      <p className="mt-1 text-body-sm text-fg-2">{t('admin.evidence.count', { count })}</p>
      {error ? (
        <div className="mt-2" data-testid="evidence.error">
          <Notice tone="error" title={error} />
        </div>
      ) : null}
      {evidence ? (
        <EvidenceViewer evidence={evidence} onClose={() => setEvidence(undefined)} />
      ) : null}
      <ConfirmDialog
        key={round}
        open={asking}
        onOpenChange={(next) => {
          if (!next && !busy) setAsking(false);
        }}
        title={t('admin.evidence.open')}
        description={t('admin.evidence.open_body', { ref })}
        reason={{
          label: t('admin.evidence.reason'),
          requirement: t('admin.evidence.reason_requirement'),
          minLength: LIMITS.reason.min,
          maxLength: LIMITS.reason.max,
          tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
          tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
        }}
        labels={{ confirm: t('admin.evidence.open'), cancel: t('admin.common.cancel') }}
        busy={busy}
        onConfirm={(reason) => void open(reason)}
      />
    </section>
  );
}

export function EvidenceViewer({
  evidence,
  onClose,
}: {
  evidence: ViewerEvidence;
  onClose: () => void;
}) {
  const [blurred, setBlurred] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The last activity; set when the viewer opens (in the effect, not during render).
  const last = useRef(0);
  const idleMs = evidence.idle_close_minutes * 60_000;
  // The latest onClose, so a parent re-render (a new arrow, a poll) never restarts the idle clock.
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);

  // Idle: any activity on the page counts; past the limit the viewer closes (drops the evidence).
  useEffect(() => {
    const touch = () => {
      last.current = Date.now();
    };
    touch();
    for (const name of ACTIVITY) window.addEventListener(name, touch, { passive: true });
    const timer = window.setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at - last.current >= idleMs) close.current();
    }, 1000);
    return () => {
      for (const name of ACTIVITY) window.removeEventListener(name, touch);
      window.clearInterval(timer);
    };
  }, [idleMs]);

  // Hidden or unfocused: blurred until a click on the viewer itself.
  useEffect(() => {
    const hide = () => setBlurred(true);
    const visibility = () => {
      if (document.visibilityState === 'hidden') hide();
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', hide);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', hide);
    };
  }, []);

  // P-1079 (TRX-855): "Show" goes away once pressed, so focus moves to the content it uncovered
  // rather than dropping to the page.
  const content = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useState(0);
  useEffect(() => {
    if (revealed > 0) content.current?.focus();
  }, [revealed]);
  const viewingId = useId();

  const mark = `${evidence.watermark.display_name} · ${formatDayTime(evidence.watermark.opened_at)}`;
  const block = (event: { preventDefault: () => void }) => event.preventDefault();

  return (
    <div className="mt-3" data-testid="evidence.viewer">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p id={viewingId} className="text-body-sm text-fg-2">
          {t('admin.evidence.viewing', {
            ref: evidence.ref,
            minutes: evidence.idle_close_minutes,
          })}
        </p>
        <Button variant="secondary" size="compact" onClick={onClose} data-testid="evidence.close">
          {t('admin.evidence.close')}
        </Button>
      </div>
      <div
        className="relative select-none overflow-hidden rounded-md border border-border"
        onContextMenu={block}
        onCopy={block}
        onDragStart={block}
        data-testid="evidence.frame"
      >
        <div
          ref={content}
          role="group"
          aria-labelledby={viewingId}
          tabIndex={-1}
          className={blurred ? 'pointer-events-none blur-lg' : undefined}
          aria-hidden={blurred}
          data-testid="evidence.content"
          data-blurred={blurred ? 'true' : 'false'}
        >
          {evidence.items.length === 0 ? (
            <p className="p-4 text-body-sm" data-testid="evidence.empty">
              {t('admin.evidence.empty')}
            </p>
          ) : (
            <ol className="flex flex-col gap-4 p-4">
              {evidence.items.map((item) => (
                <li key={item.id} data-testid="evidence.item" data-kind={item.kind}>
                  <EvidenceItem item={item} now={now} />
                </li>
              ))}
            </ol>
          )}
        </div>
        <Watermark text={mark} />
        {blurred ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <Button
              onClick={() => {
                setBlurred(false);
                setRevealed((count) => count + 1);
              }}
              data-testid="evidence.reveal"
            >
              {t('admin.evidence.reveal')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The watermark: the admin's name and the open time, repeated across the whole frame. */
function Watermark({ text }: { text: string }) {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 flex flex-wrap content-start gap-x-16 gap-y-12 overflow-hidden p-6 text-body-sm font-bold opacity-15"
      style={{ transform: 'rotate(-20deg) scale(1.4)' }}
      data-testid="evidence.watermark"
    >
      {Array.from({ length: 40 }, (_, index) => (
        <span key={index} className="whitespace-nowrap">
          {text}
        </span>
      ))}
    </div>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="mb-1 text-body-sm font-bold">{label}</h3>
      {children}
    </div>
  );
}

function EvidenceItem({ item, now }: { item: ViewerItem; now: number }) {
  const label = t(`admin.evidence.kind_${item.kind}` as MessageKey);
  if (item.kind === 'appeal_screenshot') {
    const expired = mediaExpired(item.media, now);
    return (
      <Labelled label={label}>
        {item.caption ? (
          <p className="mb-1 text-body-sm whitespace-pre-wrap" data-testid="evidence.caption">
            {item.caption}
          </p>
        ) : null}
        {expired || !item.media.url ? (
          <p className="text-body-sm" data-testid="evidence.media_expired">
            {t('admin.evidence.media_expired')}
          </p>
        ) : (
          <img
            src={item.media.url}
            alt={label}
            draggable={false}
            referrerPolicy="no-referrer"
            className="max-h-96 max-w-full rounded-sm"
            data-testid="evidence.media"
          />
        )}
      </Labelled>
    );
  }
  if (item.messages) {
    return (
      <Labelled label={label}>
        <ol className="flex flex-col gap-1 text-body-sm">
          {item.messages.map((message, index) => (
            <li key={index} data-testid="evidence.message">
              <span className="font-bold">
                {t(`admin.evidence.sender_${message.sender}` as MessageKey)}
              </span>
              <span className="ml-2 text-fg-2">{formatDayTime(message.sent_at)}</span>
              <span className="ml-2 whitespace-pre-wrap">
                {message.text ?? t('admin.evidence.no_text', { kind: message.kind })}
              </span>
              {message.safety_flags.length > 0 ? (
                <span className="ml-2 font-mono text-caption">
                  {message.safety_flags.join(', ')}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      </Labelled>
    );
  }
  if (item.media) {
    const expired = mediaExpired(item.media, now);
    return (
      <Labelled label={label}>
        {expired || !item.media.url ? (
          <p className="text-body-sm" data-testid="evidence.media_expired">
            {t('admin.evidence.media_expired')}
          </p>
        ) : (
          <img
            src={item.media.url}
            alt={label}
            draggable={false}
            referrerPolicy="no-referrer"
            className="max-h-96 max-w-full rounded-sm"
            data-testid="evidence.media"
          />
        )}
      </Labelled>
    );
  }
  if (item.call) {
    const summary = callSummary(item.call);
    return (
      <Labelled label={label}>
        <p className="text-body-sm" data-testid="evidence.call">
          {formatDayTime(item.call.started_at)} ·{' '}
          {summary.kind === 'duration'
            ? t('admin.evidence.call_duration', {
                minutes: Math.floor(summary.seconds / 60),
                seconds: summary.seconds % 60,
              })
            : t(
                summary.kind === 'unanswered'
                  ? 'admin.evidence.call_unanswered'
                  : 'admin.evidence.call_no_end',
              )}
        </p>
      </Labelled>
    );
  }
  if (item.profile) {
    return (
      <Labelled label={label}>
        <dl
          className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-body-sm"
          data-testid="evidence.profile"
        >
          {Object.entries(item.profile).map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="font-mono text-fg-2">{key}</dt>
              <dd className="whitespace-pre-wrap">
                {typeof value === 'string' ? value : JSON.stringify(value)}
              </dd>
            </div>
          ))}
        </dl>
      </Labelled>
    );
  }
  return <Labelled label={label}>{null}</Labelled>;
}
