import { cn } from '@1minitman/ui-web';
import { t } from '../lib/i18n';
import { useStreamConnected } from '../lib/stream-state';

/**
 * The top bar's real-time status (admin spec A04, §1.6): "Live" while this tab's stream is
 * connected, "Live updates paused" while it is down and the console polls instead. The text
 * carries the meaning; the square only repeats it. A polite status, so a change is announced
 * without moving focus. Below 640 px only the words remain, for screen readers: the phone top
 * bar of board A-A04g has no status mark.
 */
export const LiveStatus = () => {
  const live = useStreamConnected();
  return (
    <span
      role="status"
      data-testid="shell.live"
      data-live={live}
      className="inline-flex shrink-0 items-center gap-1.5 text-body-sm font-bold whitespace-nowrap text-fg-2"
    >
      <span
        aria-hidden
        className={cn(
          'size-2 rounded-xs max-sm:hidden',
          live ? 'bg-success' : 'border-2 border-border-strong',
        )}
      />
      <span className="max-md:sr-only">{t(live ? 'admin.live.on' : 'admin.live.paused')}</span>
    </span>
  );
};
