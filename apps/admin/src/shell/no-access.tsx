import { Button } from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { Lock, ShieldOff } from 'lucide-react';
import { useEffect } from 'react';
import { t } from '../lib/i18n';
import type { PageAccess } from './access';
import { documentTitle } from './page-title';
import type { Environment } from '@1minitman/contracts';

export interface NoAccessProps {
  access: Exclude<PageAccess, 'open'>;
  /** The page asked for, by name. */
  page: string;
  /** Where "Back to" goes: the first page this admin may open. */
  home: { to: string; name: string } | undefined;
  environment: Environment | undefined;
  onSignOut: () => void;
}

/**
 * What a signed-in admin sees in place of a page that is not theirs (admin spec A04, board
 * A-A04f): "Your account has no access yet" when they hold no role at all, and "You can't open
 * this page" when the page's view permission is not theirs. Shown before the page asks the API,
 * which would refuse it with 403 anyway.
 */
export const NoAccess = ({ access, page, home, environment, onSignOut }: NoAccessProps) => {
  const none = access === 'no-role';
  const title = t(none ? 'admin.access_state.no_role_title' : 'admin.access_state.denied_title');
  useEffect(() => {
    document.title = documentTitle(title, environment);
  }, [title, environment]);
  const Icon = none ? Lock : ShieldOff;
  return (
    <div
      className="mx-auto mt-24 flex max-w-130 flex-col items-center gap-3.5 text-center"
      data-testid={none ? 'shell.access.no-role' : 'shell.access.denied'}
    >
      <Icon aria-hidden focusable={false} className="size-8" />
      <h1 tabIndex={-1} className="text-h3 outline-none">
        {title}
      </h1>
      <p className="text-fg-2">
        {none
          ? t('admin.access_state.no_role_body')
          : t('admin.access_state.denied_body', { page })}
      </p>
      {none ? (
        <Button onClick={onSignOut} data-testid="shell.access.sign-out">
          {t('admin.security.sign_out')}
        </Button>
      ) : home ? (
        <Button asChild data-testid="shell.access.home">
          <Link to={home.to}>{t('admin.access_state.back_to', { page: home.name })}</Link>
        </Button>
      ) : null}
    </div>
  );
};
