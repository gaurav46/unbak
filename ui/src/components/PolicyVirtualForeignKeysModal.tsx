import { useMemo, useRef, useState, type RefObject } from 'react';
import { ArrowRight, LinkHorizontal, Plus, Trash, TriangleExclamationPoint } from 'lucide-react';
import type { CatalogTable, PolicyVirtualForeignKey, TableMode } from '../api/types';
import { getOrphanedVirtualFkMissingTables } from '../lib/fkInheritance';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';
import {
  ActionButton,
  FieldError,
  focusFieldById,
  OutlinedButton,
  Select,
  TextInput,
} from './FormControls';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';

const FORM_ERROR_ID = 'vfk-form-error';

type VirtualFkFieldId =
  | 'vfk-edge-name'
  | 'vfk-child-table'
  | 'vfk-child-column'
  | 'vfk-parent-table'
  | 'vfk-parent-column';

interface VirtualFkFormError {
  fieldId: VirtualFkFieldId;
  message: string;
}

export interface PolicyVirtualForeignKeysModalProps {
  open: boolean;
  onClose: () => void;
  editable: boolean;
  catalogTables: readonly CatalogTable[];
  includedTableModeByKey: ReadonlyMap<string, TableMode>;
  policyVirtualFks: readonly PolicyVirtualForeignKey[];
  legacySubsettingVirtualFks: readonly PolicyVirtualForeignKey[];
  onSavePolicyVirtualFks: (next: PolicyVirtualForeignKey[]) => void;
  /** Optional fallback element to focus on close when the original trigger has unmounted. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function PolicyVirtualForeignKeysModal({
  open,
  onClose,
  editable,
  catalogTables,
  includedTableModeByKey,
  policyVirtualFks,
  legacySubsettingVirtualFks,
  onSavePolicyVirtualFks,
  returnFocusRef,
}: PolicyVirtualForeignKeysModalProps) {
  const [name, setName] = useState('');
  const [childTableRef, setChildTableRef] = useState('');
  const [childColumn, setChildColumn] = useState('');
  const [parentTableRef, setParentTableRef] = useState('');
  const [parentColumn, setParentColumn] = useState('');
  const [formError, setFormError] = useState<VirtualFkFormError | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [prevOpen, setPrevOpen] = useState(open);

  const edgeNameInputRef = useRef<HTMLInputElement | null>(null);
  const doneButtonRef = useRef<HTMLButtonElement | null>(null);
  const fallbackRefs = useMemo(() => [doneButtonRef], []);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) {
      setFormError(null);
      setStatusMessage(null);
    }
  }

  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: policyVirtualFks.length,
    fallbackRef: edgeNameInputRef,
    fallbackRefs,
    fallbackToMainContent: false,
  });

  const { includedTablesByRef, unselectedCatalogTableCount } = useMemo(() => {
    const map = new Map<string, CatalogTable>();
    let unselectedCount = 0;
    for (const tbl of catalogTables) {
      const ref = `${tbl.schema_name}.${tbl.table_name}`;
      if (includedTableModeByKey.has(ref)) {
        map.set(ref, tbl);
      } else {
        unselectedCount += 1;
      }
    }
    return { includedTablesByRef: map, unselectedCatalogTableCount: unselectedCount };
  }, [catalogTables, includedTableModeByKey]);

  const sortedIncludedTableRefs = useMemo(
    () => Array.from(includedTablesByRef.keys()).sort((a, b) => a.localeCompare(b)),
    [includedTablesByRef],
  );

  const hasIncludedTables = sortedIncludedTableRefs.length > 0;

  const nonDeIdentifyIncludedTables = useMemo(() => {
    const list: string[] = [];
    for (const [ref, mode] of includedTableModeByKey.entries()) {
      if (mode !== 'de_identify') {
        list.push(ref);
      }
    }
    return list.sort((a, b) => a.localeCompare(b));
  }, [includedTableModeByKey]);

  const effectiveChildTableRef =
    childTableRef && includedTablesByRef.has(childTableRef) ? childTableRef : '';
  const effectiveParentTableRef =
    parentTableRef && includedTablesByRef.has(parentTableRef) ? parentTableRef : '';

  const childTable = effectiveChildTableRef
    ? includedTablesByRef.get(effectiveChildTableRef)
    : undefined;
  const parentTable = effectiveParentTableRef
    ? includedTablesByRef.get(effectiveParentTableRef)
    : undefined;

  const effectiveChildColumn =
    childTable && childTable.columns.some((col) => col.name === childColumn) ? childColumn : '';
  const effectiveParentColumn =
    parentTable && parentTable.columns.some((col) => col.name === parentColumn) ? parentColumn : '';

  const existingNames = useMemo(() => {
    const set = new Set<string>();
    for (const v of policyVirtualFks) set.add(v.name.trim().toLowerCase());
    for (const v of legacySubsettingVirtualFks) set.add(v.name.trim().toLowerCase());
    return set;
  }, [policyVirtualFks, legacySubsettingVirtualFks]);

  const failValidation = (fieldId: VirtualFkFieldId, message: string) => {
    setFormError({ fieldId, message });
    focusFieldById(fieldId);
  };

  const handleAdd = () => {
    if (!hasIncludedTables) {
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      failValidation('vfk-edge-name', 'Enter a unique name for the virtual foreign key.');
      return;
    }
    if (existingNames.has(trimmedName.toLowerCase())) {
      failValidation(
        'vfk-edge-name',
        `A virtual foreign key named "${trimmedName}" already exists in this policy.`,
      );
      return;
    }
    if (!effectiveChildTableRef) {
      failValidation('vfk-child-table', 'Select a child table and referencing column.');
      return;
    }
    if (!childTable || !includedTableModeByKey.has(effectiveChildTableRef)) {
      failValidation('vfk-child-table', 'Select a child table included in this policy.');
      return;
    }
    if (!effectiveChildColumn) {
      failValidation('vfk-child-column', 'Select a child table and referencing column.');
      return;
    }
    if (!effectiveParentTableRef) {
      failValidation('vfk-parent-table', 'Select a parent table and referenced column.');
      return;
    }
    if (!parentTable || !includedTableModeByKey.has(effectiveParentTableRef)) {
      failValidation('vfk-parent-table', 'Select a parent table included in this policy.');
      return;
    }
    if (!effectiveParentColumn) {
      failValidation('vfk-parent-column', 'Select a parent table and referenced column.');
      return;
    }
    if (
      childTable.schema_name === parentTable.schema_name &&
      childTable.table_name === parentTable.table_name &&
      effectiveChildColumn === effectiveParentColumn
    ) {
      failValidation(
        'vfk-parent-column',
        'A column cannot reference itself. Choose a different parent table or column.',
      );
      return;
    }
    const allExistingEdges = [...policyVirtualFks, ...legacySubsettingVirtualFks];
    const duplicatePair = allExistingEdges.find(
      (edge) =>
        edge.child_schema === childTable.schema_name &&
        edge.child_table === childTable.table_name &&
        edge.parent_schema === parentTable.schema_name &&
        edge.parent_table === parentTable.table_name &&
        edge.child_columns.length === 1 &&
        edge.parent_columns.length === 1 &&
        edge.child_columns[0] === effectiveChildColumn &&
        edge.parent_columns[0] === effectiveParentColumn,
    );
    if (duplicatePair) {
      failValidation(
        'vfk-parent-column',
        `A virtual foreign key for ${effectiveChildTableRef}(${effectiveChildColumn}) -> ${effectiveParentTableRef}(${effectiveParentColumn}) already exists ("${duplicatePair.name}").`,
      );
      return;
    }
    const nextEdge: PolicyVirtualForeignKey = {
      name: trimmedName,
      child_schema: childTable.schema_name,
      child_table: childTable.table_name,
      child_columns: [effectiveChildColumn],
      parent_schema: parentTable.schema_name,
      parent_table: parentTable.table_name,
      parent_columns: [effectiveParentColumn],
    };
    const nextList = [...policyVirtualFks, nextEdge];
    onSavePolicyVirtualFks(nextList);
    setName('');
    setChildColumn('');
    setParentColumn('');
    setFormError(null);
    setStatusMessage(
      `Added virtual foreign key "${trimmedName}". ${nextList.length} ${nextList.length === 1 ? 'edge' : 'edges'} configured.`,
    );
  };

  const handleRemove = (index: number) => {
    const removed = policyVirtualFks[index];
    const nextList = policyVirtualFks.filter((_, idx) => idx !== index);
    armRemovalFocus(index);
    onSavePolicyVirtualFks(nextList);
    setFormError(null);
    setStatusMessage(
      removed
        ? `Removed virtual foreign key "${removed.name}". ${nextList.length} ${nextList.length === 1 ? 'edge' : 'edges'} remaining.`
        : `Removed virtual foreign key. ${nextList.length} ${nextList.length === 1 ? 'edge' : 'edges'} remaining.`,
    );
  };

  const edgeNameInvalid = formError?.fieldId === 'vfk-edge-name';
  const childTableInvalid = formError?.fieldId === 'vfk-child-table';
  const childColumnInvalid = Boolean(childTable) && formError?.fieldId === 'vfk-child-column';
  const parentTableInvalid = formError?.fieldId === 'vfk-parent-table';
  const parentColumnInvalid = Boolean(parentTable) && formError?.fieldId === 'vfk-parent-column';

  const selectedNonDeIdentifyTables = useMemo(() => {
    const selected: string[] = [];
    if (effectiveChildTableRef) {
      const mode = includedTableModeByKey.get(effectiveChildTableRef);
      if (mode && mode !== 'de_identify') {
        selected.push(effectiveChildTableRef);
      }
    }
    if (effectiveParentTableRef && effectiveParentTableRef !== effectiveChildTableRef) {
      const mode = includedTableModeByKey.get(effectiveParentTableRef);
      if (mode && mode !== 'de_identify') {
        selected.push(effectiveParentTableRef);
      }
    }
    return selected;
  }, [effectiveChildTableRef, effectiveParentTableRef, includedTableModeByKey]);

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      labelledBy="policy-virtual-fks-modal-title"
      describedBy="policy-virtual-fks-modal-desc"
      returnFocusRef={returnFocusRef}
      dialogTestId="policy-virtual-fks-modal"
      className="flex max-h-[calc(100dvh-2rem)] w-full max-w-2xl flex-col rounded-xl border border-slate-200 bg-white shadow-xl"
      header={
        <div className="border-b border-slate-100 px-5 py-4">
          <h2
            id="policy-virtual-fks-modal-title"
            className="text-base font-semibold text-slate-900"
          >
            Virtual Foreign Keys
          </h2>
          <p id="policy-virtual-fks-modal-desc" className="mt-1 text-xs text-slate-600">
            Define logical foreign-key edges so deterministic PK generators propagate across tables
            even when database FK constraints are absent or subsetting is disabled.
          </p>
        </div>
      }
      bodyClassName="px-5 py-4"
      footer={
        <div className="flex justify-end border-t border-slate-100 px-5 py-3">
          <OutlinedButton ref={doneButtonRef} size="sm" onClick={onClose}>
            Done
          </OutlinedButton>
        </div>
      }
    >
      <LiveStatusRegion
        message={statusMessage}
        tone="success"
        variant="compact"
        fallbackToMainContent={false}
        testId="policy-virtual-fks-status"
        className="mb-3"
      />
      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Policy-level virtual foreign keys ({policyVirtualFks.length})
            </h3>
          </div>
          {policyVirtualFks.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-4 py-5 text-center text-xs text-slate-600">
              No policy-level virtual foreign keys configured yet.
            </div>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white overflow-hidden">
              {policyVirtualFks.map((vfk, idx) => {
                const missingTables = getOrphanedVirtualFkMissingTables(
                  vfk,
                  includedTableModeByKey,
                );
                const isOrphaned = missingTables.length > 0;
                return (
                  <li
                    key={`${vfk.name}-${idx}`}
                    data-testid={isOrphaned ? 'vfk-orphaned-edge-row' : 'vfk-edge-row'}
                    className={`flex items-start justify-between gap-3 px-3 py-2.5 text-xs ${
                      isOrphaned ? 'border-l-4 border-l-amber-600 bg-amber-50/70' : ''
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 font-medium text-slate-900">
                        {isOrphaned ? (
                          <TriangleExclamationPoint
                            className="h-3.5 w-3.5 shrink-0 text-amber-700"
                            aria-hidden="true"
                          />
                        ) : (
                          <LinkHorizontal
                            className="h-3.5 w-3.5 shrink-0 text-emerald-700"
                            aria-hidden="true"
                          />
                        )}
                        <span className="truncate font-mono">{vfk.name}</span>
                        {isOrphaned && (
                          <span
                            data-testid="vfk-orphan-badge"
                            className="inline-flex items-center rounded-md border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900"
                          >
                            Not in policy: {missingTables.join(', ')}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-slate-600">
                        <span>
                          {vfk.child_schema}.{vfk.child_table}({vfk.child_columns.join(', ')})
                        </span>
                        <ArrowRight
                          className="h-3 w-3 shrink-0 text-slate-400"
                          aria-hidden="true"
                        />
                        <span className={isOrphaned ? 'text-slate-700' : 'text-emerald-800'}>
                          {vfk.parent_schema}.{vfk.parent_table}({vfk.parent_columns.join(', ')})
                        </span>
                      </div>
                      {isOrphaned && (
                        <p className="text-[11px] text-amber-900">
                          <span className="font-mono font-medium">
                            {missingTables.join(' and ')}
                          </span>{' '}
                          {missingTables.length === 1 ? 'was' : 'were'} removed from this policy and
                          will block save until removed or re-included.
                        </p>
                      )}
                    </div>
                    {editable && (
                      <OutlinedButton
                        ref={getItemRef(idx)}
                        tone="danger"
                        size="sm"
                        onClick={() => handleRemove(idx)}
                        aria-label={`Remove virtual foreign key ${vfk.name}`}
                        className="shrink-0"
                      >
                        <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                        Remove
                      </OutlinedButton>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {legacySubsettingVirtualFks.length > 0 && (
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Legacy subsetting virtual foreign keys ({legacySubsettingVirtualFks.length})
            </h3>
            <p className="text-[11px] text-slate-600">
              These edges are configured inside subsetting and remain active for both subsetting and
              PK generator propagation.
            </p>
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/70 overflow-hidden">
              {legacySubsettingVirtualFks.map((vfk, idx) => {
                const missingTables = getOrphanedVirtualFkMissingTables(
                  vfk,
                  includedTableModeByKey,
                );
                const isOrphaned = missingTables.length > 0;
                return (
                  <li
                    key={`legacy-${vfk.name}-${idx}`}
                    data-testid={
                      isOrphaned ? 'vfk-legacy-orphaned-edge-row' : 'vfk-legacy-edge-row'
                    }
                    className={`space-y-1 px-3 py-2 text-xs ${
                      isOrphaned ? 'border-l-4 border-l-amber-600 bg-amber-50/70' : ''
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-slate-700">
                      {isOrphaned && (
                        <TriangleExclamationPoint
                          className="h-3.5 w-3.5 shrink-0 text-amber-700"
                          aria-hidden="true"
                        />
                      )}
                      <span className="font-semibold text-slate-900">{vfk.name}:</span>
                      <span>
                        {vfk.child_schema}.{vfk.child_table}({vfk.child_columns.join(', ')})
                      </span>
                      <ArrowRight className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
                      <span>
                        {vfk.parent_schema}.{vfk.parent_table}({vfk.parent_columns.join(', ')})
                      </span>
                      {isOrphaned && (
                        <span
                          data-testid="vfk-legacy-orphan-badge"
                          className="inline-flex items-center rounded-md border border-amber-300 bg-amber-100 px-1.5 py-0.5 font-sans text-[11px] font-semibold text-amber-900"
                        >
                          Not in policy: {missingTables.join(', ')}
                        </span>
                      )}
                    </div>
                    {isOrphaned && (
                      <p className="text-[11px] text-amber-900">
                        <span className="font-mono font-medium">{missingTables.join(' and ')}</span>{' '}
                        {missingTables.length === 1 ? 'was' : 'were'} removed from this policy and
                        will block save until re-included or updated in Subsetting.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {editable && (
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/80 p-3.5">
            <div className="space-y-1">
              <div className="text-xs font-semibold text-slate-800">Add virtual foreign key</div>
              {!hasIncludedTables ? (
                <p data-testid="vfk-empty-policy-guidance" className="text-[11px] text-slate-600">
                  No catalog tables are included in this policy yet. Close this dialog and include
                  at least one table in the policy before adding a virtual foreign key.
                </p>
              ) : unselectedCatalogTableCount > 0 ? (
                <p data-testid="vfk-scoped-tables-helper" className="text-[11px] text-slate-600">
                  Showing {sortedIncludedTableRefs.length}{' '}
                  {sortedIncludedTableRefs.length === 1 ? 'table' : 'tables'} included in this
                  policy. To link another catalog table, include it in the policy first.
                </p>
              ) : null}
              {nonDeIdentifyIncludedTables.length > 0 && (
                <p data-testid="vfk-non-deidentify-note" className="text-[11px] text-amber-900">
                  Primary key inheritance applies only to{' '}
                  <span className="font-mono font-medium">de_identify</span> tables.
                  {selectedNonDeIdentifyTables.length > 0
                    ? ` Selected ${selectedNonDeIdentifyTables.length === 1 ? 'table' : 'tables'} ${selectedNonDeIdentifyTables.join(', ')} will not propagate PK generators unless switched to de_identify.`
                    : ` Included tables using another mode (${nonDeIdentifyIncludedTables.join(', ')}) will not propagate PK generators.`}
                </p>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label
                  htmlFor="vfk-edge-name"
                  className="mb-1 block text-[11px] font-medium text-slate-700"
                >
                  Edge name
                </label>
                <TextInput
                  ref={edgeNameInputRef}
                  id="vfk-edge-name"
                  value={name}
                  disabled={!hasIncludedTables}
                  invalid={edgeNameInvalid}
                  aria-describedby={edgeNameInvalid ? FORM_ERROR_ID : undefined}
                  onChange={(e) => {
                    setName(e.target.value);
                    setFormError(null);
                  }}
                  placeholder="e.g. vfk_claims_patient_id"
                  className="w-full rounded-md px-2.5 py-1.5 font-mono text-xs"
                />
              </div>
              <div>
                <label
                  htmlFor="vfk-child-table"
                  className="mb-1 block text-[11px] font-medium text-slate-700"
                >
                  Child table (referencing)
                </label>
                <Select
                  id="vfk-child-table"
                  value={effectiveChildTableRef}
                  disabled={!hasIncludedTables}
                  invalid={childTableInvalid}
                  aria-describedby={childTableInvalid ? FORM_ERROR_ID : undefined}
                  onChange={(e) => {
                    setChildTableRef(e.target.value);
                    setChildColumn('');
                    setFormError(null);
                  }}
                  className="w-full rounded-md px-2 py-1.5 text-xs"
                >
                  <option value="">Select child table…</option>
                  {sortedIncludedTableRefs.map((ref) => (
                    <option key={ref} value={ref}>
                      {ref}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <label
                  htmlFor="vfk-child-column"
                  className="mb-1 block text-[11px] font-medium text-slate-700"
                >
                  Child column
                </label>
                <Select
                  id="vfk-child-column"
                  value={effectiveChildColumn}
                  disabled={!hasIncludedTables || !childTable}
                  invalid={childColumnInvalid}
                  aria-describedby={childColumnInvalid ? FORM_ERROR_ID : undefined}
                  onChange={(e) => {
                    setChildColumn(e.target.value);
                    setFormError(null);
                  }}
                  className="w-full rounded-md px-2 py-1.5 text-xs"
                >
                  <option value="">Select column…</option>
                  {(childTable?.columns ?? []).map((col) => (
                    <option key={col.name} value={col.name}>
                      {col.name} ({col.logical_type})
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <label
                  htmlFor="vfk-parent-table"
                  className="mb-1 block text-[11px] font-medium text-slate-700"
                >
                  Parent table (referenced PK)
                </label>
                <Select
                  id="vfk-parent-table"
                  value={effectiveParentTableRef}
                  disabled={!hasIncludedTables}
                  invalid={parentTableInvalid}
                  aria-describedby={parentTableInvalid ? FORM_ERROR_ID : undefined}
                  onChange={(e) => {
                    setParentTableRef(e.target.value);
                    setParentColumn('');
                    setFormError(null);
                  }}
                  className="w-full rounded-md px-2 py-1.5 text-xs"
                >
                  <option value="">Select parent table…</option>
                  {sortedIncludedTableRefs.map((ref) => (
                    <option key={ref} value={ref}>
                      {ref}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <label
                  htmlFor="vfk-parent-column"
                  className="mb-1 block text-[11px] font-medium text-slate-700"
                >
                  Parent column
                </label>
                <Select
                  id="vfk-parent-column"
                  value={effectiveParentColumn}
                  disabled={!hasIncludedTables || !parentTable}
                  invalid={parentColumnInvalid}
                  aria-describedby={parentColumnInvalid ? FORM_ERROR_ID : undefined}
                  onChange={(e) => {
                    setParentColumn(e.target.value);
                    setFormError(null);
                  }}
                  className="w-full rounded-md px-2 py-1.5 text-xs"
                >
                  <option value="">Select column…</option>
                  {(parentTable?.columns ?? []).map((col) => (
                    <option key={col.name} value={col.name}>
                      {col.name} ({col.logical_type})
                    </option>
                  ))}
                </Select>
              </div>
            </div>
            <FieldError id={FORM_ERROR_ID} error={formError?.message} className="mt-0" />
            <div className="flex justify-end">
              <ActionButton
                tone="success"
                size="sm"
                disabled={!hasIncludedTables}
                disabledReason="Include at least one table in the policy before adding a virtual foreign key."
                onClick={handleAdd}
                icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
              >
                Add virtual foreign key
              </ActionButton>
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
