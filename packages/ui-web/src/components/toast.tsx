import { Check, CircleAlert, X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { duration } from '@1minitman/tokens';
import { cn } from '../lib/cn';

/** Success toasts leave after 6 s (`motion.duration.undo-toast`); toasts with Undo stay 10 s. */
export const TOAST_SUCCESS_MS = duration['undo-toast'];
export const TOAST_UNDO_MS = 10_000;

export interface ToastOptions {
  /** `error` toasts stay until dismissed and are announced at once. */
  tone?: 'success' | 'error';
  message: ReactNode;
  /**
   * Offered only where the server can reverse the action inside the window (claim, hide,
   * tag). Sanctions, refunds, publishing and deleting never use Undo: they confirm first.
   */
  undo?: { label: string; onUndo: () => void };
}

interface ToastItem extends ToastOptions {
  id: number;
}

interface ToastApi {
  /** Shows a toast and returns its id. */
  show: (options: ToastOptions) => number;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

/** `const toast = useToast(); toast.show({ message })`. Needs a `ToastProvider` above. */
export const useToast = (): ToastApi => {
  const api = useContext(ToastContext);
  if (!api) throw new Error('useToast needs a <ToastProvider> above it.');
  return api;
};

export interface ToastProviderProps {
  labels: {
    /** Accessible name of the toast area ("Notifications"). */
    region: string;
    /** Accessible name of each close button ("Dismiss"). */
    dismiss: string;
  };
  children: ReactNode;
}

/**
 * One toast area, bottom-left. Status toasts sit in a polite live region and errors in an
 * assertive one; both regions are in the page from the start so the first toast is announced.
 */
export const ToastProvider = ({ labels, children }: ToastProviderProps) => {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);
  const show = useCallback((options: ToastOptions) => {
    const id = nextId.current++;
    setToasts((current) => [...current, { ...options, id }]);
    return id;
  }, []);
  const api = useMemo(() => ({ show, dismiss }), [show, dismiss]);

  const render = (toast: ToastItem) => (
    <Toast key={toast.id} toast={toast} dismissLabel={labels.dismiss} onDismiss={dismiss} />
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <section
        aria-label={labels.region}
        className="pointer-events-none fixed bottom-4 left-4 z-60 flex w-[min(26rem,calc(100vw-2rem))] flex-col gap-2"
      >
        <div role="status" aria-live="polite" className="flex flex-col gap-2">
          {toasts.filter((toast) => toast.tone !== 'error').map(render)}
        </div>
        <div role="alert" aria-live="assertive" className="flex flex-col gap-2">
          {toasts.filter((toast) => toast.tone === 'error').map(render)}
        </div>
      </section>
    </ToastContext.Provider>
  );
};

const lifetime = (toast: ToastOptions) =>
  toast.tone === 'error' ? undefined : toast.undo ? TOAST_UNDO_MS : TOAST_SUCCESS_MS;

const Toast = ({
  toast,
  dismissLabel,
  onDismiss,
}: {
  toast: ToastItem;
  dismissLabel: string;
  onDismiss: (id: number) => void;
}) => {
  const total = lifetime(toast);
  const [paused, setPaused] = useState(false);
  const remaining = useRef(total ?? 0);
  const [secondsLeft, setSecondsLeft] = useState(total === undefined ? 0 : Math.ceil(total / 1000));

  // The clock only runs while the toast is neither hovered nor focused, so Undo stays
  // reachable by keyboard for as long as someone is on it.
  useEffect(() => {
    if (total === undefined || paused) return;
    const started = Date.now();
    const left = remaining.current;
    const close = setTimeout(() => onDismiss(toast.id), left);
    const tick = setInterval(
      () => setSecondsLeft(Math.max(0, Math.ceil((left - (Date.now() - started)) / 1000))),
      1000,
    );
    return () => {
      clearTimeout(close);
      clearInterval(tick);
      remaining.current = Math.max(0, left - (Date.now() - started));
    };
  }, [paused, total, toast.id, onDismiss]);

  const Icon = toast.tone === 'error' ? CircleAlert : Check;
  const action =
    'inline-flex min-h-8 min-w-8 items-center justify-center rounded-sm px-2 font-bold focus-visible:outline-inverse-fg';
  return (
    <div
      data-tone={toast.tone ?? 'success'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      className="pointer-events-auto flex min-h-12 items-center gap-3 rounded-sm bg-inverse-bg py-2 pr-2 pl-4 text-body-sm font-semibold text-inverse-fg shadow-menu"
    >
      <Icon aria-hidden focusable={false} className="size-5 shrink-0" />
      <p className="min-w-0 flex-1">{toast.message}</p>
      {toast.undo ? (
        <>
          <button
            type="button"
            className={cn(action, 'underline underline-offset-4')}
            onClick={() => {
              toast.undo?.onUndo();
              onDismiss(toast.id);
            }}
          >
            {toast.undo.label}
          </button>
          <span aria-hidden className="font-code text-caption tabular-nums opacity-80">
            {secondsLeft}
          </span>
        </>
      ) : null}
      <button
        type="button"
        aria-label={dismissLabel}
        className={action}
        onClick={() => onDismiss(toast.id)}
      >
        <X aria-hidden focusable={false} className="size-4" />
      </button>
    </div>
  );
};
