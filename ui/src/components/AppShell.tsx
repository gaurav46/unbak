import {
  CheckSquare,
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
} from 'lucide-react';
import { useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { RealtimeHeaderControls, RealtimeToastStack } from './RealtimeNotifications';
import { ThemeSwitcher } from './ThemeSwitcher';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';
import { serializeRoute, type AppRoute } from '../lib/router';

export type ScreenId =
  | 'connections'
  | 'catalog'
  | 'classifications'
  | 'policies'
  | 'approvals'
  | 'pipelines'
  | 'keys'
  | 'users'
  | 'security';

export interface NavItem {
  id: ScreenId;
  label: string;
  /** Shown under the icon in the navigation rail; must be contained in `label` (label-in-name). */
  shortLabel: string;
  description: string;
  icon: typeof Database;
}

export const NAV_ITEMS: readonly NavItem[] = [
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
    description: 'Schema/table tree and virtualized wide column grid',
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
  children: ReactNode;
}

function isModifiedClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

export function AppShell({
  activeScreen,
  onSelectScreen,
  onNavigate,
  hrefForScreen,
  children,
}: AppShellProps) {
  const handleRouteNavigate = (route: AppRoute, options?: NavigateOptions): boolean | void => {
    if (onNavigate) return onNavigate(route, options);
    onSelectScreen(route.screen);
    options?.onComplete?.();
    return true;
  };
  const user = useCurrentUser();
  const { logout } = useSession();
  const mainRef = useRef<HTMLElement | null>(null);
  const activeNav = NAV_ITEMS.find((item) => item.id === activeScreen) ?? NAV_ITEMS[0]!;
  const headerRef = useRef<HTMLElement | null>(null);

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
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateHeaderOffset) : null;
    observer?.observe(header);
    window.addEventListener('resize', updateHeaderOffset);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateHeaderOffset);
      root.style.removeProperty('--app-header-offset');
    };
  }, []);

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

          <nav
            aria-label="Primary navigation"
            className="flex lg:flex-col min-w-0 flex-1 lg:flex-none gap-1 lg:gap-2 overflow-x-auto overscroll-x-contain"
          >
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = item.id === activeScreen;
              const href = hrefForScreen
                ? hrefForScreen(item.id)
                : serializeRoute({ screen: item.id, params: {} });
              return (
                <a
                  key={item.id}
                  href={href}
                  aria-current={isActive ? 'page' : undefined}
                  aria-label={item.label}
                  title={item.label}
                  onClick={(event) => {
                    if (isModifiedClick(event)) return;
                    event.preventDefault();
                    onSelectScreen(item.id);
                  }}
                  className={`group flex w-[76px] sm:w-20 shrink-0 flex-col items-center justify-center gap-1 rounded-xl min-h-11 py-1 lg:min-h-0 lg:py-0.5 text-center text-[11px] leading-tight transition-colors ${
                    isActive
                      ? 'font-bold text-on-surface'
                      : 'font-medium text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  <span
                    className={`flex h-8 w-14 items-center justify-center rounded-full transition-colors ${
                      isActive
                        ? 'bg-secondary-container text-on-secondary-container'
                        : 'group-hover:bg-surface-container-high'
                    }`}
                  >
                    <Icon className="h-5 w-5" aria-hidden="true" />
                  </span>
                  {item.shortLabel}
                </a>
              );
            })}
          </nav>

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
          className="sm:sticky sm:top-0 z-20 bg-surface/95 backdrop-blur border-b border-slate-200 px-4 py-2.5 sm:px-6 sm:py-3 print:hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-4">
            <div className="min-w-0">
              <h1 className="text-lg sm:text-[22px] leading-6 sm:leading-7 font-medium text-on-surface">
                {activeNav.label}
              </h1>
              <p className="hidden sm:block text-sm text-on-surface-variant">
                {activeNav.description}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <RealtimeHeaderControls onNavigate={handleRouteNavigate} />
              <ThemeSwitcher />
              <div
                role="region"
                aria-label="Signed-in user"
                className="flex flex-wrap items-center gap-2"
              >
                <div className="flex items-center gap-2 text-sm text-on-surface">
                  <span
                    aria-hidden="true"
                    className="flex h-8 w-8 items-center justify-center rounded-full bg-sky-50 text-sky-800 text-xs font-bold uppercase"
                  >
                    {initials(user.username)}
                  </span>
                  <span className="font-medium">{user.username}</span>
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
            </div>
          </div>
        </header>

        <main
          ref={mainRef}
          id="main-content"
          tabIndex={-1}
          className="flex-1 p-4 sm:p-6 2xl:px-8 max-w-7xl 2xl:max-w-[1600px] min-[2400px]:max-w-[2000px] w-full mx-auto focus:outline-none focus-visible:outline-2 focus-visible:outline-solid"
        >
          {children}
        </main>
      </div>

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
