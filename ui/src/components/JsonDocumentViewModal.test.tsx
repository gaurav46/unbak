import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { JsonColumnSchema, PathRuleParam } from '../api/types';
import { JsonDocumentViewModal } from './JsonDocumentViewModal';

const DISCOVERED_SCHEMA: JsonColumnSchema = {
  table_ref: 'dbo.Patients',
  column_name: 'intake_notes',
  sampled_rows: 100,
  parse_error_rows: 2,
  truncated: false,
  nodes: [
    {
      path: '$',
      parent_path: null,
      key: '$',
      depth: 0,
      value_types: ['object'],
      present_count: 98,
      frequency: 1,
      is_leaf: false,
      masked_samples: [],
      sensitivity_hint: null,
    },
    {
      path: '$.patient',
      parent_path: '$',
      key: 'patient',
      depth: 1,
      value_types: ['object'],
      present_count: 98,
      frequency: 1,
      is_leaf: false,
      masked_samples: [],
      sensitivity_hint: null,
    },
    {
      path: '$.patient.ssn',
      parent_path: '$.patient',
      key: 'ssn',
      depth: 2,
      value_types: ['string'],
      present_count: 92,
      frequency: 0.94,
      is_leaf: true,
      masked_samples: ['***-**-****'],
      sensitivity_hint: 'phi.direct',
    },
    {
      path: '$.patient.email',
      parent_path: '$.patient',
      key: 'email',
      depth: 2,
      value_types: ['string'],
      present_count: 85,
      frequency: 0.87,
      is_leaf: true,
      masked_samples: ['a***@e***.org'],
      sensitivity_hint: 'phi.direct',
    },
    {
      path: '$.visit',
      parent_path: '$',
      key: 'visit',
      depth: 1,
      value_types: ['object'],
      present_count: 94,
      frequency: 0.96,
      is_leaf: false,
      masked_samples: [],
      sensitivity_hint: null,
    },
    {
      path: '$.visit.department',
      parent_path: '$.visit',
      key: 'department',
      depth: 2,
      value_types: ['string'],
      present_count: 94,
      frequency: 0.96,
      is_leaf: true,
      masked_samples: ['C*********'],
      sensitivity_hint: null,
    },
  ],
  sample_documents: [
    {
      patient: { ssn: '***-**-****', email: 'a***@e***.org' },
      visit: { department: 'C*********' },
    },
    {
      patient: { ssn: '***-**-****', email: 'm***@e***.org' },
      visit: { department: 'O*********' },
    },
  ],
};

function renderModal(overrides: Partial<Parameters<typeof JsonDocumentViewModal>[0]> = {}) {
  const onApplyRules = vi.fn();
  const onClose = vi.fn();
  const initialRules: PathRuleParam[] = [
    {
      path: '$.patient.ssn',
      action: 'redact',
      transform_params: { mask_char: '*', keep_last: 4 },
    },
  ];
  render(
    <JsonDocumentViewModal
      open
      onClose={onClose}
      tableRef="dbo.Patients"
      columnName="intake_notes"
      jsonSchema={DISCOVERED_SCHEMA}
      pathRules={initialRules}
      environment="lower-env"
      classification="phi.direct"
      editable
      maxKeepLast={4}
      isLowerEnvPhiDirect
      tokenizationKeys={[]}
      canReadKeys={false}
      draftSourceKey="test:dbo.Patients:intake_notes"
      onApplyRules={onApplyRules}
      {...overrides}
    />,
  );
  return { onApplyRules, onClose };
}

