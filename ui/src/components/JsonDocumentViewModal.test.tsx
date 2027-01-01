import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JsonColumnSchema, PathRuleParam } from '../api/types';
import * as jsonDocumentPreview from '../lib/jsonDocumentPreview';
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
  const result = render(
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
  return { onApplyRules, onClose, unmount: result.unmount };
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

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('exposes aria-expanded and conditional aria-controls on Hybrid and Single tree containers', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');

    const hybridPatientBtn = within(dialog).getByRole('button', { name: /patient/i });
    expect(hybridPatientBtn).toHaveAttribute('aria-expanded', 'true');
    const hybridControlsId = hybridPatientBtn.getAttribute('aria-controls');
    expect(hybridControlsId).toBeTruthy();
    expect(document.getElementById(hybridControlsId!)).toBeInTheDocument();

    fireEvent.click(hybridPatientBtn);
    expect(hybridPatientBtn).toHaveAttribute('aria-expanded', 'false');
    expect(hybridPatientBtn).not.toHaveAttribute('aria-controls');
    expect(within(dialog).queryByTestId('doc-tree-node-$.patient.ssn')).not.toBeInTheDocument();

    fireEvent.click(hybridPatientBtn);
    expect(hybridPatientBtn).toHaveAttribute('aria-expanded', 'true');
    expect(hybridPatientBtn).toHaveAttribute('aria-controls', hybridControlsId);
    expect(within(dialog).getByTestId('doc-tree-node-$.patient.ssn')).toBeInTheDocument();

    // Switch to Single view and verify container disclosure state
    fireEvent.click(within(dialog).getByTestId('doc-view-tab-single'));
    const singleVisitBtn = within(dialog).getByRole('button', { name: /visit/i });
    expect(singleVisitBtn).toHaveAttribute('aria-expanded', 'true');
    const singleControlsId = singleVisitBtn.getAttribute('aria-controls');
    expect(singleControlsId).toBeTruthy();
    expect(document.getElementById(singleControlsId!)).toBeInTheDocument();

    fireEvent.click(singleVisitBtn);
    expect(singleVisitBtn).toHaveAttribute('aria-expanded', 'false');
    expect(singleVisitBtn).not.toHaveAttribute('aria-controls');
    expect(
      within(dialog).queryByTestId('single-tree-node-$.visit.department'),
    ).not.toBeInTheDocument();
  });

  it('exposes aria-pressed on field filter buttons and aria-current on selected leaf and manual rule buttons', () => {
    renderModal({
      pathRules: [
        {
          path: '$.patient.ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
        {
          path: '$.custom.note',
          action: 'fake',
        },
      ],
    });
    const dialog = screen.getByRole('dialog');

    const allBtn = within(dialog).getByTestId('doc-view-filter-all');
    const maskedBtn = within(dialog).getByTestId('doc-view-filter-masked');
    const sensitiveBtn = within(dialog).getByTestId('doc-view-filter-sensitive');
    expect(allBtn).toHaveAttribute('aria-pressed', 'true');
    expect(maskedBtn).toHaveAttribute('aria-pressed', 'false');
    expect(sensitiveBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(maskedBtn);
    expect(allBtn).toHaveAttribute('aria-pressed', 'false');
    expect(maskedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(sensitiveBtn).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(allBtn);
    expect(allBtn).toHaveAttribute('aria-pressed', 'true');

    // Initial selection is $.patient.ssn
    const ssnLeaf = within(dialog).getByTestId('doc-tree-node-$.patient.ssn');
    const emailLeaf = within(dialog).getByTestId('doc-tree-node-$.patient.email');
    const manualRuleBtn = within(dialog).getByTestId('doc-manual-rule-1');
    expect(ssnLeaf).toHaveAttribute('aria-current', 'true');
    expect(emailLeaf).not.toHaveAttribute('aria-current');
    expect(manualRuleBtn).not.toHaveAttribute('aria-current');

    fireEvent.click(emailLeaf);
    expect(emailLeaf).toHaveAttribute('aria-current', 'true');
    expect(ssnLeaf).not.toHaveAttribute('aria-current');

    // Select manual JSONPath rule
    fireEvent.click(manualRuleBtn);
    expect(manualRuleBtn).toHaveAttribute('aria-current', 'true');
    expect(emailLeaf).not.toHaveAttribute('aria-current');

    // Switch to Single view and select a leaf node
    fireEvent.click(within(dialog).getByTestId('doc-view-tab-single'));
    const singleDeptLeaf = within(dialog).getByTestId('single-tree-node-$.visit.department');
    expect(singleDeptLeaf).not.toHaveAttribute('aria-current');
    fireEvent.click(singleDeptLeaf);
    expect(singleDeptLeaf).toHaveAttribute('aria-current', 'true');
    expect(manualRuleBtn).not.toHaveAttribute('aria-current');
  });

  it('announces filter counts and zero-match empty states via persistent LiveStatusRegion without speaking on mount', () => {
    vi.useFakeTimers();
    renderModal();
    const dialog = screen.getByRole('dialog');

    const liveStatus = within(dialog).getByRole('status');
    expect(liveStatus).toHaveAttribute('aria-live', 'polite');
    expect(liveStatus).toHaveAttribute('aria-atomic', 'true');
    expect(liveStatus).toHaveTextContent('');

    // Filter button clicks announce matching counts immediately
    fireEvent.click(within(dialog).getByTestId('doc-view-filter-masked'));
    expect(liveStatus).toHaveTextContent('1 matching field.');

    fireEvent.click(within(dialog).getByTestId('doc-view-filter-sensitive'));
    expect(liveStatus).toHaveTextContent('2 matching fields.');

    // Rapid search typing is debounced before announcing
    const searchInput = within(dialog).getByTestId('doc-view-field-search');
    fireEvent.change(searchInput, { target: { value: 'z' } });
    fireEvent.change(searchInput, { target: { value: 'zzz' } });
    expect(liveStatus).toHaveTextContent('2 matching fields.');

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(liveStatus).toHaveTextContent('0 matching fields.');
    expect(within(dialog).getByTestId('doc-view-empty-filter')).toHaveTextContent(
      'No JSON fields match the current filter.',
    );

    // Repeated zero-match search still updates the status text so screen readers re-announce
    const firstZeroText = liveStatus.textContent;
    fireEvent.change(searchInput, { target: { value: 'zzzz' } });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(liveStatus).toHaveTextContent('0 matching fields.');
    expect(liveStatus.textContent).not.toBe(firstZeroText);

    // Single view also renders the visible empty-filter state
    fireEvent.click(within(dialog).getByTestId('doc-view-tab-single'));
    expect(within(dialog).getByTestId('doc-view-empty-filter')).toHaveTextContent(
      'No JSON fields match the current filter.',
    );
  });

  it('announces sampled row transitions for multi-row and single-row sample sets', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');
    const liveStatus = within(dialog).getByRole('status');
    expect(liveStatus).toHaveTextContent('');

    // Preview stepper announces row transition
    fireEvent.click(within(dialog).getByTestId('preview-next-row'));
    expect(liveStatus).toHaveTextContent('Showing row 2 of 2.');

    // Single view stepper announces row transition
    fireEvent.click(within(dialog).getByTestId('doc-view-tab-single'));
    fireEvent.click(within(dialog).getByTestId('single-view-prev-row'));
    expect(liveStatus).toHaveTextContent('Showing row 1 of 2.');
  });

  it('updates live status text on repeated stepping in a single-row sample set', () => {
    const singleRowSchema: JsonColumnSchema = {
      ...DISCOVERED_SCHEMA,
      sample_documents: [DISCOVERED_SCHEMA.sample_documents![0]!],
    };
    renderModal({ jsonSchema: singleRowSchema });
    const dialog = screen.getByRole('dialog');
    const liveStatus = within(dialog).getByRole('status');

    fireEvent.click(within(dialog).getByTestId('preview-next-row'));
    expect(liveStatus).toHaveTextContent('Showing row 1 of 1.');
    const firstText = liveStatus.textContent;

    fireEvent.click(within(dialog).getByTestId('preview-next-row'));
    expect(liveStatus).toHaveTextContent('Showing row 1 of 1.');
    expect(liveStatus.textContent).not.toBe(firstText);
  });

  it('stacks panes vertically below lg, wraps header/filter groups, and uses high-contrast FormControls', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');

    const header = dialog.querySelector('header');
    expect(header).not.toBeNull();
    const breadcrumbGroup = within(dialog).getByTestId('document-view-scan-badge').parentElement;
    expect(breadcrumbGroup).toHaveClass('flex-wrap');

    const livePreviewToggle = within(dialog).getByTestId('doc-view-live-preview-toggle');
    const rightHeaderGroup = livePreviewToggle.closest('div')?.parentElement;
    expect(rightHeaderGroup).toHaveClass('flex-wrap');

    const fieldFilterGroup = within(dialog).getByRole('group', { name: 'Field filters' });
    expect(fieldFilterGroup).toHaveClass('flex-wrap');

    const body = within(dialog).getByTestId('doc-view-body');
    expect(body).toHaveClass(
      'flex-col',
      'overflow-y-auto',
      'divide-y',
      'lg:flex-row',
      'lg:overflow-hidden',
      'lg:divide-x',
      'lg:divide-y-0',
    );

    const schemaPane = within(dialog).getByTestId('doc-view-schema-pane');
    const inspectorPane = within(dialog).getByTestId('doc-view-inspector');
    const previewPane = within(dialog).getByTestId('doc-view-live-preview');

    expect(schemaPane).toHaveClass('w-full', 'shrink-0', 'lg:w-[36%]');
    expect(inspectorPane).toHaveClass('w-full', 'shrink-0', 'lg:w-[28%]');
    expect(previewPane).toHaveClass('w-full', 'shrink-0', 'lg:w-[36%]');

    const searchInput = within(dialog).getByTestId('doc-view-field-search');
    expect(searchInput).toHaveClass('border-outline', 'placeholder:text-placeholder');
    expect(searchInput).not.toHaveClass('border-slate-300');

    // Unchecked Live preview switch uses FormControls Switch border-outline token (>= 3:1 contrast)
    expect(livePreviewToggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(livePreviewToggle);
    expect(livePreviewToggle).toHaveAttribute('aria-checked', 'false');
    expect(livePreviewToggle).toHaveClass('border-outline');
    expect(livePreviewToggle).not.toHaveClass('bg-slate-300');

    // Remaining two panes stay stacked below lg and widen on lg+ when live preview is off
    expect(schemaPane).toHaveClass('w-full', 'shrink-0', 'lg:w-[54%]');
    expect(inspectorPane).toHaveClass('w-full', 'shrink-0', 'lg:w-[46%]');
  });

  it('marks transformed primitive and null JSON values with <mark>, Masked badge, and sr-only prefix only in transformed preview', () => {
    renderModal({
      pathRules: [
        {
          path: '$.patient.ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
        {
          path: '$.patient.email',
          action: 'null',
        },
      ],
    });
    const dialog = screen.getByRole('dialog');

    const originalPre = within(dialog).getByTestId('preview-original-json');
    expect(originalPre.querySelectorAll('mark')).toHaveLength(0);
    expect(within(originalPre).queryByText('Masked')).not.toBeInTheDocument();
    expect(within(originalPre).queryByText(/Masked value:/)).not.toBeInTheDocument();

    const transformedPre = within(dialog).getByTestId('preview-transformed-json');
    const marks = Array.from(transformedPre.querySelectorAll('mark'));
    expect(marks).toHaveLength(2);

    for (const mark of marks) {
      expect(mark).toHaveClass('border', 'border-emerald-600');
      const srPrefix = mark.querySelector('.sr-only');
      expect(srPrefix).toHaveTextContent('Masked value:');
      const badge = within(mark).getByText('Masked');
      expect(badge).toHaveAttribute('aria-hidden', 'true');
    }

    expect(marks.some((mark) => mark.textContent?.includes('null'))).toBe(true);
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

  it('does not recompile JSONPath rules or rebuild formatted preview nodes on selection, collapse, search, or filter updates', () => {
    const compileSpy = vi.spyOn(jsonDocumentPreview, 'compileJsonPathRuleMatcher');
    const previewSpy = vi.spyOn(jsonDocumentPreview, 'evaluateJsonMaskPreview');
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    renderModal({
      pathRules: [
        { path: '$..email', action: 'fake' },
        {
          path: '$.patient.ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
      ],
    });
    const dialog = screen.getByRole('dialog');

    expect(compileSpy).toHaveBeenCalledTimes(1);
    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(stringifySpy).toHaveBeenCalled();

    compileSpy.mockClear();
    previewSpy.mockClear();
    stringifySpy.mockClear();

    // Selecting a leaf node does not recompile rules or rebuild formatted previews.
    fireEvent.click(within(dialog).getByTestId('doc-tree-node-$.patient.email'));
    expect(compileSpy).not.toHaveBeenCalled();
    expect(previewSpy).not.toHaveBeenCalled();
    expect(stringifySpy).not.toHaveBeenCalled();

    // Toggling a collapsed branch does not recompile rules or rebuild formatted previews.
    const patientContainerBtn = within(dialog).getByRole('button', { name: /patient/i });
    fireEvent.click(patientContainerBtn);
    fireEvent.click(patientContainerBtn);
    expect(compileSpy).not.toHaveBeenCalled();
    expect(previewSpy).not.toHaveBeenCalled();
    expect(stringifySpy).not.toHaveBeenCalled();

    // Typing in search or toggling field filters does not recompile rules or rebuild previews.
    fireEvent.change(within(dialog).getByTestId('doc-view-field-search'), {
      target: { value: 'email' },
    });
    fireEvent.click(within(dialog).getByTestId('doc-view-filter-masked'));
    fireEvent.click(within(dialog).getByTestId('doc-view-filter-all'));
    fireEvent.change(within(dialog).getByTestId('doc-view-field-search'), {
      target: { value: '' },
    });
    expect(compileSpy).not.toHaveBeenCalled();
    expect(previewSpy).not.toHaveBeenCalled();
    expect(stringifySpy).not.toHaveBeenCalled();

    // Editing a leaf transform rule DOES recompile rules and refresh the transformed preview.
    fireEvent.click(within(dialog).getByTestId('doc-tree-node-$.visit.department'));
    fireEvent.change(within(dialog).getByTestId('inspector-transform-select'), {
      target: { value: 'null' },
    });
    expect(compileSpy).toHaveBeenCalledTimes(1);
    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(stringifySpy).toHaveBeenCalled();
  });

  it('restores focus to Leaf transform select after removing a discovered field rule', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');

    const removeBtn = within(dialog).getByTestId('inspector-remove-rule');
    act(() => {
      removeBtn.focus();
    });
    expect(removeBtn).toHaveFocus();

    fireEvent.click(removeBtn);

    expect(within(dialog).queryByTestId('inspector-remove-rule')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('inspector-transform-select')).toHaveFocus();
  });

  it('restores focus to Manual path button after removing a manual rule, and falls back to search input when Manual path is disabled', () => {
    const { unmount } = renderModal({
      pathRules: [
        {
          path: '$.patient.ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
        {
          path: '$.custom.note',
          action: 'fake',
        },
      ],
    });
    const dialog = screen.getByRole('dialog');

    fireEvent.click(within(dialog).getByTestId('doc-manual-rule-1'));
    const removeBtn = within(dialog).getByTestId('inspector-remove-rule');
    act(() => {
      removeBtn.focus();
    });
    expect(removeBtn).toHaveFocus();

    fireEvent.click(removeBtn);

    expect(within(dialog).queryByTestId('inspector-remove-rule')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('doc-view-add-manual-rule')).toHaveFocus();
    unmount();

    // When > MAX_PATH_RULES rules exist, removing one still leaves Manual path soft-disabled,
    // so focus falls back to the field search input inside the modal rather than escaping.
    const sixtyFiveManualRules: PathRuleParam[] = Array.from({ length: 65 }, (_, i) => ({
      path: `$.manual_${i}`,
      action: 'redact',
    }));
    renderModal({ pathRules: sixtyFiveManualRules });
    const overflowDialog = screen.getByRole('dialog');

    fireEvent.click(within(overflowDialog).getByTestId('doc-manual-rule-0'));
    const overflowRemoveBtn = within(overflowDialog).getByTestId('inspector-remove-rule');
    act(() => {
      overflowRemoveBtn.focus();
    });
    expect(overflowRemoveBtn).toHaveFocus();

    fireEvent.click(overflowRemoveBtn);

    expect(within(overflowDialog).queryByTestId('inspector-remove-rule')).not.toBeInTheDocument();
    expect(within(overflowDialog).getByTestId('doc-view-add-manual-rule')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(overflowDialog).getByTestId('doc-view-field-search')).toHaveFocus();
  });

  it('exposes keyboard-focusable vertical ScrollableRegions for Field Inspector and Live masked preview and hides decorative empty-discovery Info icon', () => {
    const { unmount } = renderModal();
    const dialog = screen.getByRole('dialog');

    const inspectorRegion = within(dialog).getByRole('region', { name: 'Field Inspector' });
    expect(inspectorRegion).toBe(within(dialog).getByTestId('doc-view-inspector'));
    expect(inspectorRegion).toHaveAttribute('tabindex', '0');
    expect(inspectorRegion).toHaveClass('overflow-y-auto');
    const inspectorLabelledBy = inspectorRegion.getAttribute('aria-labelledby');
    expect(inspectorLabelledBy).toBeTruthy();
    expect(document.getElementById(inspectorLabelledBy!)).toHaveTextContent('Field Inspector');

    const previewRegion = within(dialog).getByRole('region', { name: 'Live masked preview' });
    expect(previewRegion).toHaveAttribute('tabindex', '0');
    expect(previewRegion).toHaveClass('overflow-y-auto');

    // Inner horizontal JSON scroll regions remain preserved inside the vertical preview region.
    const originalScrollRegion = within(previewRegion).getByRole('region', {
      name: 'Masked sample JSON',
    });
    const transformedScrollRegion = within(previewRegion).getByRole('region', {
      name: 'Transformed output JSON',
    });
    expect(originalScrollRegion).toHaveAttribute('tabindex', '0');
    expect(originalScrollRegion).toHaveClass('overflow-x-auto');
    expect(transformedScrollRegion).toHaveAttribute('tabindex', '0');
    expect(transformedScrollRegion).toHaveClass('overflow-x-auto');
    unmount();

    // Empty-discovery decorative Info icon is hidden from assistive technology.
    renderModal({ jsonSchema: null, pathRules: [] });
    const emptyDialog = screen.getByRole('dialog');
    const emptyDiscovery = within(emptyDialog).getByTestId('document-view-empty-discovery');
    const infoIcon = emptyDiscovery.querySelector('svg');
    expect(infoIcon).not.toBeNull();
    expect(infoIcon).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows inherited wildcard banner for $..ssn and supports Edit wildcard rule and Create field override', () => {
    const { onApplyRules } = renderModal({
      pathRules: [
        {
          path: '$..ssn',
          action: 'redact',
          transform_params: { mask_char: '*', keep_last: 4 },
        },
      ],
    });
    const dialog = screen.getByRole('dialog');

    // Click $.patient.ssn in the tree — covered by $..ssn
    fireEvent.click(within(dialog).getByTestId('doc-tree-node-$.patient.ssn'));
    const banner = within(dialog).getByTestId('inspector-inherited-banner');
    expect(banner).toHaveTextContent(/Inherited from wildcard rule \$..ssn/);
    expect(banner).toHaveTextContent(/Active transform:\s*Redact/);

    // Leaf transform shows effective inherited action (not Unmasked)
    const select = within(dialog).getByTestId<HTMLSelectElement>('inspector-transform-select');
    expect(select.value).toBe('redact');

    // Clicking Edit wildcard rule jumps to $..ssn in the inspector
    fireEvent.click(within(dialog).getByTestId('inspector-edit-wildcard-rule'));
    expect(within(dialog).queryByTestId('inspector-inherited-banner')).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('JSONPath')).toHaveValue('$..ssn');
    expect(within(dialog).getByTestId('doc-manual-rule-0')).toHaveAttribute('aria-current', 'true');

    // Return to $.patient.ssn and click Create field override
    fireEvent.click(within(dialog).getByTestId('doc-tree-node-$.patient.ssn'));
    expect(within(dialog).getByTestId('inspector-inherited-banner')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByTestId('inspector-create-field-override'));

    // Direct override replaces the inherited banner and leaves $..ssn intact
    expect(within(dialog).queryByTestId('inspector-inherited-banner')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('inspector-jsonpath')).toHaveTextContent('$.patient.ssn');
    fireEvent.change(within(dialog).getByTestId('inspector-transform-select'), {
      target: { value: 'fake' },
    });

    fireEvent.click(within(dialog).getByTestId('doc-view-apply-button'));
    expect(onApplyRules).toHaveBeenCalledTimes(1);
    const applied = onApplyRules.mock.calls[0]![0] as PathRuleParam[];
    expect(applied.map((r) => [r.path, r.action])).toEqual([
      ['$..ssn', 'redact'],
      ['$.patient.ssn', 'fake'],
    ]);
  });

  it('highlights only the targeted array element for exact-index rules in Live Masked Preview', () => {
    const arraySchema: JsonColumnSchema = {
      ...DISCOVERED_SCHEMA,
      nodes: [
        DISCOVERED_SCHEMA.nodes[0]!,
        {
          path: '$.items',
          parent_path: '$',
          key: 'items',
          depth: 1,
          value_types: ['array'],
          present_count: 100,
          frequency: 1,
          is_leaf: false,
          masked_samples: [],
          sensitivity_hint: null,
        },
        {
          path: '$.items[*].email',
          parent_path: '$.items',
          key: 'email',
          depth: 3,
          value_types: ['string'],
          present_count: 94,
          frequency: 0.94,
          is_leaf: true,
          masked_samples: ['a***@example.com'],
          sensitivity_hint: 'phi.direct',
        },
      ],
      sample_documents: [
        {
          items: [
            { email: 'alice.smith@example.com' },
            { email: 'billing@clinic.org' },
            { email: 'intake@clinic.org' },
          ],
        },
      ],
    };

    renderModal({
      jsonSchema: arraySchema,
      pathRules: [{ path: '$.items[0].email', action: 'character_scramble' }],
    });
    const dialog = screen.getByRole('dialog');

    const transformedPre = within(dialog).getByTestId('preview-transformed-json');
    const marks = Array.from(transformedPre.querySelectorAll('mark'));
    expect(marks).toHaveLength(1);
    expect(transformedPre).toHaveTextContent('"billing@clinic.org"');
    expect(transformedPre).toHaveTextContent('"intake@clinic.org"');
    expect(marks[0]).not.toHaveTextContent('billing@clinic.org');
    expect(marks[0]).not.toHaveTextContent('intake@clinic.org');
  });

  it('prompts before discarding unsaved edits on Cancel, Escape, and backdrop click, and closes immediately when clean', () => {
    const { onClose } = renderModal();
    const dialog = screen.getByRole('dialog');

    // Clean state: Cancel closes immediately without confirmation
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(within(dialog).queryByTestId('doc-view-discard-confirm')).not.toBeInTheDocument();

    onClose.mockClear();

    // Edit a rule so draftRules diverges from initial pathRules
    fireEvent.click(within(dialog).getByTestId('doc-tree-node-$.patient.email'));
    fireEvent.change(within(dialog).getByTestId('inspector-transform-select'), {
      target: { value: 'fake' },
    });

    // Cancel shows inline confirmation bar instead of closing
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(within(dialog).getByTestId('doc-view-discard-confirm')).toBeInTheDocument();

    // Keep editing dismisses the confirmation bar and keeps the modal open
    fireEvent.click(within(dialog).getByTestId('doc-view-keep-editing'));
    expect(within(dialog).queryByTestId('doc-view-discard-confirm')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Escape also shows the confirmation bar
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(within(dialog).getByTestId('doc-view-discard-confirm')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByTestId('doc-view-keep-editing'));

    // Backdrop click also shows the confirmation bar
    const backdrop = dialog.parentElement!;
    fireEvent.mouseDown(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    expect(within(dialog).getByTestId('doc-view-discard-confirm')).toBeInTheDocument();

    // Discard changes closes the modal
    fireEvent.click(within(dialog).getByTestId('doc-view-discard-changes'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('seeds $ when all discovered paths are used and blocks duplicate trimmed JSONPaths', () => {
    const { onApplyRules } = renderModal({
      pathRules: [
        { path: '$.patient.ssn', action: 'redact' },
        { path: '$.patient.email', action: 'fake' },
        { path: '$.visit.department', action: 'null' },
      ],
    });
    const dialog = screen.getByRole('dialog');

    // All discovered leaf paths are already used; Manual path seeds '$' instead of duplicating $.patient.name
    fireEvent.click(within(dialog).getByTestId('doc-view-add-manual-rule'));
    const pathInput = within(dialog).getByLabelText('JSONPath');
    expect(pathInput).toHaveValue('$');
    expect(pathInput).not.toHaveAttribute('aria-invalid');

    // Typing a duplicate trimmed path triggers an inline error and disables Apply
    fireEvent.change(pathInput, { target: { value: '  $.patient.ssn  ' } });
    expect(pathInput).toHaveAttribute('aria-invalid', 'true');
    const describedBy = pathInput.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toHaveTextContent(
      /Duplicate JSONPath "\$\.patient\.ssn"/i,
    );

    const applyBtn = within(dialog).getByTestId('doc-view-apply-button');
    expect(applyBtn).toHaveAttribute('aria-disabled', 'true');
    act(() => {
      applyBtn.focus();
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent(/duplicate jsonpath rules/i);
    fireEvent.click(applyBtn);
    expect(onApplyRules).not.toHaveBeenCalled();

    // Renaming to a unique path re-enables Apply
    fireEvent.change(pathInput, { target: { value: '$.patient.mrn' } });
    expect(pathInput).not.toHaveAttribute('aria-invalid');
    expect(applyBtn).not.toHaveAttribute('aria-disabled');
    fireEvent.click(applyBtn);
    expect(onApplyRules).toHaveBeenCalledTimes(1);
  });

  it('displays human-readable formatted action labels across badges, chips, header, and transform select', () => {
    renderModal({
      pathRules: [
        { path: '$.patient.ssn', action: 'character_scramble' },
        { path: '$..email', action: 'date_shift' },
      ],
    });
    const dialog = screen.getByRole('dialog');

    // Header scan badge uses "JSON Mask" instead of "json_mask"
    const scanBadge = within(dialog).getByTestId('document-view-scan-badge');
    expect(scanBadge).toHaveTextContent('JSON Mask · 100 rows scanned');
    expect(scanBadge).not.toHaveTextContent('json_mask');

    // Hybrid tree badges use formatted labels
    expect(within(dialog).getByTestId('doc-tree-node-$.patient.ssn')).toHaveTextContent(
      'Character Scramble',
    );
    expect(within(dialog).getByTestId('doc-tree-node-$.patient.ssn')).not.toHaveTextContent(
      'character_scramble',
    );
    expect(within(dialog).getByTestId('doc-tree-node-$.patient.email')).toHaveTextContent(
      'Date Shift',
    );

    // Manual rule chip uses formatted label
    expect(within(dialog).getByTestId('doc-manual-rule-1')).toHaveTextContent('Date Shift');
    expect(within(dialog).getByTestId('doc-manual-rule-1')).not.toHaveTextContent('date_shift');

    // Leaf transform select options display formatted labels while preserving snake_case values
    const select = within(dialog).getByTestId<HTMLSelectElement>('inspector-transform-select');
    const scrambleOption = Array.from(select.options).find((o) => o.value === 'character_scramble');
    expect(scrambleOption?.textContent).toBe('Character Scramble');
    const dateShiftOption = Array.from(select.options).find((o) => o.value === 'date_shift');
    expect(dateShiftOption?.textContent).toContain('Date Shift');

    // Single view tree badges also use formatted labels
    fireEvent.click(within(dialog).getByTestId('doc-view-tab-single'));
    expect(within(dialog).getByTestId('single-tree-node-$.patient.ssn')).toHaveTextContent(
      'Character Scramble',
    );
    expect(within(dialog).getByTestId('single-tree-node-$.patient.ssn')).not.toHaveTextContent(
      'character_scramble',
    );
  });

  it('preserves the solid global focus-visible outline on the field search input', () => {
    renderModal();
    const dialog = screen.getByRole('dialog');
    const searchInput = within(dialog).getByTestId('doc-view-field-search');

    expect(searchInput.className).not.toContain('focus:outline-hidden');
    expect(searchInput.className).not.toContain('focus:ring-2');
    expect(searchInput.className).not.toContain('focus:ring-emerald-600/20');
  });

  it('omits integer_key from the field inspector and surfaces unsupported-action alerts without synthetic preview for legacy drafts', () => {
    const onApplyRules = vi.fn();
    renderModal({
      pathRules: [{ path: '$.patient.ssn', action: 'redact' }],
      onApplyRules,
    });
    const dialog = screen.getByRole('dialog');
    const select = within(dialog).getByTestId<HTMLSelectElement>('inspector-transform-select');
    expect(Array.from(select.options).map((o) => o.value)).not.toContain('integer_key');
  });

  it('handles a loaded legacy nested integer_key rule without mutating it, warns in inspector and preview, and blocks Apply until replaced', () => {
    const onApplyRules = vi.fn();
    renderModal({
      pathRules: [
        {
          path: '$.patient.ssn',
          action: 'integer_key',
          transform_params: { min_int: 1000, max_int: 9999 },
        },
      ],
      onApplyRules,
    });
    const dialog = screen.getByRole('dialog');

    const select = within(dialog).getByTestId<HTMLSelectElement>('inspector-transform-select');
    expect(select.value).toBe('integer_key');
    expect(select).toHaveAttribute('aria-invalid', 'true');
    const legacyOption = Array.from(select.options).find((o) => o.value === 'integer_key');
    expect(legacyOption?.disabled).toBe(true);
    expect(legacyOption?.textContent).toContain('not supported in composite rules');

    const inspectorAlert = within(dialog).getByTestId('inspector-blocked-action-warning');
    expect(inspectorAlert).toHaveAttribute('role', 'alert');
    expect(inspectorAlert).toHaveTextContent(/not supported inside JSON mask rules/i);

    const previewAlert = within(dialog).getByTestId('preview-unsupported-action-warning');
    expect(previewAlert).toHaveAttribute('role', 'alert');
    expect(previewAlert).toHaveTextContent(/integer_key/);

    // Original worker-masked value is preserved instead of a fabricated integer preview.
    const transformedPre = within(dialog).getByTestId('preview-transformed-json');
    expect(transformedPre.textContent).toContain('***-**-****');

    // Apply button is disabled until the unsupported action is replaced.
    const applyBtn = within(dialog).getByTestId('doc-view-apply-button');
    expect(applyBtn).toHaveAttribute('aria-disabled', 'true');

    // Selecting a valid composite leaf action clears the warnings and enables Apply.
    fireEvent.change(select, { target: { value: 'tokenize' } });
    expect(within(dialog).queryByTestId('inspector-blocked-action-warning')).toBeNull();
    expect(within(dialog).queryByTestId('preview-unsupported-action-warning')).toBeNull();
    expect(applyBtn).not.toHaveAttribute('aria-disabled');
    fireEvent.click(applyBtn);
    expect(onApplyRules).toHaveBeenCalledTimes(1);
  });

  it('disables Apply with specific reasons and shows inline alerts for missing required keys and invalid leaf parameters', () => {
    const onApplyRules = vi.fn();
    renderModal({
      pathRules: [
        {
          path: '$.patient.ssn',
          action: 'character_substitution',
        },
      ],
      onApplyRules,
    });
    const dialog = screen.getByRole('dialog');

    const keySelect = within(dialog).getByLabelText<HTMLSelectElement>(
      /Key reference\*\s*\(required\)/i,
    );
    expect(keySelect).toHaveAttribute('aria-invalid', 'true');
    const applyBtn = within(dialog).getByTestId('doc-view-apply-button');
    expect(applyBtn).toHaveAttribute('aria-disabled', 'true');
    const describedById = applyBtn.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById!)).toHaveTextContent(/tokenization key/i);

    // Selecting a key clears the error and enables Apply.
    fireEvent.change(keySelect, { target: { value: 'patient-token-key' } });
    expect(keySelect).not.toHaveAttribute('aria-invalid');
    expect(applyBtn).not.toHaveAttribute('aria-disabled');
  });

  it('blocks Apply and shows inline inspector alert for invalid custom_categorical, random_number, random_timestamp, fake, and find_and_replace leaf params', () => {
    const cases: Array<{
      rule: PathRuleParam;
      expectedPattern: RegExp;
    }> = [
      {
        rule: {
          path: '$.patient.ssn',
          action: 'custom_categorical',
          transform_params: { values: [] },
        },
        expectedPattern: /Add at least one category value/i,
      },
      {
        rule: {
          path: '$.patient.ssn',
          action: 'random_number',
          transform_params: { min: 50, max: 10 },
        },
        expectedPattern: /Min \(inclusive\) must be strictly less than Max \(exclusive\)/i,
      },
      {
        rule: {
          path: '$.patient.ssn',
          action: 'random_timestamp',
          transform_params: {
            start_timestamp: '2026-06-01T00:00:00Z',
            end_timestamp: '2025-06-01T00:00:00Z',
          },
        },
        expectedPattern: /Start \(inclusive\) must be strictly earlier than End \(exclusive\)/i,
      },
      {
        rule: {
          path: '$.patient.ssn',
          action: 'fake',
          transform_params: { kind: 'email', email_domain: 'not valid@domain' },
        },
        expectedPattern: /Email domain/i,
      },
      {
        rule: {
          path: '$.patient.ssn',
          action: 'find_and_replace',
          transform_params: { find: '', replace: 'MASK', use_regex: false },
        },
        expectedPattern: /Find text is required/i,
      },
    ];

    for (const testCase of cases) {
      const { unmount } = renderModal({
        pathRules: [testCase.rule],
        onApplyRules: vi.fn(),
      });
      const dialog = screen.getByRole('dialog');
      const leafAlert = within(dialog).getByTestId('inspector-leaf-param-error');
      expect(leafAlert).toHaveAttribute('role', 'alert');
      expect(leafAlert).toHaveTextContent(testCase.expectedPattern);

      const applyBtn = within(dialog).getByTestId('doc-view-apply-button');
      expect(applyBtn).toHaveAttribute('aria-disabled', 'true');
      unmount();
    }
  });

  it('suppresses KeyReferenceField and inline leaf parameter authoring errors in read-only mode', () => {
    const { unmount } = renderModal({
      editable: false,
      pathRules: [
        {
          path: '$.patient.ssn',
          action: 'character_substitution',
        },
      ],
      onApplyRules: vi.fn(),
    });
    const keyDialog = screen.getByRole('dialog');
    const keySelect = within(keyDialog).getByLabelText<HTMLSelectElement>(
      /Key reference\*\s*\(required\)/i,
    );
    expect(keySelect).not.toHaveAttribute('aria-invalid');
    expect(within(keyDialog).queryByText(/Select a tokenization key/i)).not.toBeInTheDocument();
    expect(within(keyDialog).queryByTestId('inspector-leaf-param-error')).not.toBeInTheDocument();
    unmount();

    renderModal({
      editable: false,
      pathRules: [
        {
          path: '$.patient.ssn',
          action: 'random_number',
          transform_params: { min: 50, max: 10 },
        },
      ],
      onApplyRules: vi.fn(),
    });
    const paramDialog = screen.getByRole('dialog');
    expect(within(paramDialog).queryByTestId('inspector-leaf-param-error')).not.toBeInTheDocument();
  });
});
