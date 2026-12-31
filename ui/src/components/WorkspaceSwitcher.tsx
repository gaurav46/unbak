import { Check, ChevronsUpDown, Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { errorMessage } from '../api/client';
import { useWorkspaces } from '../api/shellHooks';
import type { WorkspaceSummary } from '../api/types';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';

export interface WorkspaceSwitcherProps {
  /** Called when the user selects "Manage workspaces" or "+ New workspace". */
  onManageWorkspaces: (options?: { openCreate?: boolean }) => void;
  /** Optional callback after a workspace switch completes (e.g. close mobile nav drawer). */
  onWorkspaceSwitched?: () => void;
}

function formatResourceCounts(ws: WorkspaceSummary): string {
  const pipelines = `${ws.pipeline_count} ${ws.pipeline_count === 1 ? 'pipeline' : 'pipelines'}`;
  const connections = `${ws.connection_count} ${ws.connection_count === 1 ? 'connection' : 'connections'}`;
  return `${pipelines} · ${connections}`;
}

export function WorkspaceSwitcher({
  onManageWorkspaces,
  onWorkspaceSwitched,
}: WorkspaceSwitcherProps) {
  const user = useCurrentUser();
  const { activeWorkspaceId, isSwitchingWorkspace, switchWorkspace, hasAnyRole } = useSession();
  const workspacesQuery = useWorkspaces({ enabled: Boolean(user) });
  const [open, setOpen] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();

  const workspaces = workspacesQuery.data ?? [];
  const effectiveActiveId =
    activeWorkspaceId ?? user.active_workspace_id ?? workspaces[0]?.id ?? null;
  const activeWorkspace =
    workspaces.find((ws) => ws.id === effectiveActiveId) ?? workspaces[0] ?? null;
  const displayName = activeWorkspace?.display_name ?? 'Default Workspace';
  const primaryRoleLabel = formatRoleLabel(
    activeWorkspace?.primary_role ?? user.roles[0] ?? 'viewer',
  );
  const isPlatformAdmin = Boolean(user.is_platform_admin || hasAnyRole('admin'));

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const handleSelectWorkspace = async (workspace: WorkspaceSummary) => {
    setSwitchError(null);
    if (workspace.id === effectiveActiveId) {
      setOpen(false);
      return;
    }
    try {
      await switchWorkspace(workspace.id);
      setOpen(false);
      onWorkspaceSwitched?.();
    } catch (err) {
      setSwitchError(errorMessage(err, 'Failed to switch workspace.'));
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${displayName} ${isSwitchingWorkspace ? 'Switching…' : primaryRoleLabel}, switch workspace`}
        disabled={isSwitchingWorkspace}
        onClick={() => {
          setSwitchError(null);
          setOpen((prev) => !prev);
        }}
        className="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-white px-3 py-2 text-left transition-colors hover:border-slate-300 hover:bg-slate-50/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 disabled:opacity-60"
      >
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold leading-tight text-slate-900">
            {displayName}
          </p>
          <p className="mt-0.5 truncate text-[11px] font-medium leading-tight text-slate-500">
            {isSwitchingWorkspace ? 'Switching…' : primaryRoleLabel}
          </p>
        </div>
        <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="Workspaces"
          className="absolute left-0 top-full z-50 mt-1.5 w-64 rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg ring-1 ring-slate-900/5"
        >
          <p className="px-2.5 py-1.5 text-[11px] font-medium text-slate-500">Workspaces</p>

          {switchError && (
            <p
              role="alert"
              className="mx-1.5 mb-1.5 rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-xs text-rose-700"
            >
              {switchError}
            </p>
          )}

          <div className="max-h-64 space-y-0.5 overflow-y-auto">
            {workspaces.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-slate-500">
                {workspacesQuery.isLoading ? 'Loading workspaces…' : 'No workspaces available'}
              </p>
            ) : (
              workspaces.map((ws) => {
                const isActive = ws.id === effectiveActiveId;
                const roleLabel = formatRoleLabel(ws.primary_role);
                return (
                  <button
                    key={ws.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isActive}
                    disabled={isSwitchingWorkspace}
                    onClick={() => void handleSelectWorkspace(ws)}
                    className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-emerald-700 ${
                      isActive
                        ? 'bg-emerald-50/90 text-emerald-900'
                        : 'text-slate-900 hover:bg-slate-50'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`truncate text-[13px] font-semibold leading-tight ${
                            isActive ? 'text-emerald-800' : 'text-slate-900'
                          }`}
                        >
                          {ws.display_name}
                        </span>
                        <span className="inline-flex shrink-0 items-center rounded border border-slate-200/90 bg-white px-1.5 py-0.5 text-[10px] font-medium leading-none text-slate-600">
                          {roleLabel}
                        </span>
                      </div>
                      <p className="mt-1 truncate text-[11px] leading-tight text-slate-500">
                        {formatResourceCounts(ws)}
                      </p>
                    </div>
                    {isActive && (
                      <Check
                        className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })
            )}
          </div>

          {isPlatformAdmin && (
            <div className="mt-1.5 border-t border-slate-200/80 pt-1.5">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onManageWorkspaces({ openCreate: true });
                }}
                className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-medium text-emerald-800 transition-colors hover:bg-emerald-50/70 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-emerald-700"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>New workspace</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onManageWorkspaces();
                }}
                className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-[13px] font-medium text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-emerald-700"
              >
                Manage workspaces
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
