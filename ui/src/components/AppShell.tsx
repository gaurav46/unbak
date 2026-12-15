import {
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Database,
  FileCheck2,
  FolderTree,
  KeyRound,
  Lock,
  LogOut,
  PlayCircle,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  UserCog,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { useSchemaChanges } from '../api/hooks';
import { ChangePasswordDialog } from './ChangePasswordDialog';
import { RealtimeHeaderControls, RealtimeToastStack } from './RealtimeNotifications';
import { ThemeSwitcher } from './ThemeSwitcher';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';
import { isModifiedClick, serializeRoute, type AppRoute } from '../lib/router';

export type ScreenId =
  | 'connections'
  | 'catalog'
  | 'classifications'
  | 'policies'
  | 'approvals'
  | 'pipelines'
  | 'keys'
  | 'users'
  | 'security'
  | 'account';

export interface ScreenMeta {
  id: ScreenId;
  label: string;
  description: string;
}

const ACCOUNT_SCREEN_META: ScreenMeta = {
  id: 'account',
  label: 'Account Settings',
  description: 'Personal profile and ML-DSA-65 API tokens for workers and automation',
};

export function getScreenMeta(screen: ScreenId): ScreenMeta {
  if (screen === 'account') return ACCOUNT_SCREEN_META;
  return NAV_ITEMS.find((item) => item.id === screen) ?? NAV_ITEMS[0]!;
}

interface NavItem {
  id: ScreenId;
  label: string;
  /** Shown under the icon in the navigation rail; must be contained in `label` (label-in-name). */
  shortLabel: string;
  description: string;
  icon: typeof Database;
}

const NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'connections',
    label: 'Connections & Snapshots',
    shortLabel: 'Connections',
    description: 'Backup sources, target sinks, and discovered snapshots',
    icon: Database,
  },
  {
    id: 'catalog',
    label: 'Catalog Explorer',
    shortLabel: 'Catalog',
    description: 'Browse schemas, tables, and column classifications',
    icon: FolderTree,
  },
  {
    id: 'classifications',
    label: 'Classification Queue',
    shortLabel: 'Classification',
    description: 'Detector evidence, review decisions, and audited unmask',
    icon: CheckSquare,
  },
  {
    id: 'policies',
    label: 'Policy Editor',
    shortLabel: 'Policy',
    description: 'Deny-by-default allow-list, entity bindings, and row rules',
    icon: SlidersHorizontal,
  },
  {
    id: 'approvals',
    label: 'Approvals (Four-Eyes)',
    shortLabel: 'Approvals',
    description: 'Policy version diffs and enforced dual-control sign-off',
    icon: FileCheck2,
  },
  {
    id: 'pipelines',
    label: 'Pipelines & Runs',
    shortLabel: 'Pipelines',
    description: 'Dry-run plan, run progress, compliance reports, and lineage',
    icon: PlayCircle,
  },
  {
    id: 'keys',
    label: 'Keys & Secrets',
    shortLabel: 'Keys',
    description: 'Envelope-encrypted tokenization keys and connector credentials',
    icon: KeyRound,
  },
  {
    id: 'users',
    label: 'Users & Access',
    shortLabel: 'Access',
    description: 'Users, custom roles, and granular permissions',
    icon: UserCog,
  },
  {
    id: 'security',
    label: 'Security & Audit',
    shortLabel: 'Security',
    description: 'Post-quantum cryptography posture, key rotation, and ML-DSA-65 audit verifier',
    icon: ShieldCheck,
  },
] as const;

export interface NavigateOptions {
  replace?: boolean;
  onComplete?: () => void;
}

interface AppShellProps {
  activeScreen: ScreenId;
  onSelectScreen: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute, options?: NavigateOptions) => boolean | void;
  hrefForScreen?: (screen: ScreenId) => string;
  changePasswordOpen?: boolean;
  onChangePasswordOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

