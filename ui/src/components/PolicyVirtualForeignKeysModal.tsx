import { useMemo, useRef, useState } from 'react';
import { ArrowRight, LinkHorizontal, Plus, Trash } from 'lucide-react';
import type { CatalogTable, PolicyVirtualForeignKey } from '../api/types';
import { useListRemovalFocus } from '../lib/useDismissFocusRestore';
import { FieldError, focusFieldById, Select, TextInput } from './FormControls';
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
  policyVirtualFks: readonly PolicyVirtualForeignKey[];
  legacySubsettingVirtualFks: readonly PolicyVirtualForeignKey[];
  onSavePolicyVirtualFks: (next: PolicyVirtualForeignKey[]) => void;
}

export function PolicyVirtualForeignKeysModal({
  open,
  onClose,
  editable,
  catalogTables,
  policyVirtualFks,
  legacySubsettingVirtualFks,
  onSavePolicyVirtualFks,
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

  const tablesByRef = useMemo(() => {
    const map = new Map<string, CatalogTable>();
    for (const tbl of catalogTables) {
      map.set(`${tbl.schema_name}.${tbl.table_name}`, tbl);
    }
    return map;
  }, [catalogTables]);

  const sortedTableRefs = useMemo(
    () => Array.from(tablesByRef.keys()).sort((a, b) => a.localeCompare(b)),
    [tablesByRef],
  );

  const childTable = childTableRef ? tablesByRef.get(childTableRef) : undefined;
  const parentTable = parentTableRef ? tablesByRef.get(parentTableRef) : undefined;

  const existingNames = useMemo(() => {
    const set = new Set<string>();
    for (const v of policyVirtualFks) set.add(v.name.trim().toLowerCase());
    for (const v of legacySubsettingVirtualFks) set.add(v.name.trim().toLowerCase());
    return set;
  }, [policyVirtualFks, legacySubsettingVirtualFks]);

  const failValidation = (fieldId: VirtualFkFieldId, message: string) => {
    setStatusMessage(null);
    setFormError({ fieldId, message });
    focusFieldById(fieldId);
  };

  const handleAdd = () => {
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
    if (!childTable) {
      failValidation('vfk-child-table', 'Select a child table and referencing column.');
      return;
    }
    if (!childColumn) {
      failValidation('vfk-child-column', 'Select a child table and referencing column.');
      return;
    }
    if (!parentTable) {
      failValidation('vfk-parent-table', 'Select a parent table and referenced column.');
      return;
    }
    if (!parentColumn) {
      failValidation('vfk-parent-column', 'Select a parent table and referenced column.');
      return;
    }
    const nextEdge: PolicyVirtualForeignKey = {
      name: trimmedName,
      child_schema: childTable.schema_name,
      child_table: childTable.table_name,
      child_columns: [childColumn],
      parent_schema: parentTable.schema_name,
      parent_table: parentTable.table_name,
      parent_columns: [parentColumn],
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

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      labelledBy="policy-virtual-fks-modal-title"
      describedBy="policy-virtual-fks-modal-desc"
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
          <button
            ref={doneButtonRef}
            type="button"
            onClick={onClose}
            className="rounded-md border border-outline bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Done
          </button>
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
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white">
              {policyVirtualFks.map((vfk, idx) => (
                <li
                  key={`${vfk.name}-${idx}`}
                  className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 font-medium text-slate-900">
                      <LinkHorizontal
                        className="h-3.5 w-3.5 shrink-0 text-emerald-700"
                        aria-hidden="true"
                      />
                      <span className="truncate font-mono">{vfk.name}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-slate-600">
                      <span>
                        {vfk.child_schema}.{vfk.child_table}({vfk.child_columns.join(', ')})
                      </span>
                      <ArrowRight className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
                      <span className="text-emerald-800">
                        {vfk.parent_schema}.{vfk.parent_table}({vfk.parent_columns.join(', ')})
                      </span>
                    </div>
                  </div>
                  {editable && (
                    <button
                      ref={getItemRef(idx)}
                      type="button"
                      onClick={() => handleRemove(idx)}
                      aria-label={`Remove virtual foreign key ${vfk.name}`}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50"
                    >
                      <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                      Remove
                    </button>
                  )}
                </li>
              ))}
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
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/70">
              {legacySubsettingVirtualFks.map((vfk, idx) => (
                <li
                  key={`legacy-${vfk.name}-${idx}`}
                  className="flex flex-wrap items-center gap-1.5 px-3 py-2 font-mono text-[11px] text-slate-700"
                >
                  <span className="font-semibold">{vfk.name}:</span>
                  <span>
                    {vfk.child_schema}.{vfk.child_table}({vfk.child_columns.join(', ')})
                  </span>
                  <ArrowRight className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
                  <span>
                    {vfk.parent_schema}.{vfk.parent_table}({vfk.parent_columns.join(', ')})
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {editable && (
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/80 p-3.5">
            <div className="text-xs font-semibold text-slate-800">Add virtual foreign key</div>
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
                  value={childTableRef}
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
                  {sortedTableRefs.map((ref) => (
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
                  value={childColumn}
                  disabled={!childTable}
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
                  value={parentTableRef}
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
                  {sortedTableRefs.map((ref) => (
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
                  value={parentColumn}
                  disabled={!parentTable}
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
              <button
                type="button"
                onClick={handleAdd}
                className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-800 transition-colors"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Add virtual foreign key
              </button>
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
