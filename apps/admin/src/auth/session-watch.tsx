import { Button, Dialog, useToast } from '@1minitman/ui-web';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Clock, Lock } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { listenForApprovals } from '../access/approval-events';
import { listenForAudit } from '../access/audit-events';
import { listenForQueueCounts } from '../shell/queue-counts';
import { listenForSupport } from '../support/support-live';
import { listenForReviewQueues } from '../safety/review-live';
import { api } from '../lib/api';
import { apiNow } from '../lib/api-clock';
import { t } from '../lib/i18n';
import { KEEP_ALIVE_EVERY_MS, idlePhase, minutesLeft, type SessionTimes } from '../lib/idle';
import { call } from '../lib/problem';
import { forgetSession, isSigningOut, meQuery, sessionBegan, signOut } from '../lib/session';
import { lockSession, useSessionLocked } from '../lib/session-lock';
import { setStreamConnected } from '../lib/stream-state';

// Admin spec A03, rules 18 and 20, for every signed-in page:
// - real activity is reported to the API at most once a minute (keep-alive), which is the only
//   thing that moves the idle expiry;
// - "Still there?" before the idle expiry, then the page is locked where it is;
// - the admin stream tells this tab at once when its session was ended; while the stream is
//   down the session is read every 30 seconds instead.
// The same stream carries the approval events (A06, MOD-01-ADM-04a) and the audit log's new
// rows for "Follow live" (A07, MOD-01-ADM-05b).

const ACTIVITY = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
const TICK_MS = 5_000;
const POLL_MS = 30_000;
const STREAM_PATH = '/admin/v1/stream';
/** The event of a session that was ended (`ADMIN_SESSION_REVOKED` in the contract). */
const SESSION_REVOKED = 'session.revoked';

const timeLeft = (minutes: number) => {
  if (minutes <= 0) return t('admin.idle.under_minute');
  return t('admin.idle.minutes', { minutes });
};

