import { Button, Notice, Sheet, cn, useDensity, useTheme } from '@1minitman/ui-web';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useRouterState } from '@tanstack/react-router';
import {
  CircleHelp,
  Keyboard,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  WifiOff,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import { meQuery, signOut } from '../lib/session';
import { holdsFrom, pageAccess, visibleNavigation } from './access';
import { BrandMark } from './brand-mark';
import { ApprovalsChip } from './approvals-chip';
import { CommandPalette, type PaletteAction } from './command-palette';
import { EnvironmentBadge } from './environment-badge';
import { GlobalSearch } from './global-search';
import { modKeyLabel } from './mod-key';
import { NavTree } from './nav-tree';
import { NAVIGATION, type NavGroup } from './navigation';
import { LiveStatus } from './live-status';
import { NoAccess } from './no-access';
import { NotificationsBell } from './notifications-bell';
import { documentTitle, findNavEntry } from './page-title';
import { singleKeyShortcutsEnabled } from './preferences';
import { GO_TO } from './shortcut-list';
import { createShortcutHandler, type Shortcut } from './shortcuts';
import { ShortcutsDialog } from './shortcuts-dialog';
import { useMediaQuery } from './use-media-query';
import { MaintenanceBanner } from '../platform/maintenance-ui';
import { UrgentBanner } from './urgent-banner';
import { useOnline } from './use-online';
import { useEnvironment } from './use-environment';
import { UserMenu } from './user-menu';
import { QUEUE_PERMISSIONS, countsByPath, queueCountsQuery } from './queue-counts';

// Per-browser, like the theme: whether the desktop navigation is folded to the icon rail.
const RAIL_KEY = 'mm-nav-rail';
const readRail = () => {
  try {
    return localStorage.getItem(RAIL_KEY) === 'on';
  } catch {
    return false;
  }
};

/** Moves focus between the rows of the list on screen ("j" and "k", admin spec A04). */
const moveRow = (step: 1 | -1) => {
  const rows = [...document.querySelectorAll<HTMLElement>('main tr[data-row]')];
  if (rows.length === 0) return;
  const at = rows.findIndex((row) => row === document.activeElement);
  const next =
    at === -1
      ? (rows.find((row) => row.tabIndex === 0) ?? rows[0])
      : rows[Math.max(0, Math.min(rows.length - 1, at + step))];
  next?.focus();
};

const topButton =
  'inline-flex h-10 min-w-10 shrink-0 items-center justify-center gap-2 rounded-sm px-2.5 text-body-sm font-bold text-fg-2 hover:bg-surface hover:text-fg max-md:h-11 max-md:min-w-11';

/**
 * The frame every console page lives in (admin spec A04). Stage A, with no session: top bar,
 * navigation (256 px, 64 px rail, modal drawer by width), command palette, shortcuts, offline
 * bar. Stage B (MOD-00-ADM-03a), on a signed-in page: the navigation and palette filtered by
 * the permissions `GET /me` reports, the no-access states, the environment from `GET /me`, the
 * "Live" status and the user menu. Search, notifications, saved views and queue counts wait for
 * their endpoints (MOD-00-ADM-03b, MOD-09).
 */
export const AppShell = ({
  children,
  session = false,
}: {
  children: ReactNode;
  /** A signed-in page: `GET /me` has been read by the route guard. */
  session?: boolean;
}) => {
  const me = useQuery({ ...meQuery, enabled: session }).data;
  const signedIn = session ? me : undefined;
  const searchField = useRef<HTMLInputElement>(null);
  const environment = useEnvironment();
  const path = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const online = useOnline();
  const { setTheme } = useTheme();
  const { setDensity } = useDensity();

  const groups = useMemo(
    () => (signedIn ? visibleNavigation(holdsFrom(signedIn)) : NAVIGATION),
    [signedIn],
  );
  const access = signedIn ? pageAccess(path, signedIn) : 'open';
  // A04 queue counts (P-0893): only for an admin who reads some review queue.
  const readsQueues =
    signedIn?.permissions.some((item) => QUEUE_PERMISSIONS.includes(item.key)) ?? false;
  const queueCounts = useQuery({ ...queueCountsQuery, enabled: readsQueues }).data;
  const counts = useMemo(() => countsByPath(queueCounts ?? []), [queueCounts]);
  const home = groups[0]?.items[0];

  const leave = useMutation({
    mutationFn: () => signOut(queryClient).catch(() => undefined),
    onSettled: () => void navigate({ to: '/signed-out', search: { reason: 'signed-out' } }),
  });

  const desktop = useMediaQuery('(min-width: 1280px)');
  const small = useMediaQuery('(min-width: 1024px)');
  const [railChosen, setRailChosen] = useState(readRail);
  // 1024 to 1279 px is always the rail; from 1280 px the admin chooses.
  const rail = small && (!desktop || railChosen);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const currentGroup = findNavEntry(path)?.group;
  // What the admin chose for a group: open or closed. A group with no choice is open only
  // while it holds the current page, so a group closed by hand stays closed after leaving it.
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const expanded = useMemo(() => {
    const open = new Set<string>();
    for (const [label, isOpen] of chosen) if (isOpen) open.add(label);
    if (currentGroup && !chosen.has(currentGroup.label)) open.add(currentGroup.label);
    return open;
  }, [chosen, currentGroup]);
  // Reads the group's state from the choices being updated, not from this render, so two
  // toggles before a render still undo each other.
  const toggleGroup = (group: NavGroup) =>
    setChosen((current) => {
      const open = current.get(group.label) ?? group.label === currentGroup?.label;
      return new Map(current).set(group.label, !open);
    });

  // A new page: focus moves to its heading, so a keyboard or screen-reader user starts there
  // and hears the page (WCAG 2.4.3). It follows the path the router has finished loading, not
  // the one asked for: a page's code is fetched on its first visit, and until it arrives the
  // old page is still on screen. It waits one tick so a closing dialog's own focus return has
  // happened first; that holds only while dialogs close without an animation (none does
  // today). A dialog that gains one must skip its focus return when it navigates. The first
  // page load is left alone.
  const loadedPath = useRouterState({
    select: (state) => state.resolvedLocation?.pathname ?? state.location.pathname,
  });
  const shownPath = useRef(loadedPath);
  useEffect(() => {
    if (loadedPath === shownPath.current) return;
    shownPath.current = loadedPath;
    const timer = window.setTimeout(() => {
      const main = document.getElementById('main');
      main?.scrollTo({ top: 0 });
      (main?.querySelector<HTMLElement>('h1') ?? main)?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadedPath]);

  // A page without a PageHeader (an error, a redirect) still gets the environment in its title.
  // Like the focus move, it follows the path that has finished loading.
  useEffect(() => {
    if (!document.querySelector('main h1')) document.title = documentTitle(undefined, environment);
  }, [environment, loadedPath]);

  // The navigation drawer belongs to the narrow layout and to the rail, never the full sidebar.
  if (small && !rail && drawerOpen) setDrawerOpen(false);

  useEffect(() => {
    const shortcuts: Shortcut[] = [
      { keys: 'mod+k', run: () => setPaletteOpen(true) },
      { keys: '?', run: () => setShortcutsOpen(true) },
      { keys: '/', run: () => searchField.current?.focus() },
      { keys: 'j', run: () => moveRow(1) },
      { keys: 'k', run: () => moveRow(-1) },
      ...GO_TO.map((entry) => ({ keys: entry.keys, run: () => void navigate({ to: entry.to }) })),
    ];
    const handler = createShortcutHandler({
      shortcuts: () => shortcuts,
      singleKeyEnabled: singleKeyShortcutsEnabled,
    });
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [navigate]);

  const actions: PaletteAction[] = [
    {
      id: 'theme-light',
      title: t('admin.palette.action_theme_light'),
      run: () => setTheme('light'),
    },
    { id: 'theme-dark', title: t('admin.palette.action_theme_dark'), run: () => setTheme('dark') },
    {
      id: 'theme-system',
      title: t('admin.palette.action_theme_system'),
      run: () => setTheme('system'),
    },
    {
      id: 'density-comfortable',
      title: t('admin.palette.action_density_comfortable'),
      run: () => setDensity('comfortable'),
    },
    {
      id: 'density-compact',
      title: t('admin.palette.action_density_compact'),
      run: () => setDensity('compact'),
    },
    { id: 'shortcuts', title: t('admin.shortcuts.title'), run: () => setShortcutsOpen(true) },
    {
      id: 'staff-help',
      title: t('admin.staff_help.title'),
      run: () => void navigate({ to: '/staff-help' }),
    },
    {
      id: 'security',
      title: t('admin.security.open'),
      run: () => void navigate({ to: '/account/security' }),
    },
    {
      id: 'preferences',
      title: t('admin.preferences.open'),
      run: () => void navigate({ to: '/account/preferences' }),
    },
    { id: 'sign-out', title: t('admin.security.sign_out'), run: () => leave.mutate() },
  ];

  const brand = (
    <Link
      to="/overview"
      className="flex min-h-10 min-w-6 items-center justify-center gap-2 font-extrabold"
      data-testid="shell.brand.home"
    >
      <BrandMark className="h-6 w-auto" />
      <span className="max-sm:sr-only">{t('admin.shell.brand')}</span>
    </Link>
  );

  return (
    <div className="flex h-dvh flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-30 focus:rounded-sm focus:bg-bg focus:p-2 focus:font-bold"
      >
        {t('admin.shell.skip_to_content')}
      </a>
      <header className="flex h-14 shrink-0 items-center gap-0.5 border-b px-1.5 sm:gap-2 sm:px-2 md:gap-3 md:px-6">
        {small ? null : (
          <button
            type="button"
            aria-label={t('admin.shell.open_menu')}
            aria-expanded={drawerOpen}
            data-testid="shell.menu.open"
            onClick={() => setDrawerOpen(true)}
            className={topButton}
          >
            <Menu aria-hidden focusable={false} className="size-5" />
          </button>
        )}
        {brand}
        <EnvironmentBadge environment={environment} />
        {signedIn ? <GlobalSearch ref={searchField} /> : null}
        <div className="flex-1" />
        <button
          type="button"
          aria-haspopup="dialog"
          data-testid="shell.palette.open"
          onClick={() => setPaletteOpen(true)}
          className={cn(topButton, 'md:border md:border-border-strong md:px-3')}
        >
          <Search aria-hidden focusable={false} className="size-4.5" />
          <span className="max-md:sr-only">{t('admin.palette.placeholder')}</span>
          <kbd aria-hidden className="font-code text-caption max-md:hidden">
            {modKeyLabel()} K
          </kbd>
        </button>
        <button
          type="button"
          aria-label={t('admin.shell.shortcuts')}
          aria-haspopup="dialog"
          data-testid="shell.shortcuts.open"
          onClick={() => setShortcutsOpen(true)}
          className={cn(topButton, 'max-md:hidden')}
        >
          <Keyboard aria-hidden focusable={false} className="size-4.5" />
        </button>
        {signedIn ? (
          <>
            {/* UIU-035 (P-1201): staff help, for every signed-in admin. Below 360 px the top bar
                has no room for it (WCAG 1.4.10 reflow); the command palette opens it there. */}
            <Link
              to="/staff-help"
              aria-label={t('admin.shell.help')}
              title={t('admin.shell.help')}
              data-testid="shell.help"
              className={cn(topButton, 'max-[359px]:hidden')}
            >
              <CircleHelp aria-hidden focusable={false} className="size-4.5" />
            </Link>
            <LiveStatus />
            <ApprovalsChip canRead={holdsFrom(signedIn)('approvals.read')} />
            <NotificationsBell />
            <UserMenu
              me={signedIn}
              onShortcuts={() => setShortcutsOpen(true)}
              onSignOut={() => leave.mutate()}
            />
          </>
        ) : null}
      </header>

      {online ? null : (
        <Notice
          live
          tone="warning"
          icon={WifiOff}
          title={t('admin.shell.offline')}
          className="shrink-0 rounded-none border-x-0 border-t-0"
        />
      )}
      {signedIn ? <UrgentBanner /> : null}
      {signedIn ? <MaintenanceBanner /> : null}

      <div className="flex min-h-0 flex-1">
        {small ? (
          <nav
            aria-label={t('admin.shell.main_navigation')}
            data-testid="shell.nav"
            data-rail={rail || undefined}
            className={cn(
              'flex shrink-0 flex-col overflow-y-auto border-r',
              rail ? 'w-16 p-2' : 'w-64 p-2.5',
            )}
          >
            <NavTree
              groups={groups}
              currentGroup={currentGroup}
              expanded={expanded}
              rail={rail}
              counts={counts}
              // On the rail a group opens the full navigation over the page, with that group open.
              onToggleGroup={(group) => {
                if (!rail) return toggleGroup(group);
                if (!expanded.has(group.label)) toggleGroup(group);
                setDrawerOpen(true);
              }}
            />
            {desktop ? (
              <Button
                variant="ghost"
                size="compact"
                className={cn('mt-auto', rail ? 'px-0' : 'justify-start')}
                aria-label={rail ? t('admin.shell.expand_navigation') : undefined}
                title={rail ? t('admin.shell.expand_navigation') : undefined}
                data-testid="shell.nav.rail-toggle"
                onClick={() => {
                  const next = !railChosen;
                  setRailChosen(next);
                  try {
                    if (next) localStorage.setItem(RAIL_KEY, 'on');
                    else localStorage.removeItem(RAIL_KEY);
                  } catch {
                    // Storage is blocked: the choice lasts for this visit.
                  }
                }}
              >
                {rail ? (
                  <PanelLeftOpen aria-hidden focusable={false} className="size-4.5" />
                ) : (
                  <>
                    <PanelLeftClose aria-hidden focusable={false} className="size-4.5" />
                    {t('admin.shell.collapse_navigation')}
                  </>
                )}
              </Button>
            ) : null}
          </nav>
        ) : null}
        <main
          id="main"
          tabIndex={-1}
          className="min-w-0 flex-1 overflow-y-auto p-4 outline-none md:p-6 lg:px-12 lg:py-10"
        >
          {access === 'open' ? (
            children
          ) : (
            <NoAccess
              access={access}
              page={t(findNavEntry(path)?.item.label ?? 'admin.shell.brand')}
              home={
                access === 'denied' && home && home.to !== path
                  ? { to: home.to, name: t(home.label) }
                  : undefined
              }
              environment={environment}
              onSignOut={() => leave.mutate()}
            />
          )}
        </main>
      </div>

      <Sheet
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={t('admin.shell.main_navigation')}
        closeLabel={t('admin.shell.close_menu')}
        data-testid="shell.nav.drawer"
        header={<span className="font-extrabold">{t('admin.shell.brand')}</span>}
      >
        <nav aria-label={t('admin.shell.main_navigation')} className="p-2.5">
          <NavTree
            groups={groups}
            currentGroup={currentGroup}
            expanded={expanded}
            onToggleGroup={toggleGroup}
            touch
            counts={counts}
            onNavigate={() => setDrawerOpen(false)}
          />
        </nav>
      </Sheet>
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        groups={groups}
        actions={signedIn ? actions : undefined}
      />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </div>
  );
};
