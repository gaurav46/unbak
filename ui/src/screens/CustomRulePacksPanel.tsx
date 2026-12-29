import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CircleExclamationPoint,
  LoaderCircle,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import {
  useClassificationRulePacks,
  useCreateClassificationRulePack,
  useDeleteClassificationRulePack,
  useUpdateClassificationRulePack,
} from '../api/hooks';
import type { ClassificationRulePackRecord, Connection } from '../api/types';
import { AsyncSection } from '../components/AsyncSection';
import { DialogErrorBoundary } from '../components/DialogErrorBoundary';
import { EmptyState } from '../components/EmptyState';
import { ActionButton, Heading, OutlinedButton, Switch } from '../components/FormControls';
import { LazyModalLoadingFallback } from '../components/LazyModalLoadingFallback';
import { LiveStatusRegion, type LiveStatusTone } from '../components/LiveStatusRegion';
import type { RulePackFormSubmission } from '../components/RulePackEditorDrawer';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { lazyWithRetry } from '../lib/lazyWithRetry';
import { formatClassificationLabel } from '../lib/presentation';
import { restoreFocusOrFallback } from '../lib/useDismissFocusRestore';

const RulePackEditorDrawer = lazyWithRetry(
  () =>
    import('../components/RulePackEditorDrawer').then((m) => ({
      default: m.RulePackEditorDrawer,
    })),
  { id: 'rule-pack-editor-drawer' },
);

const DeleteResourceDialog = lazyWithRetry(
  () =>
    import('../components/DeleteResourceDialog').then((m) => ({
      default: m.DeleteResourceDialog,
    })),
  { id: 'delete-resource-dialog' },
);

export interface CustomRulePacksPanelProps {
  canManageRules: boolean;
  activeConnection: Connection | null;
  isScanPending: boolean;
  rescanDisabled: boolean;
  rescanDisabledReason?: string;
  onRescan: () => Promise<void>;
}

interface FailedPackToggle {
  packId: string;
  packName: string;
  nextEnabled: boolean;
  error: string;
}

function formatPackErrorBanner(
  packErrorsById: ReadonlyMap<string, FailedPackToggle>,
): string | null {
  const total = packErrorsById.size;
  if (total === 0) return null;
  const first = packErrorsById.values().next().value;
  if (!first) return null;
  if (total === 1) {
    return `Failed to update ${first.packName}: ${first.error}`;
  }
  return `${total} rule pack updates failed: ${first.error} (${first.packName})`;
}

const EMPTY_PACK_ERRORS: ReadonlyMap<string, FailedPackToggle> = new Map();

