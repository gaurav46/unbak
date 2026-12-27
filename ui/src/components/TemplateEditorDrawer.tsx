import { useId, useMemo, useRef, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import type {
  ClassificationLabel,
  NullReferenceBehavior,
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
} from '../api/types';
import { validateTemplateExpression } from '../lib/templateParser';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { ActionButton } from './FormControls';
import { SlideOverDrawer } from './SlideOverDrawer';
import { TemplateEditorSection } from './TemplateEditorSection';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

export interface TemplateEditorDrawerProps {
  policyId: string;
  snapshotId: string | null;
  environment: PolicyEnvironment;
  tableRule: PolicyTableRule;
  columnRule: PolicyColumnRule;
  catalogClassifications?: ReadonlyMap<string, ClassificationLabel>;
  editable: boolean;
  canPreview: boolean;
  onApply: (patch: Partial<PolicyColumnRule>) => void;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

export function TemplateEditorDrawer({
  policyId,
  snapshotId,
  environment,
  tableRule,
  columnRule,
  catalogClassifications,
  editable,
  canPreview,
  onApply,
  onClose,
  returnFocusRef,
}: TemplateEditorDrawerProps) {
  const titleId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const applyButtonRef = useRef<HTMLButtonElement | null>(null);

  const initialTemplate = columnRule.transform_params?.template ?? '';
  const initialPreserveNulls = columnRule.transform_params?.preserve_nulls !== false;
  const initialOnNullRef: NullReferenceBehavior =
    columnRule.transform_params?.on_null_reference ?? 'empty';

  const [templateExpr, setTemplateExpr] = useState(initialTemplate);
  const [preserveNulls, setPreserveNulls] = useState(initialPreserveNulls);
  const [onNullRef, setOnNullRef] = useState<NullReferenceBehavior>(initialOnNullRef);
  const [unsavedDialogOpen, setUnsavedDialogOpen] = useState(false);

  const effectiveClassification =
    columnRule.classification ?? catalogClassifications?.get(columnRule.column) ?? null;

  const validation = useMemo(
    () =>
      validateTemplateExpression(templateExpr, {
        targetColumn: columnRule.column,
        tableColumns: tableRule.columns,
        environment,
        catalogClassifications,
        tableRows: tableRule.rows,
      }),
    [
      templateExpr,
      columnRule.column,
      tableRule.columns,
      tableRule.rows,
      environment,
      catalogClassifications,
    ],
  );

  const isDirty =
    templateExpr !== initialTemplate ||
    preserveNulls !== initialPreserveNulls ||
    onNullRef !== initialOnNullRef;

  const armResetFocusRestore = useDismissFocusRestore({
    isVisible: editable && isDirty,
    returnFocusRef: textareaRef,
    fallbackRef: applyButtonRef,
    fallbackToMainContent: false,
  });

  const handleReset = () => {
    armResetFocusRestore();
    setTemplateExpr(initialTemplate);
    setPreserveNulls(initialPreserveNulls);
    setOnNullRef(initialOnNullRef);
  };

  const isUnsavedDialogVisible = unsavedDialogOpen && editable && isDirty;

  const handleRequestClose = () => {
    if (editable && isDirty) {
      setUnsavedDialogOpen(true);
      return;
    }
    onClose();
  };

  const handleStayInEditor = () => {
    setUnsavedDialogOpen(false);
  };

  const handleDiscardAndClose = () => {
    setUnsavedDialogOpen(false);
    onClose();
  };

  const handleApply = () => {
    if (!editable || !validation.valid) return;
    setUnsavedDialogOpen(false);
    onApply({
      action: 'template',
      key_name: null,
      preset_id: null,
      transform_params: {
        template: templateExpr,
        preserve_nulls: preserveNulls,
        on_null_reference: onNullRef,
      },
    });
    onClose();
  };

  const saveDisabledReason = !validation.valid
    ? (validation.errors[0] ?? 'Fix template validation errors before applying.')
    : undefined;

  const headerNode = (
    <div className="flex shrink-0 items-start justify-between gap-3 border-b border-outline px-6 py-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id={titleId} className="text-base font-semibold text-ink">
            Template Editor
          </h2>
          <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-700">
            template{effectiveClassification ? ` · ${effectiveClassification}` : ''}
          </span>
        </div>
        <p className="mt-1 truncate font-mono text-xs text-ink-muted">
          {tableRule.schema_name}.{tableRule.table_name}.{columnRule.column}
        </p>
      </div>
      <button
        type="button"
        onClick={handleRequestClose}
        aria-label="Close template editor"
        className="rounded-md p-1.5 text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );

  const footerNode = (
    <div className="flex shrink-0 items-center justify-between gap-3 border-t border-outline bg-surface-subtle/40 px-6 py-3.5">
      <div>
        {editable && isDirty && (
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            Reset
          </button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={handleRequestClose}
          className="rounded-md border border-outline bg-white px-3.5 py-1.5 text-xs font-medium text-ink transition-colors hover:bg-surface-subtle"
        >
          Cancel
        </button>
        <ActionButton
          ref={applyButtonRef}
          type="button"
          tone="success"
          size="sm"
          disabled={!editable || !validation.valid}
          onClick={handleApply}
        >
          Apply template
        </ActionButton>
      </div>
    </div>
  );

  return (
    <>
      <SlideOverDrawer
        open
        onClose={handleRequestClose}
        labelledBy={titleId}
        widthClassName="max-w-[540px]"
        returnFocusRef={returnFocusRef}
        header={headerNode}
        footer={footerNode}
        bodyClassName="space-y-6 px-6 py-5"
      >
        <TemplateEditorSection
          policyId={policyId}
          snapshotId={snapshotId}
          environment={environment}
          tableRule={tableRule}
          columnRule={columnRule}
          catalogClassifications={catalogClassifications}
          editable={editable}
          canPreview={canPreview}
          templateExpr={templateExpr}
          preserveNulls={preserveNulls}
          onNullRef={onNullRef}
          validation={validation}
          onTemplateExprChange={setTemplateExpr}
          onPreserveNullsChange={setPreserveNulls}
          onOnNullRefChange={setOnNullRef}
          textareaRef={textareaRef}
        />
      </SlideOverDrawer>

      <UnsavedChangesDialog
        open={isUnsavedDialogVisible}
        title="Unsaved template changes"
        description={
          <>
            You have unapplied changes to <span className="font-mono">{columnRule.column}</span>.
            Stay to keep editing, discard your changes, or apply and close.
          </>
        }
        discardLabel="Discard changes"
        saveLabel="Apply and close"
        canSave={validation.valid}
        saveDisabledReason={saveDisabledReason}
        saving={false}
        saveError={null}
        returnFocusRef={textareaRef}
        onStay={handleStayInEditor}
        onDiscard={handleDiscardAndClose}
        onSaveAndContinue={handleApply}
      />
    </>
  );
}
