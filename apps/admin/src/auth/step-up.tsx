import { Button, Notice, StepUpDialog } from '@1minitman/ui-web';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { stepUpLabels } from '../lib/labels';
import { ApiError, call, problemMessage, problemOf } from '../lib/problem';
import { meQuery, signOut } from '../lib/session';
import { formatClock } from './format';
import { rateLimitEnd, usePause } from './use-pause';
import { PasskeyError, askForPasskey, passkeysSupported } from './webauthn';

// Admin spec A03 "Confirm it's you" (rule 6): an action the API refuses with `reauth_required`
// opens the dialog; a passkey or an authenticator code makes the session fresh, and the action
// is sent again. A password or a recovery code is never accepted here.

/** The admin closed the dialog: the action was not done, and nothing needs saying. */
export class StepUpCancelled extends Error {
  constructor() {
    super('step-up cancelled');
    this.name = 'StepUpCancelled';
  }
}
export const isStepUpCancelled = (error: unknown): error is StepUpCancelled =>
  error instanceof StepUpCancelled;

export const needsStepUp = (error: unknown) =>
  error instanceof ApiError && error.problem.reason === 'reauth_required';

export interface StepUp {
  /** Opens the dialog; resolves once the session is fresh, rejects `StepUpCancelled`. */
  confirm: (action: string) => Promise<void>;
  /**
   * Runs `work`; when the API asks for a fresh check, asks for it and runs `work` once more.
   * `action` finishes the sentence "Needed to …".
   */
  run: <T>(work: () => Promise<T>, action: string) => Promise<T>;
}

const StepUpContext = createContext<StepUp | null>(null);

export const useStepUp = (): StepUp => {
  const value = useContext(StepUpContext);
  if (!value) throw new Error('useStepUp needs a StepUpProvider above it');
  return value;
};

/**
 * `confirm` where a provider is above, else null (a part also drawn before sign-in, such as a
 * failed read during setup, offers no step-up there).
 */
export const useStepUpConfirm = (): StepUp['confirm'] | null =>
  useContext(StepUpContext)?.confirm ?? null;

/**
 * `run` for a part that is also used during setup (admin spec A02), where there is no session
 * to confirm and the API asks for no fresh check: there the work is just done.
 */
export const useStepUpRun = (): StepUp['run'] => {
  const value = useContext(StepUpContext);
  return value ? value.run : (work) => work();
};

interface Message {
  title: string;
  body?: string;
}
interface Asking {
  action: string;
  resolve: () => void;
  reject: (error: unknown) => void;
}

