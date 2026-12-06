import {
  CheckSquare,
  Database,
  FileCheck2,
  FolderTree,
  PlayCircle,
  Shield,
  SlidersHorizontal,
  UserCheck,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { ALL_ROLES, useSession } from '../context/SessionContext';
import type { Role } from '../api/types';

export type ScreenId =
  'connections' | 'catalog' | 'classifications' | 'policies' | 'approvals' | 'pipelines';

export interface NavItem {
  id: ScreenId;
  label: string;
  shortLabel: string;
  description: string;
  icon: typeof Database;
}

export const NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'connections',
    label: 'Connections & Snapshots',
    shortLabel: 'Connections',
    description: 'Backup sources, target sinks, and full + diff chains',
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
    shortLabel: 'Classifications',
    description: 'Detector evidence, bulk review, and audited unmask',
    icon: CheckSquare,
  },
  {
    id: 'policies',
    label: 'Policy Editor',
    shortLabel: 'Policies',
    description: 'Deny-by-default rules, entity bindings, and masked preview',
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
    description: 'Dry-run plan, live worker progress, and compliance reports',
    icon: PlayCircle,
  },
] as const;

interface AppShellProps {
  activeScreen: ScreenId;
  onSelectScreen: (screen: ScreenId) => void;
  children: ReactNode;
}

export function AppShell({ activeScreen, onSelectScreen, children }: AppShellProps) {
  const { user, setRole } = useSession();
  const activeNav = NAV_ITEMS.find((item) => item.id === activeScreen) ?? NAV_ITEMS[0]!;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col lg:flex-row">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-indigo-600 focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to main content
      </a>

      <aside className="w-full lg:w-64 lg:shrink-0 bg-slate-950 text-slate-100 flex flex-col border-b lg:border-b-0 lg:border-r border-slate-800">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-300 ring-1 ring-indigo-400/30">
            <Shield className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <div className="text-base font-bold tracking-tight text-white">unbak</div>
            <div className="text-xs text-slate-400">Governance Console v1</div>
          </div>
        </div>

        <nav
          aria-label="Primary navigation"
          className="flex lg:flex-col gap-1 overflow-x-auto px-3 py-3"
        >
          {NAV_ITEMS.map((item, index) => {
            const Icon = item.icon;
            const isActive = item.id === activeScreen;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={isActive ? 'page' : undefined}
                onClick={() => onSelectScreen(item.id)}
                className={`flex items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm font-medium transition-colors whitespace-nowrap lg:whitespace-normal ${
                  isActive
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="flex-1">
                  <span className="mr-1.5 text-xs opacity-60">{index + 1}.</span>
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>

        <div className="mt-auto hidden lg:block border-t border-slate-800 px-4 py-3 text-xs text-slate-400">
          <div className="font-medium text-slate-300">Deny-by-Default Active</div>
          <div className="mt-0.5">
            Synthetic demo dataset · Server-enforced RBAC &amp; four-eyes
          </div>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        <header className="sticky top-0 z-20 bg-white/95 backdrop-blur border-b border-slate-200 px-6 py-3">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-lg font-semibold text-slate-900">{activeNav.label}</h1>
              <p className="text-xs text-slate-500">{activeNav.description}</p>
            </div>

            <div
              role="region"
              aria-label="Active role switcher"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5"
            >
              <div className="flex items-center gap-1.5 text-xs text-slate-600 pr-2 border-r border-slate-200">
                <UserCheck className="h-3.5 w-3.5 text-indigo-600" aria-hidden="true" />
                <span className="font-medium text-slate-800">{user.username}</span>
                <span className="sr-only">current role {user.role}</span>
              </div>

              <div
                className="flex flex-wrap items-center gap-1"
                role="group"
                aria-label="Switch demo role"
              >
                {ALL_ROLES.map((role: Role) => {
                  const selected = user.role === role;
                  return (
                    <button
                      key={role}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setRole(role)}
                      className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                        selected
                          ? 'bg-indigo-600 text-white shadow-xs'
                          : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {role}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </header>

        <main id="main-content" className="flex-1 p-6 max-w-7xl w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