describe('JsonDocumentViewModal', () => {
  it('renders Hybrid schema tree, supports filtering & search, and assigns a leaf rule on click', () => {
    const { onApplyRules } = renderModal();

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('doc-view-tree')).toBeInTheDocument();
    expect(within(dialog).getByTestId('doc-tree-node-$.patient.ssn')).toBeInTheDocument();
    expect(within(dialog).getByTestId('doc-tree-node-$.visit.department')).toBeInTheDocument();

    // Filter by Sensitive hides non-sensitive leaf $.visit.department
    fireEvent.click(within(dialog).getByTestId('doc-view-filter-sensitive'));
    expect(within(dialog).getByTestId('doc-tree-node-$.patient.email')).toBeInTheDocument();
    expect(
      within(dialog).queryByTestId('doc-tree-node-$.visit.department'),
    ).not.toBeInTheDocument();

    // Click $.patient.email and assign a leaf transform
    fireEvent.click(within(dialog).getByTestId('doc-tree-node-$.patient.email'));
    const actionSelect = within(dialog).getByTestId('inspector-transform-select');
    fireEvent.change(actionSelect, { target: { value: 'fake' } });

    // Apply emits both $.patient.ssn and $.patient.email rules
    fireEvent.click(within(dialog).getByTestId('doc-view-apply-button'));
    expect(onApplyRules).toHaveBeenCalledTimes(1);
    const applied = onApplyRules.mock.calls[0]![0] as PathRuleParam[];
    expect(applied.map((r) => [r.path, r.action])).toEqual([
      ['$.patient.ssn', 'redact'],
      ['$.patient.email', 'fake'],
    ]);
  });

  it('switches to Single view, steps through masked sample rows, and toggles Live preview', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');

    fireEvent.click(within(dialog).getByTestId('doc-view-tab-single'));
    expect(within(dialog).getByTestId('single-tree-node-$.patient.ssn')).toBeInTheDocument();
    expect(within(dialog).getByTestId('single-view-row-counter')).toHaveTextContent('Row 1 / 2');

    fireEvent.click(within(dialog).getByTestId('single-view-next-row'));
    expect(within(dialog).getByTestId('single-view-row-counter')).toHaveTextContent('Row 2 / 2');

    // Live preview is on by default and shows original & transformed JSON
    expect(within(dialog).getByTestId('doc-view-live-preview')).toBeInTheDocument();
    expect(within(dialog).getByTestId('preview-original-json')).toBeInTheDocument();
    expect(within(dialog).getByTestId('preview-transformed-json')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByTestId('doc-view-live-preview-toggle'));
    expect(within(dialog).queryByTestId('doc-view-live-preview')).not.toBeInTheDocument();
  });

  it('enforces lower-env blocked leaf actions in the Field Inspector', () => {
    renderModal({ environment: 'lower-env', classification: 'phi.direct' });
    const dialog = screen.getByRole('dialog');

    fireEvent.click(within(dialog).getByTestId('doc-tree-node-$.patient.ssn'));
    const actionSelect = within(dialog).getByTestId<HTMLSelectElement>(
      'inspector-transform-select',
    );
    const keepOption = Array.from(actionSelect.options).find((o) => o.value === 'keep');
    expect(keepOption?.disabled).toBe(true);
  });

  it('renders an empty-discovery fallback with manual JSONPath rule editing when schema is absent', () => {
    const { onApplyRules } = renderModal({ jsonSchema: null, pathRules: [] });
    const dialog = screen.getByRole('dialog');

    expect(within(dialog).getByTestId('document-view-empty-discovery')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByTestId('doc-view-add-manual-rule'));
    fireEvent.click(within(dialog).getByTestId('doc-view-apply-button'));

    expect(onApplyRules).toHaveBeenCalledTimes(1);
    const applied = onApplyRules.mock.calls[0]![0] as PathRuleParam[];
    expect(applied).toHaveLength(1);
    expect(applied[0]!.path.startsWith('$')).toBe(true);
  });

  it('enforces MAX_PATH_RULES client-side and supports accessible keyboard tab navigation', () => {
    const sixtyFourRules: PathRuleParam[] = Array.from({ length: 64 }, (_, i) => ({
      path: `$.field_${i}`,
      action: 'redact',
    }));
    renderModal({ pathRules: sixtyFourRules });
    const dialog = screen.getByRole('dialog');

    const manualBtn = within(dialog).getByTestId('doc-view-add-manual-rule');
    expect(manualBtn).not.toBeDisabled();
    expect(manualBtn).toHaveAttribute('aria-disabled', 'true');
    const describedById = manualBtn.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById!)).toHaveTextContent(
      /maximum of 64 jsonpath rules reached/i,
    );

    // Focus opens the dismissible reason tooltip; Escape closes it; click is blocked.
    act(() => {
      manualBtn.focus();
    });
    expect(manualBtn).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent(/maximum of 64 jsonpath rules reached/i);
    fireEvent.keyDown(manualBtn, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.click(manualBtn);
    expect(within(dialog).getByTestId('doc-view-apply-button')).toHaveTextContent('Apply 64 rules');
    expect(within(dialog).getByTestId('inspector-max-rules-warning')).toBeInTheDocument();

    const hybridTab = within(dialog).getByTestId('doc-view-tab-hybrid');
    const singleTab = within(dialog).getByTestId('doc-view-tab-single');
    const tabPanel = within(dialog).getByRole('tabpanel');
    expect(hybridTab.getAttribute('aria-controls')).toBe(tabPanel.id);
    expect(singleTab.getAttribute('aria-controls')).toBeNull();
    expect(tabPanel.getAttribute('aria-labelledby')).toBe(hybridTab.id);

    fireEvent.keyDown(hybridTab, { key: 'ArrowRight' });
    expect(singleTab).toHaveAttribute('aria-selected', 'true');
    expect(singleTab.getAttribute('aria-controls')).toBe(tabPanel.id);
    expect(tabPanel.getAttribute('aria-labelledby')).toBe(singleTab.id);

    fireEvent.keyDown(singleTab, { key: 'ArrowLeft' });
    expect(hybridTab).toHaveAttribute('aria-selected', 'true');
    expect(tabPanel.getAttribute('aria-labelledby')).toBe(hybridTab.id);
  });

  it('avoids dangling htmlFor labels when inspecting read-only paths', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');

    fireEvent.click(within(dialog).getByTestId('doc-tree-node-$.visit.department'));
    expect(within(dialog).getByTestId('inspector-jsonpath')).toHaveTextContent(
      '$.visit.department',
    );
    for (const label of Array.from(dialog.querySelectorAll('label[for]'))) {
      const targetId = label.getAttribute('for');
      expect(targetId).toBeTruthy();
      expect(document.getElementById(targetId!)).not.toBeNull();
    }
  });

  it('shows inline JSONPath validation errors and exposes Apply disabledReason on invalid manual paths', () => {
    const { onApplyRules } = renderModal({ jsonSchema: null, pathRules: [] });
    const dialog = screen.getByRole('dialog');

    // Add a manual rule and enter an invalid JSONPath missing the leading $.
    fireEvent.click(within(dialog).getByTestId('doc-view-add-manual-rule'));
    const pathInput = within(dialog).getByLabelText('JSONPath');
    fireEvent.change(pathInput, { target: { value: 'patient.ssn' } });

    expect(pathInput).toHaveAttribute('aria-invalid', 'true');
    const pathDescribedBy = pathInput.getAttribute('aria-describedby');
    expect(pathDescribedBy).toBeTruthy();
    const errorEl = document.getElementById(pathDescribedBy!);
    expect(errorEl).toHaveAttribute('aria-live', 'polite');
    expect(errorEl).toHaveTextContent(/jsonpath must start with \$/i);
    expect(errorEl).toHaveTextContent(/\$\.patient\.ssn/);

    // Apply button is soft-disabled with a focusable, Escape-dismissible reason tooltip.
    const applyBtn = within(dialog).getByTestId('doc-view-apply-button');
    expect(applyBtn).not.toBeDisabled();
    expect(applyBtn).toHaveAttribute('aria-disabled', 'true');
    act(() => {
      applyBtn.focus();
    });
    expect(applyBtn).toHaveFocus();
    expect(screen.getByRole('tooltip')).toHaveTextContent(/every path starts with \$/i);
    fireEvent.keyDown(applyBtn, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.click(applyBtn);
    expect(onApplyRules).not.toHaveBeenCalled();

    // Fixing the JSONPath clears the error and re-enables Apply.
    fireEvent.change(pathInput, { target: { value: '$.patient.notes' } });
    expect(pathInput).not.toHaveAttribute('aria-invalid');
    expect(applyBtn).not.toHaveAttribute('aria-disabled');
    fireEvent.click(applyBtn);
    expect(onApplyRules).toHaveBeenCalledTimes(1);
  });
});
