import { Button } from '@1minitman/ui-web';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { reportError } from '../lib/telemetry';

interface Props {
  children: ReactNode;
}

interface State {
  failed: boolean;
}

/**
 * Catches an error thrown while rendering, reports it, and shows a way forward in place of a
 * blank page. The fallback uses catalogue text and plain markup only, so it cannot fail the way
 * the screen under it did.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    reportError(error, info);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <main
        data-testid="web.error.fallback"
        className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-6 p-6"
      >
        <p role="alert" className="text-[20px] leading-[28px] font-bold">
          {t('common.pageCrashed')}
        </p>
        <div>
          <Button data-testid="web.error.retry" onClick={() => window.location.reload()}>
            {t('common.retry')}
          </Button>
        </div>
      </main>
    );
  }
}