export const StepUpProvider = ({ children }: { children: ReactNode }) => {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const me = useQuery(meQuery).data;
  const asking = useRef<Asking | undefined>(undefined);
  const [action, setAction] = useState<string>();
  const [codeError, setCodeError] = useState<string>();
  const [message, setMessage] = useState<Message>();
  const [pausedUntil, setPausedUntil] = usePause();

  const apps = (me?.factors ?? []).filter((factor) => factor.kind === 'totp');
  const [factorId, setFactorId] = useState<string>();
  const chosen = apps.find((factor) => factor.id === factorId) ?? apps[0];
  const hasPasskey =
    (me?.passkeys_enabled ?? false) &&
    (me?.factors ?? []).some((factor) => factor.kind === 'webauthn') &&
    passkeysSupported();
  const hasApp = apps.length > 0;

  const close = () => {
    asking.current = undefined;
    setAction(undefined);
    setCodeError(undefined);
    if (!pausedUntil) setMessage(undefined);
  };

  const done = async () => {
    // The session is fresh: `reauth_until` moved.
    await queryClient.invalidateQueries({ queryKey: meQuery.queryKey });
    const current = asking.current;
    close();
    current?.resolve();
  };

  const refused = (error: unknown, wrong: () => void) => {
    const problem = problemOf(error);
    if (problem.status === 401) {
      // The session is over; the API client is already taking the admin to sign-in.
      const current = asking.current;
      close();
      current?.reject(error);
    } else if (problem.reason === 'code_wrong' || problem.reason === 'validation') {
      wrong();
    } else if (problem.reason === 'locked') {
      setPausedUntil(problem.until ?? new Date().toISOString());
      setMessage({
        title: problem.until
          ? t('admin.auth.locked_title', { time: formatClock(problem.until) })
          : t('error.locked'),
        body: t('admin.auth.locked_body'),
      });
    } else if (problem.reason === 'rate_limited') {
      // P-1021 (C6): too many tries pauses the dialog, as a lock does, for as long as the API says.
      setPausedUntil(rateLimitEnd(problem));
      setMessage({ title: t('admin.security.action_failed'), body: problemMessage(problem) });
    } else {
      setMessage({ title: t('admin.security.action_failed'), body: problemMessage(problem) });
    }
  };

  const passkey = useMutation({
    mutationFn: async () => {
      const options = await call(api.POST('/admin/v1/auth/step-up/webauthn/options'));
      const assertion = await askForPasskey(options);
      return call(api.POST('/admin/v1/auth/step-up', { body: { webauthn: assertion as never } }));
    },
    onSuccess: done,
    onError: (error) => {
      if (error instanceof PasskeyError) {
        setMessage(
          error.failure === 'unsupported'
            ? {
                title: t('admin.auth.passkey_unsupported_title'),
                body: hasApp ? t('admin.auth.passkey_unsupported_body') : undefined,
              }
            : {
                title: t('admin.auth.passkey_cancelled_title'),
                body: t(
                  hasApp
                    ? 'admin.auth.passkey_cancelled_body'
                    : 'admin.auth.passkey_cancelled_only_body',
                ),
              },
        );
        return;
      }
      refused(error, () =>
        setMessage({
          title: t('admin.auth.passkey_refused_title'),
          body: hasApp ? t('admin.auth.passkey_refused_body') : undefined,
        }),
      );
    },
  });

  const code = useMutation({
    mutationFn: (body: { factor_id: string; code: string }) =>
      call(api.POST('/admin/v1/auth/step-up', { body })),
    onSuccess: done,
    onError: (error) =>
      refused(error, () =>
        setCodeError(`${t('admin.auth.code_wrong_title')} ${t('admin.auth.code_wrong_body')}`),
      ),
  });

  const confirm = useCallback(
    (name: string) =>
      new Promise<void>((resolve, reject) => {
        // One dialog at a time: a second asker waits on the same answer.
        const earlier = asking.current;
        asking.current = {
          action: earlier?.action ?? name,
          resolve: () => {
            earlier?.resolve();
            resolve();
          },
          reject: (error) => {
            earlier?.reject(error);
            reject(error);
          },
        };
        setAction(asking.current.action);
      }),
    [],
  );

  const value = useMemo<StepUp>(
    () => ({
      confirm,
      run: async (work, name) => {
        try {
          return await work();
        } catch (error) {
          if (!needsStepUp(error)) throw error;
          await confirm(name);
          return work();
        }
      },
    }),
    [confirm],
  );

  const busy = passkey.isPending || code.isPending;
  const paused = pausedUntil !== undefined;
  const noMethod = !hasPasskey && !hasApp;
  const minutes = me?.settings.reauth_window_minutes;

  return (
    <StepUpContext.Provider value={value}>
      {children}
      <StepUpDialog
        open={action !== undefined}
        onOpenChange={(open) => {
          if (open || busy) return;
          const current = asking.current;
          close();
          current?.reject(new StepUpCancelled());
        }}
        title={t('admin.step_up.title')}
        description={[
          t('admin.step_up.needed', { action: action ?? '' }),
          minutes ? t('admin.step_up.window', { minutes }) : '',
        ]
          .filter(Boolean)
          .join(' ')}
        passkeyAvailable={hasPasskey}
        codeAvailable={hasApp}
        labels={stepUpLabels()}
        error={codeError}
        notice={
          noMethod ? (
            // No factor this browser can use here (a passkey only, on a browser without
            // passkeys): a fresh sign-in is the way through, as in slice 1.
            <Notice
              tone="warning"
              title={t('admin.security.reauth_title')}
              action={
                <Button
                  variant="secondary"
                  data-testid="step-up.sign-in-again"
                  onClick={() => {
                    const next = window.location.pathname + window.location.search;
                    const current = asking.current;
                    close();
                    current?.reject(new StepUpCancelled());
                    void signOut(queryClient)
                      .catch(() => undefined)
                      .then(() => navigate({ to: '/sign-in', search: { next } }));
                  }}
                >
                  {t('admin.security.reauth_action')}
                </Button>
              }
            >
              {t('admin.security.reauth_body')}
            </Notice>
          ) : message ? (
            <Notice tone="error" title={message.title}>
              {message.body}
            </Notice>
          ) : undefined
        }
        factorChoice={
          chosen
            ? {
                label: t('admin.enrol.app'),
                value: chosen.id,
                options: apps.map((factor) => ({ value: factor.id, label: factor.label })),
                onChange: setFactorId,
              }
            : undefined
        }
        disabled={paused}
        busy={busy}
        onUsePasskey={() => {
          if (busy || paused) return;
          setMessage(undefined);
          setCodeError(undefined);
          passkey.mutate();
        }}
        onSubmitCode={(digits) => {
          if (busy || paused || !chosen) return;
          setMessage(undefined);
          setCodeError(undefined);
          code.mutate({ factor_id: chosen.id, code: digits });
        }}
        data-testid="step-up"
      />
    </StepUpContext.Provider>
  );
};
