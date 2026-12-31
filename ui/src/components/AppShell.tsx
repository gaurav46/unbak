import {
  Bell,
  BookOpen,
  ChartColumn,
  ChevronDown,
  CirclePlay,
  Database,
  ExternalLink,
  FileCheckCorner,
  FolderTree,
  KeyRound,
  Lock,
  LogOut,
  Menu,
  RotateCcwClock,
  Search,
  Server,
  Settings2,
  Shield,
  SlidersHorizontal,
  SquareCheckBig,
  TriangleExclamationPoint,
  UserCog,
  X,
} from 'lucide-react';
import { Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { API_BASE } from '../api/client';
import { useSchemaChangesSummary, useSystemStatus, useWorkspaces } from '../api/shellHooks';
import { COMMAND_PALETTE_DIALOG_ID } from './commandPaletteConstants';
import { CountBadge } from './CountBadge';
import { DetailPopover } from './DetailPopover';
import { DialogErrorBoundary } from './DialogErrorBoundary';
import { LiveStatusRegion } from './LiveStatusRegion';
import { hasOpenModalDialog, ModalDialog } from './ModalDialog';
import { RealtimeHeaderControls, RealtimeToastStack } from './RealtimeNotifications';
import { SsoBadge, SsoIssuerNote } from './SsoIdentity';
import { ThemeSwitcher } from './ThemeSwitcher';
import { UserAvatar } from './UserAvatar';
import { WorkerFleetHeaderControl } from './WorkerFleetStatus';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';
import type { RequestWorkspaceSwitch } from '../lib/dirtyGuard';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import { isModifiedClick, serializeRoute, type AppRoute } from '../lib/router';
import { canAccessScreen } from '../lib/screenAccess';
import {
  getScreenMeta,
  NAV_GROUPS,
  NAV_SCREEN_META,
  type NavGroupId,
  type ScreenId,
} from '../lib/screenMeta';
import { restoreFocusOrFallback, useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useDismissiblePopover } from '../lib/useDismissiblePopover';
import { useMenuButton } from '../lib/useMenuButton';
import { Heading } from './FormControls';

const ChangePasswordDialog = lazyWithRetry(
  () => import('./ChangePasswordDialog').then((m) => ({ default: m.ChangePasswordDialog })),
  { id: 'change-password-dialog' },
);

const GlobalCommandPalette = lazyWithRetry(
  () => import('./GlobalCommandPalette').then((m) => ({ default: m.GlobalCommandPalette })),
  { id: 'global-command-palette' },
);

export { type ScreenId };

const EPHEMERAL_BANNER_DISMISSED_KEY = 'unbak.ui.ephemeralStorageBannerDismissed';

function readEphemeralBannerDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(EPHEMERAL_BANNER_DISMISSED_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeEphemeralBannerDismissed(): void {
  try {
    window.sessionStorage.setItem(EPHEMERAL_BANNER_DISMISSED_KEY, 'true');
  } catch {
    // Ignore storage errors in restricted browser contexts; local state still hides the banner.
  }
}

interface NavigatorWithUserAgentData extends Navigator {
  readonly userAgentData?: {
    readonly platform?: string;
  };
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav: NavigatorWithUserAgentData = navigator;
  return /mac|iphone|ipad|ipod/i.test(nav.userAgentData?.platform || nav.userAgent);
}

interface NavItem {
  id: Exclude<ScreenId, 'account'>;
  group: NavGroupId;
  label: string;
  /** Shown in the navigation sidebar/drawer; must be contained in `label` (label-in-name). */
  shortLabel: string;
  description: string;
  icon: typeof Database;
}

const NAV_ICONS: Record<Exclude<ScreenId, 'account'>, typeof Database> = {
  connections: Database,
  catalog: FolderTree,
  classifications: SquareCheckBig,
  policies: SlidersHorizontal,
  presets: Settings2,
  approvals: FileCheckCorner,
  pipelines: CirclePlay,
  keys: KeyRound,
  users: UserCog,
  alerts: Bell,
  security: RotateCcwClock,
  usage: ChartColumn,
  system: Server,
};

const NAV_ITEMS: readonly NavItem[] = NAV_SCREEN_META.map((item) => ({
  ...item,
  icon: NAV_ICONS[item.id],
}));

const NAV_ITEMS_BY_GROUP: Record<NavGroupId, readonly NavItem[]> = {
  workflow: NAV_ITEMS.filter((item) => item.group === 'workflow'),
  administration: NAV_ITEMS.filter((item) => item.group === 'administration'),
};

export interface NavigateOptions {
  replace?: boolean;
  onComplete?: () => void;
  onCancel?: () => void;
}

interface AppShellProps {
  activeScreen: ScreenId;
  activeRoute?: AppRoute;
  onSelectScreen: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute, options?: NavigateOptions) => boolean | void;
  hrefForScreen?: (screen: ScreenId) => string;
  onSignOut?: () => void;
  onRequestWorkspaceSwitch?: RequestWorkspaceSwitch;
  children: ReactNode;
}

export function AppShell({
  activeScreen,
  activeRoute,
  onSelectScreen,
  onNavigate,
  hrefForScreen,
  onSignOut,
  onRequestWorkspaceSwitch,
  children,
}: AppShellProps) {
  const handleRouteNavigate = (route: AppRoute, options?: NavigateOptions): boolean | void => {
    if (onNavigate) return onNavigate(route, options);
    onSelectScreen(route.screen);
    options?.onComplete?.();
    return true;
  };
  const user = useCurrentUser();
  const { logout, hasPermission, activeWorkspaceId, workspaceVersion } = useSession();
  const workspacesQuery = useWorkspaces({ enabled: Boolean(user) });
  const activeWorkspace = (() => {
    const list = workspacesQuery.data ?? [];
    const targetId = activeWorkspaceId ?? user.active_workspace_id ?? null;
    return targetId
      ? (list.find((ws) => ws.id === targetId) ?? null)
      : (list.find((ws) => ws.slug === 'default') ?? null);
  })();
  const isActiveWorkspaceUnavailable =
    workspacesQuery.isError || (!workspacesQuery.isLoading && !activeWorkspace);
  const activeWorkspaceDisplayName = activeWorkspace?.display_name ?? null;
  const handleSignOut = onSignOut ?? logout;
  const canReadCatalog = hasPermission('catalog:read');
  const unresolvedDriftQuery = useSchemaChangesSummary({
    enabled: canReadCatalog,
  });
  const unresolvedDriftCount = unresolvedDriftQuery.data?.unresolved_count ?? 0;
  const systemStatusQuery = useSystemStatus();
  const isEphemeralStorage = systemStatusQuery.data?.ephemeral === true;
  const activeWorkersCount = systemStatusQuery.data?.active_workers_count ?? 0;
  const workerFleetStatus = systemStatusQuery.data?.fleet_status ?? 'offline';
  const hasSystemStatus = systemStatusQuery.data !== undefined;
  const [ephemeralBannerDismissed, setEphemeralBannerDismissed] = useState<boolean>(
    readEphemeralBannerDismissed,
  );
  const showEphemeralBanner = isEphemeralStorage && !ephemeralBannerDismissed;
  const mainRef = useRef<HTMLElement | null>(null);
  const armEphemeralBannerFocusRestore = useDismissFocusRestore({
    isVisible: showEphemeralBanner,
    returnFocusRef: mainRef,
  });
  const activeNav = getScreenMeta(activeScreen);
  const accountHref = hrefForScreen
    ? hrefForScreen('account')
    : serializeRoute({ screen: 'account', params: {} });
  const headerRef = useRef<HTMLElement | null>(null);
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);
  const navDrawerButtonRef = useRef<HTMLButtonElement | null>(null);
  const navDrawerRestoreFocusRef = useRef(true);
  const armNavDrawerFocusRestore = useDismissFocusRestore({
    isVisible: navDrawerOpen,
    returnFocusRef: mainRef,
  });

  const {
    open: desktopMenuOpen,
    close: closeDesktopMenu,
    containerRef: desktopMenuContainerRef,
    triggerRef: desktopMenuButtonRef,
    menuRef: desktopMenuPanelRef,
    handleTriggerClick: handleDesktopTriggerClick,
    handleTriggerKeyDown: handleDesktopTriggerKeyDown,
    handleMenuKeyDown: handleDesktopMenuKeyDown,
  } = useMenuButton();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const mobileMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const mobileMenuPanelRef = useRef<HTMLDivElement | null>(null);

  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [changePasswordOrigin, setChangePasswordOrigin] = useState<'desktop' | 'mobile' | null>(
    null,
  );
  const isSsoUser = user.auth_source === 'oidc';
  const [commandPaletteState, setCommandPaletteState] = useState<{
    open: boolean;
    workspaceVersion: number;
  }>({ open: false, workspaceVersion: 0 });
  const commandPaletteOpen =
    commandPaletteState.open && commandPaletteState.workspaceVersion === workspaceVersion;
  const [commandPaletteOrigin, setCommandPaletteOrigin] = useState<'desktop' | 'header' | null>(
    null,
  );
  const desktopSearchButtonRef = useRef<HTMLButtonElement | null>(null);
  const headerSearchButtonRef = useRef<HTMLButtonElement | null>(null);
  const commandPaletteShortcutTriggerRef = useRef<HTMLElement | null>(null);
  const commandPaletteRestoreFocusRef = useRef(true);
  const shortcutHint = isMacPlatform() ? '⌘K' : 'Ctrl+K';

  const openCommandPalette = (origin: 'desktop' | 'header' | null) => {
    closeDesktopMenu();
    setMobileMenuOpen(false);
    commandPaletteShortcutTriggerRef.current = null;
    commandPaletteRestoreFocusRef.current = true;
    setCommandPaletteOrigin(origin);
    setCommandPaletteState({ open: true, workspaceVersion });
  };

  const closeCommandPalette = () => {
    commandPaletteShortcutTriggerRef.current = null;
    setCommandPaletteState({ open: false, workspaceVersion });
    setCommandPaletteOrigin(null);
  };

  const isOnWorkspacesTab =
    activeScreen === 'users' &&
    (activeRoute
      ? activeRoute.screen === 'users' && activeRoute.params.tab === 'workspaces'
      : new URLSearchParams(window.location.search).get('tab') === 'workspaces');

  const handleManageWorkspaces = (options?: { openCreate?: boolean }) => {
    setNavDrawerOpen(false);
    handleRouteNavigate(
      {
        screen: 'users',
        params: {
          tab: 'workspaces',
          ...(options?.openCreate ? { openCreate: 'true' as const } : {}),
        },
      },
      isOnWorkspacesTab ? { replace: true } : undefined,
    );
  };

  const handleCommandPaletteNavigate = (route: AppRoute) => {
    const triggerEl =
      commandPaletteOrigin === 'header'
        ? headerSearchButtonRef.current
        : commandPaletteOrigin === 'desktop'
          ? desktopSearchButtonRef.current
          : commandPaletteShortcutTriggerRef.current;
    commandPaletteRestoreFocusRef.current = false;
    commandPaletteShortcutTriggerRef.current = null;
    setCommandPaletteState({ open: false, workspaceVersion });
    setCommandPaletteOrigin(null);
    handleRouteNavigate(route, {
      onComplete: () => {
        restoreFocusOrFallback(mainRef);
      },
      onCancel: () => {
        restoreFocusOrFallback({ current: triggerEl });
      },
    });
  };
  const [passwordNotice, setPasswordNotice] = useState<string | null>(null);
  const armPasswordNoticeFocusRestore = useDismissFocusRestore({
    isVisible: passwordNotice !== null,
    returnFocusRef: mainRef,
  });

  useEffect(() => {
    if (!changePasswordOpen) {
      ChangePasswordDialog.resetIfFailed();
    }
  }, [changePasswordOpen]);

  useEffect(() => {
    if (!commandPaletteOpen) {
      GlobalCommandPalette.resetIfFailed();
    }
  }, [commandPaletteOpen]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== 'k'
      ) {
        return;
      }
      if (commandPaletteOpen) {
        event.preventDefault();
        commandPaletteShortcutTriggerRef.current = null;
        commandPaletteRestoreFocusRef.current = true;
        setCommandPaletteState({ open: false, workspaceVersion });
        setCommandPaletteOrigin(null);
        return;
      }
      if (hasOpenModalDialog()) {
        return;
      }
      event.preventDefault();
      const activeEl = document.activeElement;
      commandPaletteShortcutTriggerRef.current =
        activeEl instanceof HTMLElement && activeEl !== document.body ? activeEl : null;
      closeDesktopMenu();
      setMobileMenuOpen(false);
      commandPaletteRestoreFocusRef.current = true;
      setCommandPaletteOrigin(null);
      setCommandPaletteState({ open: true, workspaceVersion });
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [commandPaletteOpen, closeDesktopMenu, workspaceVersion]);

  useEffect(() => {
    if (!passwordNotice) return;
    const timer = setTimeout(() => {
      armPasswordNoticeFocusRestore();
      setPasswordNotice(null);
    }, 6000);
    return () => clearTimeout(timer);
  }, [passwordNotice, armPasswordNoticeFocusRestore]);

  useEffect(() => {
    if (!navDrawerOpen || typeof window.matchMedia !== 'function') return;
    const mediaQuery = window.matchMedia('(min-width: 1024px)');
    const handleChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        navDrawerRestoreFocusRef.current = false;
        armNavDrawerFocusRestore();
        setNavDrawerOpen(false);
      }
    };
    mediaQuery.addEventListener('change', handleChange);
    return () => {
      mediaQuery.removeEventListener('change', handleChange);
    };
  }, [navDrawerOpen, armNavDrawerFocusRestore]);

  useDismissiblePopover({
    open: mobileMenuOpen,
    onDismiss: () => setMobileMenuOpen(false),
    containerRef: mobileMenuContainerRef,
    triggerRef: mobileMenuButtonRef,
    focusContainRefs: [mobileMenuPanelRef, mobileMenuButtonRef],
    onOpenFocus: () => {
      mobileMenuPanelRef.current?.focus();
    },
  });

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;

    const root = document.documentElement;
    const updateHeaderOffset = () => {
      const isSticky = window.getComputedStyle(header).position === 'sticky';
      if (isSticky) {
        const height = Math.ceil(header.getBoundingClientRect().height);
        root.style.setProperty('--app-header-offset', `${height}px`);
      } else {
        root.style.setProperty('--app-header-offset', '0px');
      }
    };

    updateHeaderOffset();

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            updateHeaderOffset();
          })
        : null;
    observer?.observe(header);
    window.addEventListener('resize', updateHeaderOffset);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateHeaderOffset);
      root.style.removeProperty('--app-header-offset');
    };
  }, []);

  const renderGroupedNavigation = (isDrawer = false) => (
    <nav aria-label="Primary navigation" className="flex flex-col gap-5">
      {NAV_GROUPS.map((group) => (
        <div
          key={group.id}
          role="group"
          aria-labelledby={`nav-group-${group.id}${isDrawer ? '-drawer' : ''}`}
          className="flex flex-col gap-1"
        >
          <span
            id={`nav-group-${group.id}${isDrawer ? '-drawer' : ''}`}
            className="px-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500"
          >
            {group.label}
          </span>
          {NAV_ITEMS_BY_GROUP[group.id].map((item) => {
            const Icon = item.icon;
            const isActive = item.id === activeScreen;
            const isRestricted = !canAccessScreen(item.id, user.permissions);
            const href = hrefForScreen
              ? hrefForScreen(item.id)
              : serializeRoute({ screen: item.id, params: {} });
            const showDriftBadge =
              !isRestricted && item.id === 'catalog' && unresolvedDriftCount > 0;
            const shortIndex = item.label.indexOf(item.shortLabel);
            const labelPrefix = shortIndex > 0 ? item.label.slice(0, shortIndex).trim() : '';
            const labelSuffix =
              shortIndex >= 0 ? item.label.slice(shortIndex + item.shortLabel.length).trim() : '';
            const restrictedLabel = `${item.label} (restricted)`;
            return (
              <a
                key={item.id}
                href={href}
                aria-current={isActive ? 'page' : undefined}
                aria-label={isRestricted ? restrictedLabel : undefined}
                data-restricted={isRestricted ? 'true' : undefined}
                title={isRestricted ? restrictedLabel : item.label}
                onClick={(event) => {
                  if (isModifiedClick(event)) return;
                  event.preventDefault();
                  if (isDrawer) {
                    navDrawerRestoreFocusRef.current = false;
                    armNavDrawerFocusRestore();
                    setNavDrawerOpen(false);
                  }
                  onSelectScreen(item.id);
                }}
                className={`group flex items-center gap-2.5 rounded-full px-3 py-2 text-sm leading-5 transition-colors ${
                  isRestricted
                    ? isActive
                      ? 'bg-secondary-container/80 font-semibold text-on-surface-variant'
                      : 'font-medium text-slate-500 hover:bg-surface-container hover:text-on-surface'
                    : isActive
                      ? 'bg-secondary-container font-semibold text-on-secondary-container'
                      : 'font-medium text-on-surface-variant hover:bg-surface-container hover:text-on-surface'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {labelPrefix && (
                    <>
                      <span className="sr-only">{labelPrefix}</span>{' '}
                    </>
                  )}
                  {item.shortLabel}
                  {labelSuffix && (
                    <>
                      {' '}
                      <span className="sr-only">{labelSuffix}</span>
                    </>
                  )}
                </span>
                {isRestricted && (
                  <span
                    data-testid={`nav-restricted-lock-${item.id}`}
                    className="ml-auto inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-slate-500"
                  >
                    <Lock className="h-3 w-3" aria-hidden="true" />
                  </span>
                )}
                {showDriftBadge && (
                  <CountBadge
                    count={unresolvedDriftCount}
                    srSuffix={
                      unresolvedDriftCount === 1
                        ? 'unresolved schema change'
                        : 'unresolved schema changes'
                    }
                    data-testid="catalog-drift-badge"
                    className="ml-auto"
                  />
                )}
              </a>
            );
          })}
        </div>
      ))}
    </nav>
  );

  const apiDocsHref = `${API_BASE}/docs`;

  const renderStatusFooter = (includeTestIds: boolean) => {
    const statusPopoverResetKey = `${activeScreen}:${String(navDrawerOpen)}`;
    return (
      <div className="pt-3 border-t border-slate-200 flex flex-col gap-1.5">
        <a
          href={apiDocsHref}
          target="_blank"
          rel="noopener noreferrer"
          data-testid={includeTestIds ? 'rail-api-docs-link' : undefined}
          className="w-full flex items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-left text-xs font-medium text-on-surface-variant hover:bg-surface-container hover:text-on-surface transition-colors"
        >
          <span className="flex items-center gap-2 min-w-0">
            <BookOpen className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span className="truncate">API Docs</span>
          </span>
          <ExternalLink className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
        </a>
        <DetailPopover
          heading="Deny-by-default"
          content="Deny-by-default is active: server-enforced RBAC and four-eyes approval"
          ariaLabel="Deny-by-default details"
          resetKey={statusPopoverResetKey}
          triggerClassName="w-full flex items-center gap-2 rounded-lg px-3 py-1 text-left text-xs font-medium text-on-surface-variant hover:bg-surface-container cursor-pointer"
        >
          <Lock className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>Deny-by-default</span>
        </DetailPopover>
        {isEphemeralStorage && (
          <DetailPopover
            heading="Temporary storage mode"
            content="Temporary storage mode: connections, policies, and keys clear when the server restarts."
            ariaLabel="Storage mode details"
            triggerTestId={includeTestIds ? 'rail-storage-mode-indicator' : undefined}
            resetKey={statusPopoverResetKey}
            triggerClassName="w-full flex items-center gap-2 rounded-lg px-3 py-1 text-left text-xs font-medium text-amber-700 hover:bg-amber-50 cursor-pointer"
          >
            <Database className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
            <span>In-memory</span>
          </DetailPopover>
        )}
        {hasSystemStatus && (
          <DetailPopover
            heading="Worker fleet status"
            content={
              activeWorkersCount > 0
                ? `${activeWorkersCount} active unbak-worker ${activeWorkersCount === 1 ? 'instance' : 'instances'} online`
                : 'No active unbak-worker instances online'
            }
            ariaLabel="Worker fleet status details"
            triggerTestId={includeTestIds ? 'rail-worker-fleet-indicator' : undefined}
            resetKey={statusPopoverResetKey}
            triggerClassName={`w-full flex items-center gap-2 rounded-lg px-3 py-1 text-left text-xs font-medium cursor-pointer ${
              workerFleetStatus === 'healthy' && activeWorkersCount > 0
                ? 'text-emerald-700 hover:bg-emerald-50'
                : 'text-amber-700 hover:bg-amber-50'
            }`}
          >
            <Server
              className={`h-3.5 w-3.5 shrink-0 ${
                workerFleetStatus === 'healthy' && activeWorkersCount > 0
                  ? 'text-emerald-600'
                  : 'text-amber-600'
              }`}
              aria-hidden="true"
            />
            <span>{activeWorkersCount === 1 ? '1 worker' : `${activeWorkersCount} workers`}</span>
          </DetailPopover>
        )}
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-surface text-on-surface flex flex-col lg:flex-row">
      <a
        href="#main-content"
        inert={navDrawerOpen}
        aria-hidden={navDrawerOpen || undefined}
        onClick={() => mainRef.current?.focus()}
        className="sr-only print:hidden focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-on-primary"
      >
        Skip to main content
      </a>

      {/* Grouped left sidebar on lg+ viewports */}
      <div
        inert={navDrawerOpen}
        aria-hidden={navDrawerOpen || undefined}
        className="hidden lg:flex lg:w-56 lg:shrink-0 bg-surface-container-low border-r border-slate-200 print:hidden"
      >
        <div className="flex flex-col justify-between w-full px-3 py-4 lg:sticky lg:top-0 lg:h-screen">
          <div className="flex flex-col gap-3 min-h-0 flex-1">
            <div
              className="flex items-center gap-2.5 px-2 shrink-0"
              title="unbak governance console"
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary text-on-primary">
                <Shield className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-base font-semibold tracking-tight leading-none text-on-surface">
                  unbak
                </span>
                <span className="text-[11px] font-medium text-on-surface-variant">
                  Governance Console
                </span>
              </div>
            </div>

            <div className="shrink-0">
              <WorkspaceSwitcher
                onManageWorkspaces={handleManageWorkspaces}
                onRequestWorkspaceSwitch={onRequestWorkspaceSwitch}
              />
            </div>

            <div className="flex flex-col gap-5 overflow-y-auto pr-0.5 min-h-0 flex-1">
              <button
                ref={desktopSearchButtonRef}
                type="button"
                onClick={() => openCommandPalette('desktop')}
                aria-haspopup="dialog"
                aria-expanded={commandPaletteOpen}
                aria-controls={commandPaletteOpen ? COMMAND_PALETTE_DIALOG_ID : undefined}
                aria-keyshortcuts="Control+K Meta+K"
                className="w-full flex items-center justify-between gap-2 rounded-lg border border-outline bg-white px-2.5 py-1.5 text-sm text-on-surface-variant hover:bg-surface-container hover:text-on-surface transition-colors"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">Search...</span>
                </span>
                <kbd
                  aria-hidden="true"
                  className="shrink-0 rounded border border-outline-variant bg-surface-container-low px-1.5 py-0.5 font-mono text-[11px] font-medium text-on-surface-variant"
                >
                  {shortcutHint}
                </kbd>
              </button>

              {renderGroupedNavigation()}
            </div>
          </div>

          {renderStatusFooter(true)}
        </div>
      </div>

      {/* Grouped slide-over navigation drawer below lg viewports */}
      <ModalDialog
        open={navDrawerOpen}
        onClose={() => setNavDrawerOpen(false)}
        dialogId="mobile-nav-drawer"
        labelledBy="mobile-nav-drawer-title"
        returnFocusRef={navDrawerButtonRef}
        restoreFocusRef={navDrawerRestoreFocusRef}
        backdropClassName="lg:hidden fixed inset-0 z-50 flex bg-scrim/40 backdrop-blur-[1px] print:hidden"
        className="relative z-10 flex w-72 max-w-[calc(100vw-3rem)] h-full flex-col justify-between bg-surface-container-low border-r border-slate-200 px-3 py-4 shadow-xl"
      >
        <div className="flex flex-col gap-5 overflow-y-auto pr-0.5">
          <div className="flex items-center justify-between gap-2 px-2">
            <h2 id="mobile-nav-drawer-title" className="sr-only">
              Navigation menu
            </h2>
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary text-on-primary">
                <Shield className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-base font-semibold tracking-tight leading-none text-on-surface">
                  unbak
                </span>
                <span className="text-[11px] font-medium text-on-surface-variant">
                  Governance Console
                </span>
              </div>
            </div>
            <button
              type="button"
              aria-label="Close navigation menu"
              onClick={() => {
                navDrawerRestoreFocusRef.current = true;
                setNavDrawerOpen(false);
              }}
              className="inline-flex h-9 w-9 items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container hover:text-on-surface transition-colors"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          <div className="shrink-0">
            <WorkspaceSwitcher
              onManageWorkspaces={handleManageWorkspaces}
              onWorkspaceSwitched={() => setNavDrawerOpen(false)}
              onRequestWorkspaceSwitch={onRequestWorkspaceSwitch}
            />
          </div>

          {renderGroupedNavigation(true)}
        </div>

        {renderStatusFooter(false)}
      </ModalDialog>

      <div
        inert={navDrawerOpen}
        aria-hidden={navDrawerOpen || undefined}
        className="flex-1 flex flex-col min-w-0"
      >
        <header
          ref={headerRef}
          className="sm:sticky sm:top-0 z-20 bg-surface/95 backdrop-blur border-b border-slate-200 px-3.5 py-2.5 sm:px-6 sm:py-3 print:hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 sm:gap-4">
            <div className="flex items-center gap-2.5 min-w-0 basis-full sm:basis-auto sm:flex-initial">
              <button
                ref={navDrawerButtonRef}
                type="button"
                aria-label="Open navigation menu"
                aria-expanded={navDrawerOpen}
                aria-haspopup="dialog"
                aria-controls={navDrawerOpen ? 'mobile-nav-drawer' : undefined}
                onClick={() => setNavDrawerOpen((open) => !open)}
                className="lg:hidden inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-outline bg-surface-container-low text-on-surface hover:bg-surface-container transition-colors"
              >
                <Menu className="h-5 w-5" aria-hidden="true" />
              </button>
              <div className="min-w-0 flex-1 sm:flex-initial">
                <div className="flex flex-wrap items-center gap-2.5">
                  <Heading as="h1" level="page" className="whitespace-normal wrap-break-word">
                    {activeNav.label}
                  </Heading>
                  {activeWorkspaceDisplayName ? (
                    <span
                      data-testid="active-workspace-pill"
                      className="inline-flex items-center rounded-full border border-slate-200/90 bg-slate-50 px-2.5 py-0.5 text-xs font-medium text-slate-600"
                    >
                      Workspace: {activeWorkspaceDisplayName}
                    </span>
                  ) : isActiveWorkspaceUnavailable ? (
                    <span
                      data-testid="active-workspace-pill"
                      className="inline-flex items-center rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-xs font-medium text-rose-800"
                    >
                      Workspace unavailable
                    </span>
                  ) : null}
                </div>
                <p className="hidden sm:block text-sm text-on-surface-variant">
                  {activeNav.description}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap min-w-0 max-w-full items-center gap-1.5 sm:gap-3">
              <button
                ref={headerSearchButtonRef}
                type="button"
                onClick={() => openCommandPalette('header')}
                aria-label="Search console"
                aria-haspopup="dialog"
                aria-expanded={commandPaletteOpen}
                aria-controls={commandPaletteOpen ? COMMAND_PALETTE_DIALOG_ID : undefined}
                aria-keyshortcuts="Control+K Meta+K"
                className="lg:hidden inline-flex h-9 items-center gap-1.5 rounded-lg border border-outline bg-surface-container-low px-2.5 text-xs font-medium text-on-surface hover:bg-surface-container transition-colors"
              >
                <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">Search</span>
                <kbd
                  aria-hidden="true"
                  className="hidden sm:inline-block rounded border border-outline-variant bg-white px-1 py-0.5 font-mono text-[10px] font-medium text-on-surface-variant"
                >
                  {shortcutHint}
                </kbd>
              </button>
              <WorkerFleetHeaderControl onNavigate={handleRouteNavigate} />
              <RealtimeHeaderControls
                onNavigate={handleRouteNavigate}
                canManageAlerts={hasPermission('notifications:manage')}
              />
              <div className="hidden sm:inline-flex">
                <ThemeSwitcher />
              </div>
              <div
                ref={mobileMenuContainerRef}
                role="region"
                aria-label="Signed-in user"
                className="relative flex items-center gap-2"
              >
                <div className="hidden sm:flex flex-wrap items-center gap-2">
                  <div ref={desktopMenuContainerRef} className="relative">
                    <button
                      ref={desktopMenuButtonRef}
                      type="button"
                      aria-expanded={desktopMenuOpen}
                      aria-haspopup="menu"
                      aria-controls={desktopMenuOpen ? 'desktop-user-menu' : undefined}
                      onClick={handleDesktopTriggerClick}
                      onKeyDown={handleDesktopTriggerKeyDown}
                      className={`relative inline-flex items-center gap-2 rounded-full border pl-1 pr-2 py-1 text-sm text-on-surface transition-colors ${
                        activeScreen === 'account'
                          ? 'border-primary bg-indigo-50 ring-2 ring-indigo-100'
                          : 'border-transparent hover:bg-surface-container'
                      }`}
                    >
                      <UserAvatar size="md" />
                      <span className="font-medium">{user.username}</span>{' '}
                      <span className="sr-only">account menu</span>
                      <ChevronDown
                        className={`h-3.5 w-3.5 text-on-surface-variant transition-transform ${desktopMenuOpen ? 'rotate-180' : ''}`}
                        aria-hidden="true"
                      />
                    </button>

                    {desktopMenuOpen && (
                      <div className="absolute right-0 top-full mt-2 z-40 w-60 rounded-xl border border-outline bg-white shadow-lg p-1.5">
                        <div className="border-b border-slate-200 px-2.5 py-2 mb-1 space-y-1.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <p className="text-xs font-semibold text-on-surface truncate">
                              {user.username}
                            </p>
                            {isSsoUser && <SsoBadge size="compact" />}
                          </div>
                          <ul aria-label="Roles" className="flex flex-wrap items-center gap-1">
                            {user.roles.map((role) => (
                              <li
                                key={role}
                                className="rounded-lg border border-outline-variant px-2 py-0.5 text-[11px] font-medium text-on-surface-variant"
                              >
                                {formatRoleLabel(role)}
                              </li>
                            ))}
                          </ul>
                          {isSsoUser && <SsoIssuerNote issuer={user.sso_issuer} variant="menu" />}
                        </div>
                        <div
                          ref={desktopMenuPanelRef}
                          id="desktop-user-menu"
                          role="menu"
                          aria-label="Account menu"
                          tabIndex={-1}
                          onKeyDown={handleDesktopMenuKeyDown}
                          className="space-y-0.5 focus-ring-visible"
                        >
                          <a
                            href={accountHref}
                            role="menuitem"
                            aria-current={activeScreen === 'account' ? 'page' : undefined}
                            onClick={(event) => {
                              if (isModifiedClick(event)) return;
                              event.preventDefault();
                              closeDesktopMenu();
                              onSelectScreen('account');
                            }}
                            className={`w-full inline-flex h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap transition-colors ${
                              activeScreen === 'account'
                                ? 'bg-indigo-50 text-primary font-semibold'
                                : 'text-on-surface hover:bg-surface-container'
                            }`}
                          >
                            <UserCog
                              className="h-3.5 w-3.5 text-on-surface-variant"
                              aria-hidden="true"
                            />
                            Account &amp; API Tokens
                          </a>
                          <a
                            href={apiDocsHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            role="menuitem"
                            onClick={() => {
                              closeDesktopMenu();
                            }}
                            className="w-full inline-flex h-9 items-center justify-between gap-2 rounded-lg px-2.5 text-xs font-medium text-on-surface hover:bg-surface-container whitespace-nowrap transition-colors"
                          >
                            <span className="inline-flex items-center gap-2">
                              <BookOpen
                                className="h-3.5 w-3.5 text-on-surface-variant"
                                aria-hidden="true"
                              />
                              API Docs
                            </span>
                            <ExternalLink
                              className="h-3 w-3 text-on-surface-variant"
                              aria-hidden="true"
                            />
                          </a>
                          {!isSsoUser && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                closeDesktopMenu();
                                setChangePasswordOrigin('desktop');
                                setChangePasswordOpen(true);
                              }}
                              className="w-full inline-flex h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-on-surface hover:bg-surface-container whitespace-nowrap"
                            >
                              <KeyRound
                                className="h-3.5 w-3.5 text-on-surface-variant"
                                aria-hidden="true"
                              />
                              Change password
                            </button>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              closeDesktopMenu();
                              handleSignOut();
                            }}
                            className="w-full inline-flex h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold text-primary hover:bg-indigo-50 whitespace-nowrap"
                          >
                            <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                            Sign out
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <button
                  ref={mobileMenuButtonRef}
                  type="button"
                  aria-expanded={mobileMenuOpen}
                  aria-haspopup="dialog"
                  aria-controls={mobileMenuOpen ? 'mobile-user-menu' : undefined}
                  onClick={() => setMobileMenuOpen((open) => !open)}
                  className="relative sm:hidden inline-flex h-9 items-center gap-1 rounded-full border border-outline bg-surface-container-low pl-1 pr-2 text-xs font-semibold text-on-surface hover:bg-surface-container transition-colors"
                >
                  <UserAvatar size="sm" />
                  <span className="sr-only">{`Account and theme menu for ${user.username}`}</span>
                  <ChevronDown className="h-3.5 w-3.5 text-on-surface-variant" aria-hidden="true" />
                </button>

                {mobileMenuOpen && (
                  <div
                    ref={mobileMenuPanelRef}
                    id="mobile-user-menu"
                    role="dialog"
                    aria-label="Account and theme menu"
                    tabIndex={-1}
                    className="sm:hidden absolute right-0 top-full mt-2 z-40 w-64 max-w-[calc(100vw-1.75rem)] rounded-xl border border-outline bg-white shadow-lg p-3 space-y-3 focus-ring-visible"
                  >
                    <div className="space-y-2 border-b border-slate-200 pb-2.5">
                      <div className="flex items-center gap-2 text-sm text-on-surface min-w-0">
                        <UserAvatar size="md" className="shrink-0" />
                        <span className="font-medium truncate">{user.username}</span>
                        {isSsoUser && <SsoBadge size="compact" />}
                      </div>
                      <ul aria-label="Roles" className="flex flex-wrap items-center gap-1">
                        {user.roles.map((role) => (
                          <li
                            key={role}
                            className="rounded-lg border border-outline-variant px-2 py-0.5 text-xs font-medium text-on-surface-variant"
                          >
                            {formatRoleLabel(role)}
                          </li>
                        ))}
                      </ul>
                      {isSsoUser && <SsoIssuerNote issuer={user.sso_issuer} variant="menu" />}
                    </div>

                    <div className="border-b border-slate-200 pb-2.5 space-y-0.5">
                      <a
                        href={accountHref}
                        aria-current={activeScreen === 'account' ? 'page' : undefined}
                        onClick={(event) => {
                          if (isModifiedClick(event)) return;
                          event.preventDefault();
                          setMobileMenuOpen(false);
                          onSelectScreen('account');
                        }}
                        className={`w-full inline-flex h-10 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                          activeScreen === 'account'
                            ? 'bg-indigo-50 text-primary'
                            : 'text-on-surface hover:bg-surface-container-low'
                        }`}
                      >
                        <UserCog className="h-4 w-4 text-primary" aria-hidden="true" />
                        Account &amp; API Tokens
                      </a>
                      <a
                        href={apiDocsHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => {
                          setMobileMenuOpen(false);
                        }}
                        className="w-full inline-flex h-10 items-center justify-between gap-2 rounded-lg px-2.5 text-xs font-medium text-on-surface hover:bg-surface-container-low transition-colors whitespace-nowrap"
                      >
                        <span className="inline-flex items-center gap-2">
                          <BookOpen className="h-4 w-4 text-primary" aria-hidden="true" />
                          API Docs
                        </span>
                        <ExternalLink
                          className="h-3.5 w-3.5 text-on-surface-variant"
                          aria-hidden="true"
                        />
                      </a>
                    </div>

                    <div className="space-y-1.5 border-b border-slate-200 pb-2.5">
                      <p className="text-[11px] font-medium text-on-surface-variant">Theme</p>
                      <ThemeSwitcher />
                    </div>

                    <div className="space-y-1">
                      {!isSsoUser && (
                        <button
                          type="button"
                          onClick={() => {
                            setMobileMenuOpen(false);
                            setChangePasswordOrigin('mobile');
                            setChangePasswordOpen(true);
                          }}
                          className="w-full inline-flex h-10 items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-on-surface hover:bg-surface-container whitespace-nowrap"
                        >
                          <KeyRound
                            className="h-4 w-4 text-on-surface-variant"
                            aria-hidden="true"
                          />
                          Change password
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setMobileMenuOpen(false);
                          handleSignOut();
                        }}
                        className="w-full inline-flex h-10 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold text-primary hover:bg-indigo-50 whitespace-nowrap"
                      >
                        <LogOut className="h-4 w-4" aria-hidden="true" />
                        Sign out
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </header>

        <main
          ref={mainRef}
          id="main-content"
          tabIndex={-1}
          className="flex-1 p-4 sm:p-6 2xl:px-8 max-w-7xl 2xl:max-w-[1600px] min-[2400px]:max-w-[2000px] w-full mx-auto focus-ring-visible"
        >
          {showEphemeralBanner && (
            <section
              aria-label="Storage mode notice"
              data-testid="ephemeral-storage-banner"
              className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900 print:hidden"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <TriangleExclamationPoint
                  className="h-4 w-4 shrink-0 text-amber-600"
                  aria-hidden="true"
                />
                <p className="leading-snug">
                  <strong className="font-semibold text-amber-950">Temporary storage mode:</strong>{' '}
                  connections, policies, and keys clear when the server restarts.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  armEphemeralBannerFocusRestore();
                  writeEphemeralBannerDismissed();
                  setEphemeralBannerDismissed(true);
                }}
                className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 transition-colors"
              >
                Hide
              </button>
            </section>
          )}
          <LiveStatusRegion
            message={passwordNotice}
            tone="success"
            onDismiss={() => setPasswordNotice(null)}
            dismissLabel="Dismiss"
            returnFocusRef={mainRef}
            className="mb-4 text-xs"
          />
          {children}
        </main>
      </div>

      {changePasswordOpen && !isSsoUser && (
        <DialogErrorBoundary
          title="Unable to open Change Password"
          chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
          description="Something went wrong while opening this dialog. Your current screen and session are still intact."
          dismissLabel="Close"
          returnFocusRef={
            changePasswordOrigin === 'mobile'
              ? mobileMenuButtonRef
              : changePasswordOrigin === 'desktop'
                ? desktopMenuButtonRef
                : undefined
          }
          onReset={() => {
            ChangePasswordDialog.reset();
          }}
          onDismiss={() => {
            setChangePasswordOpen(false);
            setChangePasswordOrigin(null);
          }}
        >
          <Suspense fallback={null}>
            <ChangePasswordDialog
              open={true}
              returnFocusRef={
                changePasswordOrigin === 'mobile'
                  ? mobileMenuButtonRef
                  : changePasswordOrigin === 'desktop'
                    ? desktopMenuButtonRef
                    : undefined
              }
              onClose={() => {
                setChangePasswordOpen(false);
                setChangePasswordOrigin(null);
              }}
              onSuccess={({ revokedSessions, revokedApiTokens, revokeApiTokensRequested }) => {
                const otherCount = Math.max(0, revokedSessions - 1);
                const sessionSummary =
                  otherCount > 0
                    ? `${otherCount} other active session${otherCount === 1 ? '' : 's'} signed out.`
                    : 'Your current session remains active.';
                const tokenSummary =
                  revokedApiTokens > 0
                    ? `${revokedApiTokens} personal API token${revokedApiTokens === 1 ? '' : 's'} revoked.`
                    : revokeApiTokensRequested
                      ? 'No active personal API tokens were revoked.'
                      : 'Personal API tokens remain active.';
                setPasswordNotice(`Password updated. ${sessionSummary} ${tokenSummary}`);
              }}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}

      {commandPaletteOpen && (
        <DialogErrorBoundary
          title="Unable to open Command Palette"
          chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
          description="Something went wrong while opening this dialog. Your current screen and session are still intact."
          dismissLabel="Close"
          returnFocusRef={
            commandPaletteOrigin === 'header'
              ? headerSearchButtonRef
              : commandPaletteOrigin === 'desktop'
                ? desktopSearchButtonRef
                : commandPaletteShortcutTriggerRef
          }
          onReset={() => {
            GlobalCommandPalette.reset();
          }}
          onDismiss={closeCommandPalette}
        >
          <Suspense fallback={null}>
            <GlobalCommandPalette
              key={workspaceVersion}
              open={true}
              onClose={closeCommandPalette}
              onNavigate={handleCommandPaletteNavigate}
              activeScreen={activeScreen}
              permissions={user.permissions}
              returnFocusRef={
                commandPaletteOrigin === 'header'
                  ? headerSearchButtonRef
                  : commandPaletteOrigin === 'desktop'
                    ? desktopSearchButtonRef
                    : commandPaletteShortcutTriggerRef
              }
              restoreFocusRef={commandPaletteRestoreFocusRef}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}

      <RealtimeToastStack onNavigate={handleRouteNavigate} />
    </div>
  );
}
