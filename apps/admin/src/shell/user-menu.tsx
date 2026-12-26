import type { AdminMe } from '@1minitman/contracts';
import { SegmentedControl, cn, useDensity, useTheme } from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { ChevronDown, Keyboard, KeyRound, LogOut, Settings } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { t } from '../lib/i18n';
import { initials, maskedEmail } from './identity';

export interface UserMenuProps {
  me: AdminMe;
  onShortcuts: () => void;
  onSignOut: () => void;
}

const item =
  'flex min-h-10 w-full items-center gap-2.5 px-4 text-left text-body-sm font-bold hover:bg-sunken focus-visible:outline-2 focus-visible:-outline-offset-2 max-md:min-h-11';

/**
 * The user menu (admin spec A04, board A-A04e): who is signed in and with which roles, the
 * per-browser theme and density (GAP-MOD00-52 (a)), the shortcut list, the admin's own security
 * and preferences pages, and sign-out. A disclosure, not an ARIA menu: it holds two segmented
 * controls, which a `role="menu"` may not. Esc or a click outside closes it, and Esc puts focus
 * back on the button.
 */
export const UserMenu = ({ me, onShortcuts, onSignOut }: UserMenuProps) => {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { theme, setTheme } = useTheme();
  const { density, setDensity } = useDensity();

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const close = () => setOpen(false);
  const name = me.admin.display_name || me.admin.full_name;

  return (
    <div className="relative">
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        data-testid="shell.user.open"
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'inline-flex h-10 min-w-10 shrink-0 items-center gap-2 rounded-sm px-1.5 text-body-sm font-bold hover:bg-surface max-md:h-11 max-md:min-w-11',
          open && 'bg-sunken',
        )}
      >
        <span
          aria-hidden
          className="inline-flex size-7 items-center justify-center rounded-full bg-inverse-bg text-caption font-extrabold text-inverse-fg"
        >
          {initials(name)}
        </span>
        {/* The visible name starts the button's name (WCAG 2.5.3); what it opens follows it. */}
        <span className="max-w-32 truncate max-lg:sr-only">{name}</span>
        <span className="sr-only">{t('admin.user_menu.title')}</span>
        <ChevronDown aria-hidden focusable={false} className="size-3.5 max-lg:hidden" />
      </button>
      {open ? (
        <div
          ref={panel}
          id={panelId}
          role="region"
          aria-label={t('admin.user_menu.title')}
          data-testid="shell.user.menu"
          className="absolute top-full right-0 z-20 mt-1 w-85 max-w-[calc(100vw-1rem)] rounded-sm border border-border-strong bg-card py-2 shadow-menu"
        >
          <div className="border-b px-4 pt-2.5 pb-3">
            <p className="font-extrabold" data-testid="shell.user.name">
              {name}
            </p>
            <p className="text-body-sm text-fg-2" data-testid="shell.user.email">
              {maskedEmail(me.admin.email)}
            </p>
            {me.roles.length > 0 ? (
              <ul
                aria-label={t('admin.user_menu.roles')}
                className="mt-2 flex flex-wrap gap-1.5"
                data-testid="shell.user.roles"
              >
                {me.roles.map((role) => (
                  <li
                    key={`${role.key}:${role.scope.kind}:${role.scope.value ?? ''}`}
                    className="inline-flex h-5.5 items-center rounded-sm border bg-sunken px-2 text-caption font-extrabold"
                  >
                    {role.name}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-body-sm text-fg-2">{t('admin.user_menu.no_roles')}</p>
            )}
          </div>
          <div className="flex flex-col gap-3 border-b px-4 py-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="w-18 text-body-sm font-bold">{t('admin.common.theme')}</span>
              <SegmentedControl
                label={t('admin.common.theme')}
                data-testid="shell.user.theme"
                value={theme}
                onChange={setTheme}
                options={[
                  { value: 'system', label: t('admin.common.theme_system') },
                  { value: 'light', label: t('admin.common.theme_light') },
                  { value: 'dark', label: t('admin.common.theme_dark') },
                ]}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="w-18 text-body-sm font-bold">{t('admin.common.density')}</span>
              <SegmentedControl
                label={t('admin.common.density')}
                data-testid="shell.user.density"
                value={density}
                onChange={setDensity}
                options={[
                  { value: 'comfortable', label: t('admin.common.density_comfortable') },
                  { value: 'compact', label: t('admin.common.density_compact') },
                ]}
              />
            </div>
          </div>
          <button
            type="button"
            className={item}
            data-testid="shell.user.shortcuts"
            onClick={() => {
              close();
              // P-1079 (TRX-855): this item goes with the panel, so the menu button is the opener
              // the shortcuts dialog gives focus back to when it closes.
              button.current?.focus();
              onShortcuts();
            }}
          >
            <Keyboard aria-hidden focusable={false} className="size-4.5" />
            <span className="flex-1">{t('admin.shortcuts.title')}</span>
            <kbd aria-hidden className="font-code text-caption text-fg-2">
              ?
            </kbd>
          </button>
          <Link
            to="/account/security"
            className={item}
            data-testid="shell.user.security"
            onClick={close}
          >
            <KeyRound aria-hidden focusable={false} className="size-4.5" />
            {t('admin.security.open')}
          </Link>
          <Link
            to="/account/preferences"
            className={item}
            data-testid="shell.user.preferences"
            onClick={close}
          >
            <Settings aria-hidden focusable={false} className="size-4.5" />
            {t('admin.preferences.open')}
          </Link>
          <button
            type="button"
            className={cn(item, 'mt-1.5 border-t')}
            data-testid="shell.user.sign-out"
            onClick={() => {
              close();
              onSignOut();
            }}
          >
            <LogOut aria-hidden focusable={false} className="size-4.5" />
            {t('admin.security.sign_out')}
          </button>
        </div>
      ) : null}
    </div>
  );
};