export const SessionWatch = () => {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { show: toast } = useToast();
  const me = useQuery(meQuery).data;
  const locked = useSessionLocked();

  // The newest times the API gave: from `GET /me`, then from each keep-alive.
  const [kept, setKept] = useState<{ for: string; times: SessionTimes }>();
  const fromMe: SessionTimes | undefined = me
    ? {
        idleExpiresAt: new Date(me.session.idle_expires_at).getTime(),
        expiresAt: new Date(me.session.expires_at).getTime(),
      }
    : undefined;
  const times =
    kept && me && kept.for === me.session.id && fromMe
      ? {
          idleExpiresAt: Math.max(kept.times.idleExpiresAt, fromMe.idleExpiresAt),
          expiresAt: fromMe.expiresAt,
        }
      : fromMe;

  // The API's clock, not this computer's: the times above are the API's.
  const [now, setNow] = useState(() => apiNow());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(apiNow()), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => sessionBegan(), []);

  const sessionId = me?.session.id;
  const warningMinutes = me?.settings.session_idle_warning_minutes ?? null;
  const phase = times && !locked ? idlePhase(now, times, warningMinutes) : 'active';

  const keepAlive = useMutation({
    mutationFn: () => call(api.POST('/admin/v1/auth/keep-alive')),
    onSuccess: (data) => {
      if (!sessionId) return;
      setKept({
        for: sessionId,
        times: {
          idleExpiresAt: new Date(data.idle_expires_at).getTime(),
          expiresAt: new Date(data.expires_at).getTime(),
        },
      });
      setNow(apiNow());
    },
  });

  // Activity → keep-alive, at most once a minute, and only while nothing is being asked: once
  // "Still there?" is up, the admin answers it.
  const lastSent = useRef(0);
  const quiet = phase === 'active' && !locked && sessionId !== undefined;
  const send = keepAlive.mutate;
  useEffect(() => {
    if (!quiet) return;
    const onActivity = () => {
      const at = Date.now();
      if (at - lastSent.current < KEEP_ALIVE_EVERY_MS) return;
      lastSent.current = at;
      send();
    };
    ACTIVITY.forEach((name) => window.addEventListener(name, onActivity, { passive: true }));
    return () => ACTIVITY.forEach((name) => window.removeEventListener(name, onActivity));
  }, [quiet, send]);

  // Another tab may have kept the session alive: before warning or locking, read the session
  // once (`GET /me` moves nothing). An idle session answers `session_expired`, which locks.
  const idleAt = times?.idleExpiresAt;
  const [checked, setChecked] = useState<number>();
  const due = phase !== 'active' && idleAt !== undefined && checked !== idleAt;
  useEffect(() => {
    if (!due || idleAt === undefined) return;
    let stale = false;
    void queryClient
      .fetchQuery({ ...meQuery, staleTime: 0 })
      .then((fresh) => {
        if (stale) return;
        const next = new Date(fresh.session.idle_expires_at).getTime();
        // Unchanged: the warning is real. Changed: the clock starts again from the new time.
        setChecked(next === idleAt || next < idleAt ? idleAt : undefined);
        setNow(apiNow());
      })
      .catch(() => {
        // No answer, or the session is over (the API client has already acted on that).
        if (!stale) setChecked(idleAt);
      });
    return () => {
      stale = true;
    };
  }, [due, idleAt, queryClient]);
  const settled = phase !== 'active' && !due;

  // The clock ran out here before any request found out: lock at once.
  useEffect(() => {
    if (settled && phase === 'locked') lockSession();
  }, [settled, phase]);
  useEffect(() => {
    if (!(settled && phase === 'ended')) return;
    forgetSession(queryClient);
    void navigate({ to: '/signed-out', search: { reason: 'session-ended' } });
  }, [settled, phase, queryClient, navigate]);

  // The stream: one per tab. `session.revoked` reaches only the tab whose session ended.
  const [streaming, setStreaming] = useState(false);
  // The top bar's "Live" status (A04) reads the same state.
  useEffect(() => setStreamConnected(streaming), [streaming]);
  useEffect(() => () => setStreamConnected(false), []);
  useEffect(() => {
    if (sessionId === undefined || locked || typeof EventSource === 'undefined') return;
    const source = new EventSource(STREAM_PATH, { withCredentials: true });
    source.onopen = () => setStreaming(true);
    source.onerror = () => setStreaming(false);
    source.addEventListener(SESSION_REVOKED, () => {
      source.close();
      // "Sign out" in this tab is announced here too; that page is already on its way.
      if (isSigningOut()) return;
      forgetSession(queryClient);
      void navigate({ to: '/signed-out', search: { reason: 'signed-out-elsewhere' } });
    });
    listenForApprovals(source, queryClient, toast);
    listenForAudit(source);
    listenForQueueCounts(source, queryClient);
    listenForSupport(source, queryClient);
    listenForReviewQueues(source, queryClient);
    return () => {
      source.close();
      setStreaming(false);
    };
  }, [sessionId, locked, queryClient, navigate, toast]);
  useEffect(() => {
    if (streaming || locked || sessionId === undefined) return;
    // A session that is over answers 401, and the API client takes the admin where it says.
    const timer = window.setInterval(() => {
      void queryClient.fetchQuery({ ...meQuery, staleTime: 0 }).catch(() => undefined);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [streaming, locked, sessionId, queryClient]);

  // What is under a lock is not readable or usable.
  useEffect(() => {
    if (!locked) return;
    document.documentElement.dataset.consoleLocked = 'true';
    return () => {
      delete document.documentElement.dataset.consoleLocked;
    };
  }, [locked]);

  const leave = useMutation({
    mutationFn: () => signOut(queryClient).catch(() => undefined),
    onSettled: () => void navigate({ to: '/signed-out', search: { reason: 'signed-out' } }),
  });

  const idleMinutes = me?.settings.session_idle_minutes;
  const showWarning = settled && phase === 'warning' && times !== undefined;
  const showEnding = settled && phase === 'ending' && times !== undefined;
  const [endingSeen, setEndingSeen] = useState<number>();
  const left = times ? timeLeft(minutesLeft(now, times.idleExpiresAt)) : '';

  return (
    <>
      <Dialog
        open={showWarning}
        onOpenChange={() => undefined}
        role="alertdialog"
        dismissOnOutsideClick={false}
        className="max-w-md"
        data-testid="idle.warning"
        title={
          <span className="flex items-center gap-2">
            <Clock aria-hidden focusable={false} className="size-6 shrink-0" />
            {t('admin.idle.warning_title')}
          </span>
        }
        description={
          <>
            {t('admin.idle.warning_before')}{' '}
            <strong aria-live="polite" data-testid="idle.left">
              {left}
            </strong>{' '}
            {t('admin.idle.warning_after')}
          </>
        }
        footer={
          <>
            <Button
              variant="secondary"
              loading={leave.isPending}
              onClick={() => leave.mutate()}
              data-testid="idle.sign-out"
            >
              {t('admin.idle.sign_out_now')}
            </Button>
            <Button
              autoFocus
              loading={keepAlive.isPending}
              onClick={() => {
                lastSent.current = Date.now();
                keepAlive.mutate();
              }}
              data-testid="idle.stay"
            >
              {t('admin.idle.stay')}
            </Button>
          </>
        }
      >
        {keepAlive.isError && showWarning ? (
          <p role="alert" className="text-body-sm font-bold" data-testid="idle.stay-failed">
            {t('admin.idle.stay_failed')}
          </p>
        ) : null}
      </Dialog>

      <Dialog
        open={showEnding && endingSeen !== times?.expiresAt}
        onOpenChange={(open) => {
          if (!open) setEndingSeen(times?.expiresAt);
        }}
        role="alertdialog"
        className="max-w-md"
        data-testid="idle.ending"
        title={
          <span className="flex items-center gap-2">
            <Clock aria-hidden focusable={false} className="size-6 shrink-0" />
            {t('admin.idle.ending_title')}
          </span>
        }
        description={
          <>
            {t('admin.idle.ending_before')} <strong aria-live="polite">{left}</strong>
            {t('admin.idle.ending_after')}
          </>
        }
        footer={
          <Button autoFocus onClick={() => setEndingSeen(times?.expiresAt)}>
            {t('admin.common.close')}
          </Button>
        }
      />

      <Dialog
        open={locked}
        onOpenChange={() => undefined}
        dismissOnOutsideClick={false}
        className="max-w-md text-center"
        data-testid="idle.locked"
        title={
          <span className="flex flex-col items-center gap-3">
            <Lock aria-hidden focusable={false} className="size-8" />
            {t('admin.idle.locked_title')}
          </span>
        }
        description={
          idleMinutes
            ? t('admin.idle.locked_body', { minutes: idleMinutes })
            : t('admin.idle.locked_body_plain')
        }
      >
        <Button
          className="w-full"
          autoFocus
          data-testid="idle.sign-in"
          onClick={() => {
            const next = window.location.pathname + window.location.search;
            forgetSession(queryClient);
            void navigate({ to: '/sign-in', search: { next } });
          }}
        >
          {t('admin.auth.sign_in_again')}
        </Button>
      </Dialog>
    </>
  );
};