export function CustomRulePacksPanel({
  canManageRules,
  activeConnection,
  isScanPending,
  rescanDisabled,
  rescanDisabledReason,
  onRescan,
}: CustomRulePacksPanelProps) {
  const { hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const announce = useLiveAnnounce();
  const packsQuery = useClassificationRulePacks(canReadCatalog);
  const createPack = useCreateClassificationRulePack();
  // `mutateAsync` settles once per call so concurrent switch toggles do not drop callbacks.
  const { mutateAsync: updatePackMutateAsync } = useUpdateClassificationRulePack();
  const deletePack = useDeleteClassificationRulePack();

  const [drawerState, setDrawerState] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    pack: ClassificationRulePackRecord | null;
  }>({ open: false, mode: 'create', pack: null });
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [isDrawerSaving, setIsDrawerSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ClassificationRulePackRecord | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [togglingPackIds, setTogglingPackIds] = useState<ReadonlySet<string>>(() => new Set());
  const [packNotice, setPackNotice] = useState<{
    message: string | null;
    tone: LiveStatusTone;
    offerRescan: boolean;
  }>({
    message: null,
    tone: 'success',
    offerRescan: false,
  });
  const [packErrorsById, setPackErrorsById] =
    useState<ReadonlyMap<string, FailedPackToggle>>(EMPTY_PACK_ERRORS);

  const packErrorsByIdRef = useRef(packErrorsById);
  const togglingPackIdsRef = useRef(togglingPackIds);
  const packSwitchRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingDismissedPackErrorIdRef = useRef<string | null>(null);
  const drawerTriggerRef = useRef<HTMLElement | null>(null);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    packErrorsByIdRef.current = packErrorsById;
  }, [packErrorsById]);

  useEffect(() => {
    const dismissedPackId = pendingDismissedPackErrorIdRef.current;
    if (!dismissedPackId || packErrorsById.has(dismissedPackId)) return;
    pendingDismissedPackErrorIdRef.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body) {
      const switchEl = packSwitchRefs.current.get(dismissedPackId) ?? null;
      restoreFocusOrFallback(
        switchEl && !switchEl.disabled ? { current: switchEl } : rulePacksHeadingRef,
      );
    }
  }, [packErrorsById]);

  useEffect(() => {
    togglingPackIdsRef.current = togglingPackIds;
  }, [togglingPackIds]);

  const allPacks = useMemo(() => packsQuery.data ?? [], [packsQuery.data]);
  const builtInPacks = useMemo(() => allPacks.filter((p) => p.built_in), [allPacks]);
  const customPacks = useMemo(() => allPacks.filter((p) => !p.built_in), [allPacks]);

  const drawerPack = drawerState.pack;
  const drawerMode = drawerState.mode;
  const packsData = packsQuery.data;
  const liveEditingPack = useMemo(() => {
    if (drawerMode !== 'edit' || !drawerPack) return undefined;
    if (!packsData) return drawerPack;
    return packsData.find((p) => p.id === drawerPack.id) ?? null;
  }, [drawerMode, drawerPack, packsData]);

  const clearDrawerError = useCallback(() => {
    setDrawerError(null);
  }, []);

  const openCreateDrawer = () => {
    drawerTriggerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    RulePackEditorDrawer.resetIfFailed();
    setDrawerError(null);
    setDrawerState({ open: true, mode: 'create', pack: null });
  };

  const openEditDrawer = (pack: ClassificationRulePackRecord) => {
    drawerTriggerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    RulePackEditorDrawer.resetIfFailed();
    setDrawerError(null);
    setDrawerState({ open: true, mode: 'edit', pack });
  };

  const closeDrawer = () => {
    if (createPack.isPending || isDrawerSaving) return;
    RulePackEditorDrawer.resetIfFailed();
    setDrawerError(null);
    setDrawerState((prev) => ({ ...prev, open: false }));
  };

  const openDeleteDialog = (pack: ClassificationRulePackRecord) => {
    deleteTriggerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    DeleteResourceDialog.resetIfFailed();
    setDeleteError(null);
    setDeleteTarget(pack);
  };

  const closeDeleteDialog = () => {
    if (deletePack.isPending) return;
    DeleteResourceDialog.resetIfFailed();
    setDeleteTarget(null);
    setDeleteError(null);
  };

  const canTriggerRescanNow = !rescanDisabled && !isScanPending;

  const handlePanelRescan = useCallback(() => {
    if (!activeConnection || rescanDisabled || isScanPending) return;
    const connectionName = activeConnection.name;
    void (async () => {
      try {
        await onRescan();
        const msg = `Sensitivity re-scan queued for ${connectionName}.`;
        setPackNotice({ message: msg, tone: 'info', offerRescan: false });
        announce(msg);
      } catch (err: unknown) {
        const msg = `Failed to start sensitivity re-scan: ${errorMessage(err)}`;
        setPackNotice({ message: msg, tone: 'error', offerRescan: false });
        announce(msg);
      }
    })();
  }, [activeConnection, announce, isScanPending, onRescan, rescanDisabled]);

  const handleDrawerSubmit = (
    payload: RulePackFormSubmission,
    options?: { triggerRescan?: boolean },
  ) => {
    setDrawerError(null);
    const shouldTriggerRescan = Boolean(options?.triggerRescan && canTriggerRescanNow);
    const targetConnectionName = activeConnection?.name ?? null;

    if (drawerState.mode === 'create') {
      setIsDrawerSaving(true);
      void (async () => {
        try {
          const created = await createPack.mutateAsync(payload);
          setDrawerState({ open: false, mode: 'create', pack: null });
          if (shouldTriggerRescan) {
            try {
              await onRescan();
              const msg = targetConnectionName
                ? `Created custom rule pack ${created.name} and queued sensitivity re-scan for ${targetConnectionName}.`
                : `Created custom rule pack ${created.name} and queued sensitivity re-scan.`;
              setPackNotice({ message: msg, tone: 'success', offerRescan: false });
              announce(msg);
            } catch (scanErr: unknown) {
              const msg = `Created custom rule pack ${created.name}, but failed to start sensitivity re-scan: ${errorMessage(scanErr)}`;
              setPackNotice({ message: msg, tone: 'error', offerRescan: false });
              announce(msg);
            }
          } else {
            const msg = `Created custom rule pack ${created.name}. Run a sensitivity scan to apply updated rules.`;
            setPackNotice({ message: msg, tone: 'success', offerRescan: true });
            announce(msg);
          }
        } catch (err: unknown) {
          setDrawerError(errorMessage(err));
        } finally {
          setIsDrawerSaving(false);
        }
      })();
    } else if (drawerState.pack) {
      const targetPackId = drawerState.pack.id;
      setIsDrawerSaving(true);
      void (async () => {
        try {
          const updated = await updatePackMutateAsync({ id: targetPackId, body: payload });
          setDrawerState({ open: false, mode: 'create', pack: null });
          if (shouldTriggerRescan) {
            try {
              await onRescan();
              const msg = targetConnectionName
                ? `Saved custom rule pack ${updated.name} and queued sensitivity re-scan for ${targetConnectionName}.`
                : `Saved custom rule pack ${updated.name} and queued sensitivity re-scan.`;
              setPackNotice({ message: msg, tone: 'success', offerRescan: false });
              announce(msg);
            } catch (scanErr: unknown) {
              const msg = `Saved custom rule pack ${updated.name}, but failed to start sensitivity re-scan: ${errorMessage(scanErr)}`;
              setPackNotice({ message: msg, tone: 'error', offerRescan: false });
              announce(msg);
            }
          } else {
            const msg = `Saved custom rule pack ${updated.name}. Run a sensitivity scan to apply updated rules.`;
            setPackNotice({ message: msg, tone: 'success', offerRescan: true });
            announce(msg);
          }
        } catch (err: unknown) {
          setDrawerError(errorMessage(err));
        } finally {
          setIsDrawerSaving(false);
        }
      })();
    }
  };

  const togglePackEnabled = useCallback(
    (packId: string, packName: string, nextEnabled: boolean) => {
      if (!canManageRules || togglingPackIdsRef.current.has(packId)) return;
      setTogglingPackIds((prev) => {
        const next = new Set(prev);
        next.add(packId);
        return next;
      });
      setPackErrorsById((prev) => {
        if (!prev.has(packId)) return prev;
        const nextErrors = new Map(prev);
        nextErrors.delete(packId);
        return nextErrors;
      });

      void (async () => {
        try {
          const updated = await updatePackMutateAsync({
            id: packId,
            body: { enabled: nextEnabled },
          });
          const msg = `${updated.name} ${updated.enabled ? 'enabled' : 'disabled'} for discovery workers. Run a sensitivity scan to apply updated rules.`;
          setPackNotice({ message: msg, tone: 'success', offerRescan: true });
          announce(msg);
        } catch (err: unknown) {
          const errText = errorMessage(err);
          setPackErrorsById((prev) => {
            const nextErrors = new Map(prev);
            nextErrors.set(packId, { packId, packName, nextEnabled, error: errText });
            return nextErrors;
          });
          announce(`Failed to update ${packName}: ${errText}`);
        } finally {
          setTogglingPackIds((prev) => {
            if (!prev.has(packId)) return prev;
            const next = new Set(prev);
            next.delete(packId);
            return next;
          });
        }
      })();
    },
    [announce, canManageRules, updatePackMutateAsync],
  );

  const handleToggleEnabled = (pack: ClassificationRulePackRecord) => {
    if (!canManageRules || pack.built_in) return;
    togglePackEnabled(pack.id, pack.name, !pack.enabled);
  };

  const handleRetryPackToggle = (packId: string) => {
    const failed = packErrorsByIdRef.current.get(packId);
    if (!failed) return;
    pendingDismissedPackErrorIdRef.current = packId;
    togglePackEnabled(failed.packId, failed.packName, failed.nextEnabled);
  };

  const handleDismissPackError = (packId: string) => {
    if (!packErrorsByIdRef.current.has(packId)) return;
    pendingDismissedPackErrorIdRef.current = packId;
    setPackErrorsById((prev) => {
      if (!prev.has(packId)) return prev;
      const nextErrors = new Map(prev);
      nextErrors.delete(packId);
      return nextErrors;
    });
  };

  const handleRetryAllFailedPacks = () => {
    const entries = [...packErrorsByIdRef.current.values()];
    for (const entry of entries) {
      togglePackEnabled(entry.packId, entry.packName, entry.nextEnabled);
    }
  };

  const handleConfirmDelete = () => {
    if (!deleteTarget) return;
    setDeleteError(null);
    const targetName = deleteTarget.name;
    const targetId = deleteTarget.id;
    deletePack.mutate(targetId, {
      onSuccess: () => {
        setDeleteTarget(null);
        const msg = `Deleted custom rule pack ${targetName}.`;
        setPackErrorsById((prev) => {
          if (!prev.has(targetId)) return prev;
          const nextErrors = new Map(prev);
          nextErrors.delete(targetId);
          return nextErrors;
        });
        setPackNotice({ message: msg, tone: 'success', offerRescan: false });
        announce(msg);
      },
      onError: (err) => {
        setDeleteError(errorMessage(err));
      },
    });
  };

  const rulePacksHeadingRef = useRef<HTMLHeadingElement | null>(null);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Heading
            level="section"
            ref={rulePacksHeadingRef}
            tabIndex={-1}
            className="focus-ring-visible"
          >
            Custom Sensitivity Rule Packs
          </Heading>
          <p className="mt-0.5 text-sm text-slate-600">
            Extend built-in HIPAA-18 and secrets detectors with organization-specific column name
            rules.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <ActionButton
            tone="outlined-primary"
            disabled={rescanDisabled}
            disabledReason={rescanDisabledReason}
            pending={isScanPending}
            pendingLabel="Scanning…"
            onClick={handlePanelRescan}
            icon={<RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />}
            size="lg"
            className="shadow-xs"
          >
            <span className="flex flex-col items-start text-left leading-tight">
              <span>Re-scan Sensitivity</span>
              {activeConnection && (
                <span className="font-mono text-[11px] font-normal text-slate-500">
                  {activeConnection.name}
                </span>
              )}
            </span>
          </ActionButton>
          {canManageRules && (
            <ActionButton
              tone="primary"
              onClick={openCreateDrawer}
              icon={<Plus className="h-4 w-4" aria-hidden="true" />}
              size="lg"
              className="shadow-xs"
            >
              Add Rule Pack
            </ActionButton>
          )}
        </div>
      </div>

      {!canManageRules && (
        <div
          role="note"
          className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700"
        >
          Read-only view. The <code className="font-mono">classifications:rules_manage</code>{' '}
          permission is required to create, edit, toggle, or delete custom rule packs.
        </div>
      )}

      <LiveStatusRegion
        message={formatPackErrorBanner(packErrorsById)}
        tone="error"
        alertTestId="rule-packs-error-region"
        returnFocusRef={rulePacksHeadingRef}
        action={
          packErrorsById.size > 0
            ? {
                label: `Retry Failed (${packErrorsById.size})`,
                onClick: handleRetryAllFailedPacks,
              }
            : undefined
        }
        onDismiss={() => {
          setPackErrorsById(EMPTY_PACK_ERRORS);
        }}
      />

      <LiveStatusRegion
        message={packNotice.message}
        tone={packNotice.tone}
        testId="rule-packs-status-region"
        returnFocusRef={rulePacksHeadingRef}
        action={
          packNotice.offerRescan && canTriggerRescanNow
            ? {
                label: 'Re-scan Now',
                onClick: handlePanelRescan,
              }
            : undefined
        }
        onDismiss={() => {
          setPackNotice({
            message: null,
            tone: 'success',
            offerRescan: false,
          });
        }}
      />

      <AsyncSection
        isLoading={packsQuery.isLoading}
        error={packsQuery.error}
        isEmpty={false}
        onRetry={() => void packsQuery.refetch()}
        isRetrying={packsQuery.isFetching}
        loadingLabel="Loading classification rule packs…"
        loadingVariant="list"
        loadingCount={4}
        errorTitle="Unable to load classification rule packs."
      >
        <div className="space-y-5">
          <section
            aria-labelledby="builtin-packs-heading"
            className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/70 px-5 py-3">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-slate-500" aria-hidden="true" />
                <h3 id="builtin-packs-heading" className="text-sm font-semibold text-slate-900">
                  Built-in Packs (Read-only)
                </h3>
              </div>
              <span className="rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-600">
                Always active on workers
              </span>
            </div>
            <ul className="divide-y divide-slate-200">
              {builtInPacks.map((pack) => (
                <li
                  key={pack.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-slate-900">
                        {pack.name}
                      </span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-600">
                        v{pack.version}
                      </span>
                      <span className="text-xs text-slate-500">
                        {pack.rules.length} {pack.rules.length === 1 ? 'rule' : 'rules'}
                      </span>
                    </div>
                    {pack.description && (
                      <p className="text-xs text-slate-600">{pack.description}</p>
                    )}
                  </div>
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800">
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    Active
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section
            aria-labelledby="custom-packs-heading"
            className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/70 px-5 py-3">
              <h3 id="custom-packs-heading" className="text-sm font-semibold text-slate-900">
                Organization Rule Packs ({customPacks.length})
              </h3>
              <span className="text-xs text-slate-600">
                Enabled packs are dispatched to workers alongside built-in detectors
              </span>
            </div>

            {customPacks.length === 0 ? (
              <div className="p-5">
                <EmptyState
                  headingAs="h3"
                  title="No custom rule packs yet."
                  description="Create an organization rule pack to match internal column naming conventions during schema discovery."
                  action={
                    canManageRules
                      ? {
                          label: 'Add Rule Pack',
                          onClick: openCreateDrawer,
                          variant: 'primary',
                        }
                      : undefined
                  }
                />
              </div>
            ) : (
              <ul className="divide-y divide-slate-200">
                {customPacks.map((pack) => {
                  const isToggling = togglingPackIds.has(pack.id);
                  const packError = packErrorsById.get(pack.id) ?? null;
                  return (
                    <li key={pack.id} className="px-5 py-4 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-4">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-semibold text-slate-900">
                              {pack.name}
                            </span>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-600">
                              v{pack.version}
                            </span>
                            <span className="text-xs text-slate-500">
                              {pack.rules.length} {pack.rules.length === 1 ? 'rule' : 'rules'}
                            </span>
                          </div>
                          {pack.description && (
                            <p className="text-xs text-slate-600">{pack.description}</p>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            {pack.rules.map((r) => (
                              <span
                                key={r.id}
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-xs text-slate-700"
                              >
                                {r.id}
                                <span className="text-slate-500">·</span>
                                <span className="font-sans font-medium text-indigo-800">
                                  {formatClassificationLabel(r.label)}
                                </span>
                              </span>
                            ))}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-3">
                          <div className="flex items-center gap-2">
                            <Switch
                              ref={(node) => {
                                if (node) {
                                  packSwitchRefs.current.set(pack.id, node);
                                } else {
                                  packSwitchRefs.current.delete(pack.id);
                                }
                              }}
                              size="md"
                              checked={pack.enabled}
                              aria-label={`Enable ${pack.name}`}
                              pending={isToggling}
                              disabled={!canManageRules}
                              disabledReason={
                                !canManageRules
                                  ? 'Managing custom rule packs requires the Data Steward or Admin role.'
                                  : undefined
                              }
                              onClick={() => handleToggleEnabled(pack)}
                            />
                            <span className="inline-flex w-20 items-center gap-1.5 text-xs font-medium text-slate-700">
                              {isToggling ? (
                                <>
                                  <LoaderCircle
                                    className="h-3.5 w-3.5 animate-spin text-slate-500 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span>Saving…</span>
                                </>
                              ) : pack.enabled ? (
                                'Enabled'
                              ) : (
                                'Disabled'
                              )}
                            </span>
                          </div>

                          {canManageRules && (
                            <div className="flex items-center gap-2">
                              <OutlinedButton
                                type="button"
                                onClick={() => openEditDrawer(pack)}
                                aria-label={`Edit ${pack.name}`}
                              >
                                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                                Edit
                              </OutlinedButton>
                              <OutlinedButton
                                type="button"
                                onClick={() => openDeleteDialog(pack)}
                                className="text-rose-700 hover:bg-rose-50 hover:text-rose-800"
                                aria-label={`Delete ${pack.name}`}
                              >
                                <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                                Delete
                              </OutlinedButton>
                            </div>
                          )}
                        </div>
                      </div>

                      {packError && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-800">
                          <span className="inline-flex items-center gap-1.5 min-w-0 wrap-break-word">
                            <CircleExclamationPoint
                              className="h-3.5 w-3.5 shrink-0 text-rose-600"
                              aria-hidden="true"
                            />
                            <span>Update failed: {packError.error}</span>
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              aria-label={`Retry update for ${pack.name}`}
                              aria-disabled={isToggling || undefined}
                              aria-busy={isToggling || undefined}
                              onClick={(event) => {
                                if (isToggling) {
                                  event.preventDefault();
                                  return;
                                }
                                handleRetryPackToggle(pack.id);
                              }}
                              className="font-semibold underline hover:text-rose-950 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                            >
                              Retry
                            </button>
                            <button
                              type="button"
                              aria-label={`Dismiss error for ${pack.name}`}
                              onClick={() => handleDismissPackError(pack.id)}
                              className="rounded p-0.5 text-rose-700 hover:bg-rose-100 hover:text-rose-950"
                            >
                              <X className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </AsyncSection>

      {drawerState.open && (
        <DialogErrorBoundary
          title={
            drawerState.mode === 'create'
              ? 'Unable to open Add Rule Pack'
              : 'Unable to open Edit Rule Pack'
          }
          chunkDescription="This drawer could not be loaded after a brief network interruption. Your current screen and session are still intact."
          description="Something went wrong while opening this drawer. Your current screen and session are still intact."
          dismissLabel="Close"
          returnFocusRef={drawerTriggerRef}
          onReset={() => {
            RulePackEditorDrawer.reset();
          }}
          onDismiss={closeDrawer}
        >
          <Suspense
            fallback={
              <LazyModalLoadingFallback
                loadingLabel="Loading rule pack editor…"
                returnFocusRef={drawerTriggerRef}
                onClose={closeDrawer}
              />
            }
          >
            <RulePackEditorDrawer
              open={true}
              mode={drawerState.mode}
              initialPack={drawerState.pack}
              latestPack={liveEditingPack}
              saving={createPack.isPending || isDrawerSaving}
              serverError={drawerError}
              onClearServerError={clearDrawerError}
              onClose={closeDrawer}
              onSubmit={handleDrawerSubmit}
              canRescan={canTriggerRescanNow}
              onSubmitAndRescan={(payload) => handleDrawerSubmit(payload, { triggerRescan: true })}
              returnFocusRef={drawerTriggerRef}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}

      {deleteTarget !== null && (
        <DialogErrorBoundary
          title="Unable to open Delete Custom Rule Pack"
          chunkDescription="This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact."
          description="Something went wrong while opening this dialog. Your current screen and session are still intact."
          dismissLabel="Close"
          returnFocusRef={deleteTriggerRef}
          onReset={() => {
            DeleteResourceDialog.reset();
          }}
          onDismiss={closeDeleteDialog}
        >
          <Suspense
            fallback={
              <LazyModalLoadingFallback
                title="Opening dialog"
                loadingLabel="Loading delete confirmation…"
                returnFocusRef={deleteTriggerRef}
                onClose={closeDeleteDialog}
              />
            }
          >
            <DeleteResourceDialog
              key={deleteTarget.id}
              open={true}
              resourceLabel="custom rule pack"
              resourceName={deleteTarget.name}
              deleting={deletePack.isPending}
              error={deleteError}
              returnFocusRef={deleteTriggerRef}
              onCancel={closeDeleteDialog}
              onConfirm={handleConfirmDelete}
            />
          </Suspense>
        </DialogErrorBoundary>
      )}
    </div>
  );
}
