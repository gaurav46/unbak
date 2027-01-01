import { Check, ChevronsUpDown, CircleExclamationPoint, Plus } from 'lucide-react';
import { useId, useState } from 'react';
import { errorMessage } from '../api/client';
import { useWorkspaces } from '../api/shellHooks';
import type { WorkspaceSummary } from '../api/types';
import { OutlinedButton } from './FormControls';
import { formatRoleLabel, useCurrentUser, useSession } from '../context/SessionContext';
import type { RequestWorkspaceSwitch } from '../lib/dirtyGuard';
import { useMenuButton } from '../lib/useMenuButton';

export interface WorkspaceSwitcherProps {
  /** Called when the user selects "Manage workspaces" or "+ New workspace". */
  onManageWorkspaces: (options?: { openCreate?: boolean }) => void;
  /** Optional callback after a workspace switch completes (e.g. close mobile nav drawer). */
  onWorkspaceSwitched?: () => void;
  /** Guarded workspace switch callback routed through the shell dirty guard. */
  onRequestWorkspaceSwitch?: RequestWorkspaceSwitch;
}

function formatResourceCounts(ws: WorkspaceSummary): string {
  const pipelines = `${ws.pipeline_count} ${ws.pipeline_count === 1 ? 'pipeline' : 'pipelines'}`;
  const connections = `${ws.connection_count} ${ws.connection_count === 1 ? 'connection' : 'connections'}`;
  return `${pipelines} · ${connections}`;
}