export function AppShell({
  activeScreen,
  onSelectScreen,
  onNavigate,
  hrefForScreen,
  changePasswordOpen: controlledChangePasswordOpen,
  onChangePasswordOpenChange,
  children,
}: AppShellProps) {
  const handleRouteNavigate = (route: AppRoute, options?: NavigateOptions): boolean | void => {
    if (onNavigate) return onNavigate(route, options);
    onSelectScreen(route.screen);
    options?.onComplete?.();
    return true;
  };
  const user = useCurrentUser();
  const { logout, hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const unresolvedDriftQuery = useSchemaChanges({
    status: 'unresolved',
    enabled: canReadCatalog,
  });
  const unresolvedDriftCount = unresolvedDriftQuery.data?.length ?? 0;
  const mainRef = useRef<HTMLElement | null>(null);
  const activeNav = getScreenMeta(activeScreen);
  const accountHref = hrefForScreen
    ? hrefForScreen('account')
    : serializeRoute({ screen: 'account', params: {} });
  const headerRef = useRef<HTMLElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const [navScrollState, setNavScrollState] = useState({
    canScrollLeft: false,
    canScrollRight: false,
  });

  const [desktopMenuOpen, setDesktopMenuOpen] = useState(false);
  const desktopMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const desktopMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const desktopMenuPanelRef = useRef<HTMLDivElement | null>(null);
  const desktopFocusTargetRef = useRef<'first' | 'last'>('first');

  const getDesktopMenuItems = useCallback((): HTMLElement[] => {
    const menu = desktopMenuPanelRef.current;
    if (!menu) return [];
    return Array.from(
      menu.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
      ),
    );
  }, []);

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const mobileMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const mobileMenuPanelRef = useRef<HTMLDivElement | null>(null);

  const [internalChangePasswordOpen, setInternalChangePasswordOpen] = useState(false);
  const changePasswordOpen = controlledChangePasswordOpen ?? internalChangePasswordOpen;
  const setChangePasswordOpen = useCallback(
    (open: boolean) => {
      if (onChangePasswordOpenChange) {
        onChangePasswordOpenChange(open);
      } else {
        setInternalChangePasswordOpen(open);
      }
    },
    [onChangePasswordOpenChange],
  );
  const [passwordNotice, setPasswordNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!passwordNotice) return;
    const timer = setTimeout(() => setPasswordNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [passwordNotice]);

  useEffect(() => {
    if (!desktopMenuOpen) return;

    const items = getDesktopMenuItems();
    if (items.length > 0) {
      const target = desktopFocusTargetRef.current === 'last' ? items[items.length - 1] : items[0];
      target?.focus();
    } else {
      desktopMenuPanelRef.current?.focus();
    }

    const handlePointerDown = (ev: globalThis.MouseEvent) => {
      if (
        desktopMenuContainerRef.current &&
        !desktopMenuContainerRef.current.contains(ev.target as Node)
      ) {
        setDesktopMenuOpen(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setDesktopMenuOpen(false);
        desktopMenuButtonRef.current?.focus();
      }
    };
    const handleFocusIn = (ev: FocusEvent) => {
      const target = ev.target;
      if (!(target instanceof Node)) return;
      if (desktopMenuContainerRef.current && !desktopMenuContainerRef.current.contains(target)) {
        setDesktopMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('focusin', handleFocusIn);
    };
  }, [desktopMenuOpen, getDesktopMenuItems]);

  const handleDesktopTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      desktopFocusTargetRef.current = 'first';
      if (desktopMenuOpen) {
        getDesktopMenuItems()[0]?.focus();
      } else {
        setDesktopMenuOpen(true);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      desktopFocusTargetRef.current = 'last';
      if (desktopMenuOpen) {
        const items = getDesktopMenuItems();
        items[items.length - 1]?.focus();
      } else {
        setDesktopMenuOpen(true);
      }
    } else if (event.key === 'Escape' && desktopMenuOpen) {
      event.preventDefault();
      setDesktopMenuOpen(false);
    }
  };

  const handleDesktopMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDesktopMenuOpen(false);
      desktopMenuButtonRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setDesktopMenuOpen(false);
      return;
    }

    const items = getDesktopMenuItems();
    if (items.length === 0) return;
    const currentIndex = items.findIndex((item) => item === document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = items[(currentIndex + 1 + items.length) % items.length];
      next?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = currentIndex <= 0 ? items[items.length - 1] : items[currentIndex - 1];
      prev?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const updateNavScrollCue = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const canScrollLeft = nav.scrollLeft > 1;
    const canScrollRight = nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1;
    setNavScrollState((prev) =>
      prev.canScrollLeft === canScrollLeft && prev.canScrollRight === canScrollRight
        ? prev
        : { canScrollLeft, canScrollRight },
    );
  }, []);

  const scrollNavBy = useCallback(
    (delta: number) => {
      const nav = navRef.current;
      if (!nav) return;
      if (typeof nav.scrollBy === 'function') {
        nav.scrollBy({ left: delta, behavior: 'smooth' });
      } else {
        nav.scrollLeft += delta;
      }
      updateNavScrollCue();
    },
    [updateNavScrollCue],
  );

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;

    const rafId = window.requestAnimationFrame(updateNavScrollCue);
    nav.addEventListener('scroll', updateNavScrollCue, { passive: true });
    window.addEventListener('resize', updateNavScrollCue);

    return () => {
      window.cancelAnimationFrame(rafId);
      nav.removeEventListener('scroll', updateNavScrollCue);
      window.removeEventListener('resize', updateNavScrollCue);
    };
  }, [updateNavScrollCue]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    mobileMenuPanelRef.current?.focus();

    const handlePointerDown = (ev: globalThis.MouseEvent) => {
      if (
        mobileMenuContainerRef.current &&
        !mobileMenuContainerRef.current.contains(ev.target as Node)
      ) {
        setMobileMenuOpen(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setMobileMenuOpen(false);
        mobileMenuButtonRef.current?.focus();
      }
    };
    const handleFocusIn = (ev: FocusEvent) => {
      const target = ev.target;
      if (!(target instanceof Node)) return;
      if (
        mobileMenuPanelRef.current &&
        !mobileMenuPanelRef.current.contains(target) &&
        !mobileMenuButtonRef.current?.contains(target)
      ) {
        setMobileMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('focusin', handleFocusIn);
    };
  }, [mobileMenuOpen]);

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;

    const nav = navRef.current;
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
            updateNavScrollCue();
          })
        : null;
    observer?.observe(header);
    if (nav) observer?.observe(nav);
    window.addEventListener('resize', updateHeaderOffset);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateHeaderOffset);
      root.style.removeProperty('--app-header-offset');
    };
  }, [updateNavScrollCue]);

  return (
    <div className="min-h-screen bg-surface text-on-surface flex flex-col lg:flex-row">
      <a
        href="#main-content"
        onClick={() => mainRef.current?.focus()}
        className="sr-only print:hidden focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-on-primary"
      >
        Skip to main content
      </a>

      {/* Material 3 navigation rail (a scrolling bar on narrow screens). */}
      <div className="w-full lg:w-24 lg:shrink-0 bg-surface-container-low border-b lg:border-b-0 lg:border-r border-slate-200 print:hidden">
        <div className="flex lg:flex-col items-center gap-2 lg:gap-4 px-3 py-2 lg:px-0 lg:py-4 lg:sticky lg:top-0 lg:h-screen lg:overflow-y-auto">
          <div
            className="flex shrink-0 flex-col items-center gap-1 px-1 lg:px-2"
            title="unbak governance console"
          >
            <div className="flex h-10 w-10 lg:h-11 lg:w-11 items-center justify-center rounded-2xl bg-primary-container text-on-primary-container">
              <Shield className="h-5 w-5 lg:h-6 lg:w-6" aria-hidden="true" />
            </div>
            <div className="hidden lg:block text-xs font-bold tracking-tight">unbak</div>
          </div>

          <div
            data-testid="primary-nav-scroll-wrapper"
            data-can-scroll-left={String(navScrollState.canScrollLeft)}
            data-can-scroll-right={String(navScrollState.canScrollRight)}
            className="relative flex min-w-0 flex-1 lg:flex-none lg:w-full lg:flex-col"
          >
            {navScrollState.canScrollLeft && (
              <div className="lg:hidden pointer-events-none absolute inset-y-0 left-0 z-10 flex items-center pl-0.5 pr-5 bg-gradient-to-r from-surface-container-low via-surface-container-low/95 to-transparent">
                <button
                  type="button"
                  aria-label="Scroll navigation left"
                  onClick={() => scrollNavBy(-160)}
                  className="pointer-events-auto flex h-7 w-7 items-center justify-center rounded-full border border-outline bg-white text-on-surface-variant hover:bg-surface-container transition-colors"
                >
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            <nav
              ref={navRef}
              aria-label="Primary navigation"
              className="flex lg:flex-col min-w-0 flex-1 lg:flex-none gap-1 lg:gap-2 overflow-x-auto overscroll-x-contain scroll-px-10 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const isActive = item.id === activeScreen;
                const href = hrefForScreen
                  ? hrefForScreen(item.id)
                  : serializeRoute({ screen: item.id, params: {} });
                const showDriftBadge = item.id === 'catalog' && unresolvedDriftCount > 0;
                const badgeCount = unresolvedDriftCount > 99 ? '99+' : String(unresolvedDriftCount);
                return (
                  <a
                    key={item.id}
                    href={href}
                    aria-current={isActive ? 'page' : undefined}
                    aria-label={
                      showDriftBadge
                        ? `${item.label} (${unresolvedDriftCount} unresolved schema changes)`
                        : item.label
                    }
                    title={item.label}
                    onClick={(event) => {
                      if (isModifiedClick(event)) return;
                      event.preventDefault();
                      onSelectScreen(item.id);
                    }}
                    className={`group flex w-[76px] sm:w-20 lg:w-full shrink-0 flex-col items-center justify-center gap-1 rounded-xl min-h-11 py-1 lg:min-h-0 lg:py-0.5 text-center text-[11px] leading-tight transition-colors ${
                      isActive
                        ? 'font-bold text-on-surface'
                        : 'font-medium text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    <span
                      className={`relative flex h-8 w-14 items-center justify-center rounded-full transition-colors ${
                        isActive
                          ? 'bg-secondary-container text-on-secondary-container'
                          : 'group-hover:bg-surface-container-high'
                      }`}
                    >
                      <Icon className="h-5 w-5" aria-hidden="true" />
                      {showDriftBadge && (
                        <span
                          data-testid="catalog-drift-badge"
                          aria-hidden="true"
                          className="absolute -top-1 right-1.5 inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-rose-700 px-1 text-[10px] font-bold leading-none text-white ring-2 ring-surface-container-low"
                        >
                          {badgeCount}
                        </span>
                      )}
                    </span>
                    {item.shortLabel}
                  </a>
                );
              })}
            </nav>

            {navScrollState.canScrollRight && (
              <div className="lg:hidden pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center pl-5 pr-0.5 bg-gradient-to-l from-surface-container-low via-surface-container-low/95 to-transparent">
                <button
                  type="button"
                  aria-label="Scroll navigation right"
                  onClick={() => scrollNavBy(160)}
                  className="pointer-events-auto flex h-7 w-7 items-center justify-center rounded-full border border-outline bg-white text-on-surface-variant hover:bg-surface-container transition-colors"
                >
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>

          <div
            className="mt-auto hidden lg:flex flex-col items-center gap-1 px-2 text-center text-[10px] leading-tight text-on-surface-variant"
            title="Deny-by-default is active: server-enforced RBAC and four-eyes approval"
          >
            <Lock className="h-4 w-4" aria-hidden="true" />
            Deny-by-default
          </div>
        </div>
      </div>

      <div className="flex-1 flex flex-col min-w-0">
        <header
          ref={headerRef}
          className="sm:sticky sm:top-0 z-20 bg-surface/95 backdrop-blur border-b border-slate-200 px-3.5 py-2.5 sm:px-6 sm:py-3 print:hidden"
        >
          <div className="flex items-center justify-between gap-2 sm:flex-wrap sm:gap-4">
            <div className="min-w-0 flex-1 sm:flex-initial">
              <h1 className="text-base sm:text-[22px] leading-6 sm:leading-7 font-semibold sm:font-medium text-on-surface truncate">
                {activeNav.label}
              </h1>
              <p className="hidden sm:block text-sm text-on-surface-variant">
                {activeNav.description}
              </p>
            </div>

            <div className="flex shrink-0 sm:flex-wrap items-center gap-1.5 sm:gap-3">
              <RealtimeHeaderControls onNavigate={handleRouteNavigate} />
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
                      aria-controls="desktop-user-menu"
                      aria-label={`Account menu for ${user.username}`}
                      onClick={() => {
                        desktopFocusTargetRef.current = 'first';
                        setDesktopMenuOpen((open) => !open);
                      }}
                      onKeyDown={handleDesktopTriggerKeyDown}
                      className={`inline-flex items-center gap-2 rounded-full border pl-1 pr-2 py-1 text-sm text-on-surface transition-colors ${
                        activeScreen === 'account'
                          ? 'border-primary bg-indigo-50 ring-2 ring-indigo-100'
                          : 'border-transparent hover:bg-surface-container'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className="flex h-8 w-8 items-center justify-center rounded-full bg-sky-50 text-sky-800 text-xs font-bold uppercase"
                      >
                        {initials(user.username)}
                      </span>
                      <span className="font-medium">{user.username}</span>
                      <ChevronDown
                        className={`h-3.5 w-3.5 text-on-surface-variant transition-transform ${desktopMenuOpen ? 'rotate-180' : ''}`}
                        aria-hidden="true"
                      />
                    </button>

                    {desktopMenuOpen && (
                      <div
                        ref={desktopMenuPanelRef}
                        id="desktop-user-menu"
                        role="menu"
                        aria-label="Account menu"
                        tabIndex={-1}
                        onKeyDown={handleDesktopMenuKeyDown}
                        className="absolute right-0 top-full mt-2 z-40 w-56 rounded-xl border border-outline bg-white shadow-lg p-1.5 space-y-0.5 focus:outline-none focus-visible:outline-2 focus-visible:outline-solid"
                      >
                        <a
                          href={accountHref}
                          role="menuitem"
                          aria-current={activeScreen === 'account' ? 'page' : undefined}
                          onClick={(event) => {
                            if (isModifiedClick(event)) return;
                            event.preventDefault();
                            setDesktopMenuOpen(false);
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
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setDesktopMenuOpen(false);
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
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setDesktopMenuOpen(false);
                            logout();
                          }}
                          className="w-full inline-flex h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-semibold text-primary hover:bg-indigo-50 whitespace-nowrap"
                        >
                          <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                          Sign out
                        </button>
                      </div>
                    )}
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
                  <button
                    type="button"
                    onClick={logout}
                    className="inline-flex h-10 sm:h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-primary hover:bg-indigo-50 whitespace-nowrap"
                  >
                    <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                    Sign out
                  </button>
                </div>

                <button
                  ref={mobileMenuButtonRef}
                  type="button"
                  aria-expanded={mobileMenuOpen}
                  aria-haspopup="dialog"
                  aria-controls="mobile-user-menu"
                  aria-label={`Account and theme menu for ${user.username}`}
                  onClick={() => setMobileMenuOpen((open) => !open)}
                  className="sm:hidden inline-flex h-9 items-center gap-1 rounded-full border border-outline bg-surface-container-low pl-1 pr-2 text-xs font-semibold text-on-surface hover:bg-surface-container transition-colors"
                >
                  <span
                    aria-hidden="true"
                    className="flex h-7 w-7 items-center justify-center rounded-full bg-sky-50 text-sky-800 text-[11px] font-bold uppercase"
                  >
                    {initials(user.username)}
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 text-on-surface-variant" aria-hidden="true" />
                </button>

                {mobileMenuOpen && (
                  <div
                    ref={mobileMenuPanelRef}
                    id="mobile-user-menu"
                    role="dialog"
                    aria-label="Account and theme menu"
                    tabIndex={-1}
                    className="sm:hidden absolute right-0 top-full mt-2 z-40 w-64 max-w-[calc(100vw-1.75rem)] rounded-xl border border-outline bg-white shadow-lg p-3 space-y-3 focus:outline-none focus-visible:outline-2 focus-visible:outline-solid"
                  >
                    <div className="space-y-2 border-b border-slate-200 pb-2.5">
                      <div className="flex items-center gap-2 text-sm text-on-surface">
                        <span
                          aria-hidden="true"
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-sky-50 text-sky-800 text-xs font-bold uppercase"
                        >
                          {initials(user.username)}
                        </span>
                        <span className="font-medium truncate">{user.username}</span>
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
                    </div>

                    <div className="border-b border-slate-200 pb-2.5">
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
                        <KeyRound className="h-4 w-4 text-primary" aria-hidden="true" />
                        Account &amp; API Tokens
                      </a>
                    </div>

                    <div className="space-y-1.5 border-b border-slate-200 pb-2.5">
                      <p className="text-[11px] font-medium text-on-surface-variant">Theme</p>
                      <ThemeSwitcher />
                    </div>

                    <div className="space-y-1">
                      <button
                        type="button"
                        onClick={() => {
                          setMobileMenuOpen(false);
                          setChangePasswordOpen(true);
                        }}
                        className="w-full inline-flex h-10 items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-on-surface hover:bg-surface-container whitespace-nowrap"
                      >
                        <KeyRound className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />
                        Change password
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMobileMenuOpen(false);
                          logout();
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
          className="flex-1 p-4 sm:p-6 2xl:px-8 max-w-7xl 2xl:max-w-[1600px] min-[2400px]:max-w-[2000px] w-full mx-auto focus:outline-none focus-visible:outline-2 focus-visible:outline-solid"
        >
          {passwordNotice && (
            <div
              role="status"
              className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900"
            >
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                <span>{passwordNotice}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setPasswordNotice(null)}
                className="p-1 rounded-md text-emerald-700 hover:bg-emerald-100"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
          {children}
        </main>
      </div>

      <ChangePasswordDialog
        open={changePasswordOpen}
        onClose={() => setChangePasswordOpen(false)}
        onSuccess={(revokedSessions) => {
          const otherCount = Math.max(0, revokedSessions - 1);
          setPasswordNotice(
            otherCount > 0
              ? `Password updated. ${otherCount} other active session${otherCount === 1 ? '' : 's'} signed out.`
              : 'Password updated. Your current session remains active.',
          );
        }}
      />

      <RealtimeToastStack onNavigate={handleRouteNavigate} />
    </div>
  );
}

/** Up to two letters from a username such as `alex.steward` (display only). */
function initials(username: string): string {
  const parts = username.split(/[^A-Za-z0-9]+/).filter(Boolean);
  return parts
    .slice(0, 2)
    .map((part) => part[0])
    .join('');
}