export function WorkspaceSwitcher({
  onManageWorkspaces,
  onWorkspaceSwitched,
  onRequestWorkspaceSwitch,
}: WorkspaceSwitcherProps) {
  const user = useCurrentUser();
  const {
    activeWorkspaceId,
    isSwitchingWorkspace,
    switchWorkspace,
    isPlatformAdmin,
    workspaceAccessRevoked,
  } = useSession();
  const workspacesQuery = useWorkspaces({ enabled: Boolean(user) });
  const {
    open,
    close,
    containerRef,
    triggerRef,
    setTriggerRef,
    menuRef,
    handleTriggerClick,
    handleTriggerKeyDown,
    handleMenuKeyDown,
  } = useMenuButton();
  const [switchError, setSwitchError] = useState<string | null>(null);
  const menuId = useId();

  const workspaces = workspacesQuery.data ?? [];
  const explicitActiveId = activeWorkspaceId ?? user.active_workspace_id ?? null;
  const activeWorkspace = workspaceAccessRevoked
    ? null
    : explicitActiveId
      ? (workspaces.find((ws) => ws.id === explicitActiveId) ?? null)
      : (workspaces.find((ws) => ws.slug === 'default') ?? null);
  const effectiveActiveId = explicitActiveId ?? activeWorkspace?.id ?? null;
  const isWorkspacesError = workspacesQuery.isError;
  const isWorkspacesLoading = workspacesQuery.isLoading;
  const hasNoAccessibleWorkspaces =
    !isWorkspacesError && !isWorkspacesLoading && !isSwitchingWorkspace && workspaces.length === 0;
  const isWorkspaceUnavailable =
    isWorkspacesError || (!isWorkspacesLoading && !isSwitchingWorkspace && !activeWorkspace);
  const displayName = hasNoAccessibleWorkspaces
    ? 'No workspace access'
    : isWorkspaceUnavailable
      ? 'Workspace unavailable'
      : activeWorkspace
        ? activeWorkspace.display_name
        : isSwitchingWorkspace
          ? 'Switching workspace…'
          : 'Loading workspaces…';
  const primaryRoleLabel = formatRoleLabel(
    activeWorkspace?.primary_role ?? user.roles[0] ?? 'viewer',
  );
  const subtitleText = isSwitchingWorkspace
    ? 'Switching…'
    : isWorkspacesError
      ? 'Unable to load workspaces'
      : hasNoAccessibleWorkspaces
        ? 'Contact an administrator'
        : isWorkspaceUnavailable
          ? 'Select an active workspace'
          : isWorkspacesLoading
            ? 'Loading…'
            : primaryRoleLabel;

  const handleSelectWorkspace = async (workspace: WorkspaceSummary) => {
    if (isSwitchingWorkspace) return;
    setSwitchError(null);
    if (workspace.id === effectiveActiveId) {
      close();
      triggerRef.current?.focus();
      return;
    }
    try {
      const switched = onRequestWorkspaceSwitch
        ? await onRequestWorkspaceSwitch(workspace.id)
        : (await switchWorkspace(workspace.id), true);
      if (!switched) {
        close();
        return;
      }
      const active = document.activeElement;
      const shouldRestoreFocus =
        !active || active === document.body || (containerRef.current?.contains(active) ?? false);
      close();
      if (onWorkspaceSwitched) {
        onWorkspaceSwitched();
      } else if (shouldRestoreFocus) {
        triggerRef.current?.focus();
      }
    } catch (err) {
      setSwitchError(errorMessage(err, 'Failed to switch workspace.'));
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={setTriggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-disabled={isSwitchingWorkspace || undefined}
        onClick={() => {
          if (isSwitchingWorkspace) return;
          setSwitchError(null);
          handleTriggerClick();
        }}
        onKeyDown={handleTriggerKeyDown}
        className="flex w-full items-center justify-between gap-2 rounded-lg border border-outline bg-white px-3 py-2 text-left transition-colors hover:border-slate-500 hover:bg-slate-50/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 aria-disabled:opacity-60"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            {isWorkspaceUnavailable && (
              <CircleExclamationPoint
                className="h-3.5 w-3.5 shrink-0 text-rose-600"
                aria-hidden="true"
              />
            )}
            <p
              className={`truncate text-[13px] font-semibold leading-tight ${
                isWorkspaceUnavailable ? 'text-rose-800' : 'text-slate-900'
              }`}
            >
              {displayName}
            </p>
          </div>{' '}
          <p className="mt-0.5 truncate text-[11px] font-medium leading-tight text-slate-500">
            {subtitleText}
          </p>
          <span className="sr-only">, switch workspace</span>
        </div>
        <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
      </button>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          tabIndex={-1}
          aria-label="Workspaces"
          onKeyDown={handleMenuKeyDown}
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
            {isWorkspacesError ? (
              <div className="mx-1.5 mb-1.5 rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-800">
                <p role="alert" className="leading-snug">
                  Unable to load workspaces. Check your connection and try again.
                </p>
                <OutlinedButton
                  role="menuitem"
                  tone="danger"
                  size="sm"
                  className="mt-2"
                  pending={workspacesQuery.isFetching}
                  pendingAriaLabel="Retrying workspace load…"
                  onClick={() => void workspacesQuery.refetch()}
                >
                  {workspacesQuery.isFetching ? 'Retrying…' : 'Retry'}
                </OutlinedButton>
              </div>
            ) : workspaces.length === 0 ? (
              isWorkspacesLoading ? (
                <p className="px-2.5 py-2 text-xs text-slate-500">Loading workspaces…</p>
              ) : (
                <div className="mx-1.5 mb-1.5 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-700">
                  <p className="font-medium text-slate-900">No workspaces available</p>
                  <p className="mt-1 leading-snug text-slate-600">
                    You do not have access to any active workspaces. Contact a platform
                    administrator to request access.
                  </p>
                </div>
              )
            ) : (
              <>
                {isWorkspaceUnavailable && (
                  <p className="mx-1.5 mb-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs leading-snug text-amber-900">
                    Your previous workspace is unavailable. Select another workspace below to
                    continue.
                  </p>
                )}
                {workspaces.map((ws) => {
                  const isActive = ws.id === effectiveActiveId;
                  const roleLabel = formatRoleLabel(ws.primary_role);
                  return (
                    <button
                      key={ws.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isActive}
                      aria-disabled={isSwitchingWorkspace || undefined}
                      onClick={() => void handleSelectWorkspace(ws)}
                      className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-emerald-700 aria-disabled:opacity-60 ${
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
                })}
              </>
            )}
          </div>

          {isPlatformAdmin && (
            <div className="mt-1.5 border-t border-slate-200/80 pt-1.5">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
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
                  close();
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
