import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PolicyColumnRule, PolicyPreviewResponse, PolicyTableRule } from '../api/types';
import * as hooks from '../api/hooks';
import { TemplateEditorDrawer } from './TemplateEditorDrawer';

function makeTableRule(): PolicyTableRule {
  return {
    schema_name: 'dbo',
    table_name: 'patients',
    columns: [
      { column: 'first_name', action: 'fake', classification: 'phi.direct' },
      { column: 'last_name', action: 'fake', classification: 'phi.direct' },
      { column: 'ssn', action: 'keep', classification: 'phi.direct' },
      { column: 'legacy_col', action: 'drop', classification: 'public' },
      {
        column: 'email',
        action: 'template',
        classification: 'phi.direct',
        transform_params: {
          template: '{{ first_name | downcase }}.{{ last_name | downcase }}@example.test',
          preserve_nulls: true,
          on_null_reference: 'empty',
        },
      },
    ],
  };
}

function makePreviewResponse(): PolicyPreviewResponse {
  return {
    policy_id: 'pol-1',
    snapshot_id: 'snap-1',
    schema_name: 'dbo',
    table_name: 'patients',
    sample_source: 'synthetic',
    total_cached_rows: 2,
    matched_rows: 2,
    audit_entry_id: null,
    columns: [
      {
        column: 'email',
        action: 'template',
        classification: 'phi.direct',
        logical_type: 'utf8',
        key_name: null,
        sample_source: 'synthetic',
        dropped: false,
        warnings: [],
        samples: [
          { input: 'real@clinic.org', output: 'maya.patel@example.test' },
          { input: 'other@clinic.org', output: 'liam.chen@example.test' },
        ],
      },
    ],
    rows: [
      {
        row_index: 0,
        excluded: false,
        cells: {
          first_name: { input: 'Jane', output: 'Maya', dropped: false, overridden: false },
          last_name: { input: 'Doe', output: 'Patel', dropped: false, overridden: false },
          email: {
            input: 'real@clinic.org',
            output: 'maya.patel@example.test',
            dropped: false,
            overridden: false,
          },
        },
      },
      {
        row_index: 1,
        excluded: false,
        cells: {
          first_name: { input: 'John', output: 'Liam', dropped: false, overridden: false },
          last_name: { input: 'Smith', output: 'Chen', dropped: false, overridden: false },
          email: {
            input: 'other@clinic.org',
            output: 'liam.chen@example.test',
            dropped: false,
            overridden: false,
          },
        },
      },
    ],
  };
}

function renderDrawer(overrides?: {
  tableRule?: PolicyTableRule;
  columnRule?: PolicyColumnRule;
  editable?: boolean;
  onApply?: (patch: Partial<PolicyColumnRule>) => void;
  onClose?: () => void;
}) {
  const tableRule = overrides?.tableRule ?? makeTableRule();
  const columnRule = overrides?.columnRule ?? tableRule.columns.find((c) => c.column === 'email')!;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onApply = overrides?.onApply ?? vi.fn();
  const onClose = overrides?.onClose ?? vi.fn();

  const view = render(
    <QueryClientProvider client={queryClient}>
      <TemplateEditorDrawer
        policyId="pol-1"
        snapshotId="snap-1"
        environment="lower-env"
        tableRule={tableRule}
        columnRule={columnRule}
        editable={overrides?.editable ?? true}
        canPreview={true}
        onApply={onApply}
        onClose={onClose}
      />
    </QueryClientProvider>,
  );

  return { ...view, onApply, onClose };
}

describe('TemplateEditorDrawer', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(hooks, 'previewPolicyColumns').mockResolvedValue(makePreviewResponse());
  });

  it('renders template editor, evaluation order chips, and live row-aligned preview', async () => {
    renderDrawer();

    expect(screen.getByText('email')).toBeInTheDocument();
    expect(screen.getByText(/template · phi\.direct/i)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /Template expression/i })).toHaveValue(
      '{{ first_name | downcase }}.{{ last_name | downcase }}@example.test',
    );

    // Evaluation-order chips and preview table headers show first_name and last_name
    expect(screen.getAllByText('first_name').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('last_name').length).toBeGreaterThanOrEqual(2);

    // Debounced live preview populates row-aligned sibling + protected output cells
    await waitFor(() => {
      expect(screen.getByText('maya.patel@example.test')).toBeInTheDocument();
    });
    expect(screen.getByText('Maya')).toBeInTheDocument();
    expect(screen.getByText('Patel')).toBeInTheDocument();
  });

  it('inserts sibling columns and Liquid filters and applies updated transform_params', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    renderDrawer({ onApply });

    // Open filter picker and verify 19 filters are available
    await user.click(screen.getByRole('button', { name: /Filters \(19\)/i }));
    expect(screen.getByText('url_encode')).toBeInTheDocument();
    expect(screen.getByText(/truncatewords/i)).toBeInTheDocument();

    // Change on_null_reference to propagate_null
    const nullRefSelect = screen.getByRole('combobox', { name: /On Null Reference/i });
    await user.selectOptions(nullRefSelect, 'propagate_null');

    // Apply button submits sanitized template transform_params
    await user.click(screen.getByRole('button', { name: /Apply template/i }));
    expect(onApply).toHaveBeenCalledWith({
      action: 'template',
      key_name: null,
      preset_id: null,
      transform_params: {
        template: '{{ first_name | downcase }}.{{ last_name | downcase }}@example.test',
        preserve_nulls: true,
        on_null_reference: 'propagate_null',
      },
    });
  });

  it('disables Apply and shows inline error when referencing unsafe lower-env sibling or invalid syntax', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.clear(editor);
    await user.type(editor, '{{{{ ssn }}@example.test');

    expect(screen.getByText(/Lower-env guardrail/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply template/i })).toBeDisabled();
  });

  it('activates sibling column options with Enter and Space keys', async () => {
    const user = userEvent.setup();
    renderDrawer({
      columnRule: {
        column: 'email',
        action: 'template',
        classification: 'phi.direct',
        transform_params: { template: '', preserve_nulls: true, on_null_reference: 'empty' },
      },
    });

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    const insertBtn = screen.getByRole('button', { name: /Insert column/i });

    // Open column listbox and activate first_name option with Enter
    await user.click(insertBtn);
    const firstNameOpt = screen.getByRole('option', { name: /first_name/i });
    firstNameOpt.focus();
    await user.keyboard('{Enter}');
    expect(editor).toHaveValue('{{ first_name }}');

    // Open column listbox again and activate last_name option with Space
    await user.click(insertBtn);
    const lastNameOpt = screen.getByRole('option', { name: /last_name/i });
    lastNameOpt.focus();
    await user.keyboard(' ');
    expect(editor).toHaveValue('{{ first_name }}{{ last_name }}');
  });

  it('renders a keyboard-focusable scrollable drawer body via SlideOverDrawer slots', () => {
    renderDrawer();

    const bodyRegion = screen.getByRole('region', { name: /Template Editor/i });
    expect(bodyRegion).toHaveAttribute('tabindex', '0');
    expect(bodyRegion).toContainElement(
      screen.getByRole('combobox', { name: /Template expression/i }),
    );
  });

  it('closes only the filter picker on Escape or Close button and restores focus to Filters', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDrawer({ onClose });

    const filtersBtn = screen.getByRole('button', { name: /Filters \(19\)/i });
    await user.click(filtersBtn);

    const filterRegion = screen.getByRole('region', { name: /Liquid filter picker/i });
    expect(filterRegion).toBeInTheDocument();

    // Pressing Escape inside the filter picker closes only the picker, not the drawer
    const searchInput = screen.getByRole('textbox', { name: /Search Liquid filters/i });
    searchInput.focus();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('region', { name: /Liquid filter picker/i })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(filtersBtn).toHaveFocus();

    // Closing via the close button also restores focus to Filters
    await user.click(filtersBtn);
    const closePickerBtn = screen.getByRole('button', { name: /Close filter picker/i });
    await user.click(closePickerBtn);

    expect(screen.queryByRole('region', { name: /Liquid filter picker/i })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(filtersBtn).toHaveFocus();
  });

  it('closes only the column listbox on Escape and restores focus to the template editor', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDrawer({ onClose });

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.click(screen.getByRole('button', { name: /Insert column/i }));
    const firstOpt = screen.getByRole('option', { name: /first_name/i });
    firstOpt.focus();
    await user.keyboard('{Escape}');

    expect(
      screen.queryByRole('listbox', { name: /Sibling column suggestions/i }),
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(editor).toHaveFocus();
  });

  it('closes only the popover on Escape after opening Insert column or Filters triggers', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDrawer({ onClose });

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    const insertBtn = screen.getByRole('button', { name: /Insert column/i });
    const filtersBtn = screen.getByRole('button', { name: /Filters \(19\)/i });

    // Open column listbox via Insert column: focus moves to textarea, Escape closes only the listbox
    await user.click(insertBtn);
    expect(
      screen.getByRole('listbox', { name: /Sibling column suggestions/i }),
    ).toBeInTheDocument();
    expect(editor).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('listbox', { name: /Sibling column suggestions/i }),
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(editor).toHaveFocus();

    // Open filter picker via click/Enter: focus moves to search input, Escape restores focus to Filters
    await user.click(filtersBtn);
    expect(screen.getByRole('region', { name: /Liquid filter picker/i })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /Search Liquid filters/i })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /Liquid filter picker/i })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(filtersBtn).toHaveFocus();
  });

  it('restores focus to the template editor when Reset unmounts', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.type(editor, 'x');

    const resetBtn = screen.getByRole('button', { name: /Reset/i });
    resetBtn.focus();
    await user.click(resetBtn);

    expect(screen.queryByRole('button', { name: /Reset/i })).not.toBeInTheDocument();
    expect(editor).toHaveFocus();
  });

  it('keeps keyboard focus on Refresh while preview request is pending', async () => {
    let resolvePreview!: (res: PolicyPreviewResponse) => void;
    vi.spyOn(hooks, 'previewPolicyColumns').mockImplementation(
      () =>
        new Promise<PolicyPreviewResponse>((resolve) => {
          resolvePreview = resolve;
        }),
    );

    const user = userEvent.setup();
    renderDrawer();

    const refreshBtn = screen.getByRole('button', { name: /Refresh/i });
    refreshBtn.focus();
    await user.click(refreshBtn);

    expect(refreshBtn).toHaveFocus();
    expect(refreshBtn).not.toBeDisabled();
    expect(refreshBtn).toHaveAttribute('aria-disabled', 'true');
    expect(refreshBtn).toHaveAttribute('aria-busy', 'true');

    resolvePreview(makePreviewResponse());
    await waitFor(() => {
      expect(refreshBtn).not.toHaveAttribute('aria-busy', 'true');
    });
  });

  it('exposes disclosure, combobox, validation, table scope, and live status ARIA semantics', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const insertBtn = screen.getByRole('button', { name: /Insert column/i });
    const filtersBtn = screen.getByRole('button', { name: /Filters \(19\)/i });
    const editor = screen.getByRole('combobox', { name: /Template expression/i });

    // Closed disclosure & combobox state
    expect(insertBtn).toHaveAttribute('aria-expanded', 'false');
    expect(insertBtn).not.toHaveAttribute('aria-controls');
    expect(filtersBtn).toHaveAttribute('aria-expanded', 'false');
    expect(filtersBtn).not.toHaveAttribute('aria-controls');
    expect(editor).toHaveAttribute('aria-autocomplete', 'list');
    expect(editor).toHaveAttribute('aria-haspopup', 'listbox');
    expect(editor).toHaveAttribute('aria-expanded', 'false');
    expect(editor).toHaveAttribute('aria-invalid', 'false');
    expect(editor).toHaveAttribute('aria-describedby');

    // Open column listbox and verify combobox + option IDs
    await user.click(insertBtn);
    const listbox = screen.getByRole('listbox', { name: /Sibling column suggestions/i });
    const firstOption = screen.getByRole('option', { name: /first_name/i });
    expect(insertBtn).toHaveAttribute('aria-expanded', 'true');
    expect(insertBtn).toHaveAttribute('aria-controls', listbox.id);
    expect(editor).toHaveAttribute('aria-expanded', 'true');
    expect(editor).toHaveAttribute('aria-controls', listbox.id);
    expect(firstOption.id).toBeTruthy();
    expect(editor).toHaveAttribute('aria-activedescendant', firstOption.id);

    // Open filter picker and verify region + disclosure link
    await user.click(filtersBtn);
    const filterRegion = screen.getByRole('region', { name: /Liquid filter picker/i });
    expect(filtersBtn).toHaveAttribute('aria-expanded', 'true');
    expect(filtersBtn).toHaveAttribute('aria-controls', filterRegion.id);
    await user.click(screen.getByRole('button', { name: /Close filter picker/i }));

    // Preview table headers have scope="col"
    const columnHeaders = screen.getAllByRole('columnheader');
    expect(columnHeaders.length).toBeGreaterThanOrEqual(3);
    for (const th of columnHeaders) {
      expect(th).toHaveAttribute('scope', 'col');
    }

    // Valid-template banner and preview status use persistent role="status"
    const statuses = screen.getAllByRole('status');
    expect(
      statuses.some((el) => /Valid template · 2 sibling references/i.test(el.textContent ?? '')),
    ).toBe(true);
    await waitFor(() => {
      expect(
        screen
          .getAllByRole('status')
          .some((el) => /Showing 2 preview rows\./i.test(el.textContent ?? '')),
      ).toBe(true);
    });

    // Persistent polite validation container is mounted even while valid, with zero role="alert".
    const politeValidationRegion = document.querySelector<HTMLElement>(
      '[id$="-validation-error"][aria-live="polite"][aria-atomic="true"]',
    );
    expect(politeValidationRegion).toBeInTheDocument();
    expect(politeValidationRegion).toHaveTextContent('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Invalid state populates the persistent polite container, links via aria-describedby, and sets aria-invalid="true" without role="alert".
    await user.clear(editor);
    await user.type(editor, '{{{{ ssn }}@example.test');
    expect(document.getElementById(politeValidationRegion!.id)).toBe(politeValidationRegion);
    expect(politeValidationRegion).toHaveAttribute('aria-live', 'polite');
    expect(politeValidationRegion).toHaveAttribute('aria-atomic', 'true');
    expect(politeValidationRegion).not.toHaveAttribute('role', 'alert');
    expect(politeValidationRegion).toHaveTextContent(/Lower-env guardrail/i);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(editor).toHaveAttribute('aria-invalid', 'true');
    expect(editor.getAttribute('aria-describedby')).toContain(politeValidationRegion!.id);
  });

  it('closes directly without confirmation when clean or read-only', async () => {
    const user = userEvent.setup();
    const onCloseClean = vi.fn();
    const { unmount } = renderDrawer({ onClose: onCloseClean });

    await user.click(screen.getByRole('button', { name: /Close template editor/i }));
    await user.click(screen.getByRole('button', { name: /^Cancel$/i }));
    await user.keyboard('{Escape}');
    const drawerDialog = screen.getByRole('dialog', { name: /Template Editor/i });
    fireEvent.mouseDown(drawerDialog.parentElement!);

    expect(onCloseClean).toHaveBeenCalledTimes(4);
    expect(
      screen.queryByRole('dialog', { name: /Unsaved template changes/i }),
    ).not.toBeInTheDocument();
    unmount();

    const onCloseReadOnly = vi.fn();
    renderDrawer({ editable: false, onClose: onCloseReadOnly });
    await user.click(screen.getByRole('button', { name: /^Cancel$/i }));
    expect(onCloseReadOnly).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('dialog', { name: /Unsaved template changes/i }),
    ).not.toBeInTheDocument();
  });

  it('guards Escape, backdrop click, header close, and Cancel with UnsavedChangesDialog when dirty', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDrawer({ onClose });

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.type(editor, '!');

    // 1. Escape while focused in editor opens UnsavedChangesDialog; Escape in dialog restores editor focus
    await user.keyboard('{Escape}');
    const confirmDialog = screen.getByRole('dialog', { name: /Unsaved template changes/i });
    expect(confirmDialog).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /Unsaved template changes/i }),
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(editor).toHaveFocus();
    expect(editor).toHaveValue(
      '{{ first_name | downcase }}.{{ last_name | downcase }}@example.test!',
    );

    // 2. Backdrop click opens UnsavedChangesDialog; Stay keeps drawer open and edits intact
    const drawerDialog = screen.getByRole('dialog', { name: /Template Editor/i });
    fireEvent.mouseDown(drawerDialog.parentElement!);
    const backdropConfirm = screen.getByRole('dialog', { name: /Unsaved template changes/i });
    await user.click(within(backdropConfirm).getByRole('button', { name: /^Stay$/i }));
    expect(
      screen.queryByRole('dialog', { name: /Unsaved template changes/i }),
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // 3. Header close button opens UnsavedChangesDialog
    await user.click(screen.getByRole('button', { name: /Close template editor/i }));
    expect(screen.getByRole('dialog', { name: /Unsaved template changes/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Stay$/i }));

    // 4. Footer Cancel button opens UnsavedChangesDialog; Discard changes closes without applying
    await user.click(screen.getByRole('button', { name: /^Cancel$/i }));
    const cancelConfirm = screen.getByRole('dialog', { name: /Unsaved template changes/i });
    await user.click(within(cancelConfirm).getByRole('button', { name: /Discard changes/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports Apply and close when valid and disables it with a reason when invalid', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    renderDrawer({ onApply, onClose });

    const editor = screen.getByRole('combobox', { name: /Template expression/i });

    // Invalid dirty expression disables Apply and close with validation reason
    await user.clear(editor);
    await user.type(editor, '{{{{ ssn }}@example.test');
    await user.click(screen.getByRole('button', { name: /^Cancel$/i }));

    const invalidDialog = screen.getByRole('dialog', { name: /Unsaved template changes/i });
    const disabledApplyBtn = within(invalidDialog).getByRole('button', {
      name: /Apply and close/i,
    });
    expect(disabledApplyBtn).not.toBeDisabled();
    expect(disabledApplyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(disabledApplyBtn).toHaveAccessibleDescription(/Lower-env guardrail/i);
    expect(
      within(invalidDialog).getAllByText(/Lower-env guardrail/i).length,
    ).toBeGreaterThanOrEqual(1);

    // Stay, fix the template to a valid expression, then choose Apply and close
    await user.click(within(invalidDialog).getByRole('button', { name: /^Stay$/i }));
    await user.clear(editor);
    await user.type(editor, '{{{{ first_name | downcase }}@clinic.test');
    await user.click(screen.getByRole('button', { name: /^Cancel$/i }));

    const validDialog = screen.getByRole('dialog', { name: /Unsaved template changes/i });
    const applyAndCloseBtn = within(validDialog).getByRole('button', {
      name: /Apply and close/i,
    });
    expect(applyAndCloseBtn).toBeEnabled();
    await user.click(applyAndCloseBtn);

    expect(onApply).toHaveBeenCalledWith({
      action: 'template',
      key_name: null,
      preset_id: null,
      transform_params: {
        template: '{{ first_name | downcase }}@clinic.test',
        preserve_nulls: true,
        on_null_reference: 'empty',
      },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes open popovers on Escape before triggering UnsavedChangesDialog when dirty', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDrawer({ onClose });

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.type(editor, '!');

    await user.click(screen.getByRole('button', { name: /Filters \(19\)/i }));
    expect(screen.getByRole('region', { name: /Liquid filter picker/i })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /Liquid filter picker/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', { name: /Unsaved template changes/i }),
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('aborts superseded preview requests, ignores out-of-order responses, and aborts on invalidation or unmount', async () => {
    const calls: Array<{
      signal: AbortSignal | undefined;
      resolve: (res: PolicyPreviewResponse) => void;
      reject: (err: unknown) => void;
    }> = [];

    vi.spyOn(hooks, 'previewPolicyColumns').mockImplementation(
      (_policyId, _body, signal) =>
        new Promise<PolicyPreviewResponse>((resolve, reject) => {
          calls.push({ signal, resolve, reject });
        }),
    );

    const user = userEvent.setup();
    const { unmount } = renderDrawer();

    // Trigger first preview immediately via Refresh
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]!.signal!.aborted).toBe(false);

    // Edit expression while request 1 is in flight -> request 1 is aborted immediately
    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.type(editor, '.v2');
    expect(calls[0]!.signal!.aborted).toBe(true);

    // Click Refresh for the newer expression
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.signal!.aborted).toBe(false);

    // Resolve request 2 (newer) first
    const newerResp = makePreviewResponse();
    newerResp.rows[0]!.cells.email!.output = 'newer@example.test';
    calls[1]!.resolve(newerResp);

    await waitFor(() => {
      expect(screen.getByText('newer@example.test')).toBeInTheDocument();
    });

    // Late resolution of superseded request 1 must NOT overwrite request 2
    const staleResp = makePreviewResponse();
    staleResp.rows[0]!.cells.email!.output = 'stale-overwrite@example.test';
    calls[0]!.resolve(staleResp);

    await waitFor(() => {
      expect(screen.getByText('newer@example.test')).toBeInTheDocument();
    });
    expect(screen.queryByText('stale-overwrite@example.test')).not.toBeInTheDocument();

    // Start request 3 via edit + Refresh, then make expression invalid -> aborts request 3
    await user.type(editor, '3');
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    expect(calls).toHaveLength(3);
    expect(calls[2]!.signal!.aborted).toBe(false);

    await user.clear(editor);
    await user.type(editor, '{{{{ ssn }}');
    expect(calls[2]!.signal!.aborted).toBe(true);

    // Fix expression, trigger request 4, then unmount -> aborts request 4
    await user.clear(editor);
    await user.type(editor, '{{{{ first_name }}');
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    expect(calls).toHaveLength(4);
    expect(calls[3]!.signal!.aborted).toBe(false);

    unmount();
    expect(calls[3]!.signal!.aborted).toBe(true);
  });

  it('ignores aborted errors and shows an error banner while clearing stale rows on active preview failure', async () => {
    const calls: Array<{
      signal: AbortSignal | undefined;
      resolve: (res: PolicyPreviewResponse) => void;
      reject: (err: unknown) => void;
    }> = [];

    vi.spyOn(hooks, 'previewPolicyColumns').mockImplementation(
      (_policyId, _body, signal) =>
        new Promise<PolicyPreviewResponse>((resolve, reject) => {
          calls.push({ signal, resolve, reject });
        }),
    );

    const user = userEvent.setup();
    renderDrawer();

    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    calls[0]!.resolve(makePreviewResponse());
    await waitFor(() => {
      expect(screen.getByText('maya.patel@example.test')).toBeInTheDocument();
    });

    // Trigger request 2, then supersede it with request 3 and reject request 2 as aborted
    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.type(editor, '1');
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    expect(calls).toHaveLength(2);

    await user.type(editor, '2');
    expect(calls[1]!.signal!.aborted).toBe(true);
    calls[1]!.reject(new DOMException('The operation was aborted.', 'AbortError'));

    // Aborted error must not display an alert banner
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Active request 3 fails -> error banner displays and stale rows are cleared
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    expect(calls).toHaveLength(3);
    calls[2]!.reject(new Error('Preview service temporarily unavailable'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        /Preview unavailable: Preview service temporarily unavailable/i,
      );
    });
    expect(screen.queryByText('maya.patel@example.test')).not.toBeInTheDocument();
  });

  it('dims stale rows with a pending placeholder for newly referenced columns instead of NULL until the matching response arrives', async () => {
    const tableRule = makeTableRule();
    tableRule.columns.splice(2, 0, {
      column: 'city',
      action: 'fake',
      classification: 'public',
    });

    const calls: Array<{
      resolve: (res: PolicyPreviewResponse) => void;
    }> = [];

    vi.spyOn(hooks, 'previewPolicyColumns').mockImplementation(
      () =>
        new Promise<PolicyPreviewResponse>((resolve) => {
          calls.push({ resolve });
        }),
    );

    const user = userEvent.setup();
    renderDrawer({ tableRule });

    // Load initial preview with first_name and last_name only
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    calls[0]!.resolve(makePreviewResponse());
    await waitFor(() => {
      expect(screen.getByText('maya.patel@example.test')).toBeInTheDocument();
    });

    // Reference a new sibling column `city` not yet present in stale preview rows
    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.type(editor, ' ({{{{ city }})');

    // Stale preview table is dimmed, marked aria-busy, shows inline updating indicator, and renders Pending… (not NULL)
    const previewTable = screen.getByRole('table', { name: 'Live row-aligned template preview' });
    expect(previewTable).toHaveAttribute('aria-busy', 'true');
    expect(previewTable.querySelector('tbody')).toHaveClass('opacity-60');
    expect(screen.getByText(/Updating preview…/i)).toBeInTheDocument();
    expect(screen.getAllByText('Pending…')).toHaveLength(2);
    expect(screen.queryByText('NULL')).not.toBeInTheDocument();

    // Trigger refresh and resolve with `city` present (one value, one explicit null)
    await user.click(screen.getByRole('button', { name: /Refresh/i }));
    expect(calls).toHaveLength(2);

    const updatedResp = makePreviewResponse();
    updatedResp.rows[0]!.cells.city = {
      input: 'Boston',
      output: 'Austin',
      dropped: false,
      overridden: false,
    };
    updatedResp.rows[1]!.cells.city = {
      input: null,
      output: null,
      dropped: false,
      overridden: false,
    };
    updatedResp.rows[0]!.cells.email!.output = 'maya.patel@example.test (Austin)';
    updatedResp.rows[1]!.cells.email!.output = 'liam.chen@example.test ()';
    calls[1]!.resolve(updatedResp);

    await waitFor(() => {
      expect(screen.getByText('Austin')).toBeInTheDocument();
    });
    expect(previewTable).not.toHaveAttribute('aria-busy');
    expect(previewTable.querySelector('tbody')).not.toHaveClass('opacity-60');
    expect(screen.queryByText(/Updating preview…/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Pending…')).not.toBeInTheDocument();
    expect(screen.getAllByText('NULL')).toHaveLength(1);
  });

  it('focuses textarea on Insert column open, preserves caret, supports arrow-key selection, and keeps focus on trigger when toggling closed', async () => {
    const user = userEvent.setup();
    renderDrawer({
      columnRule: {
        column: 'email',
        action: 'template',
        classification: 'phi.direct',
        transform_params: {
          template: 'prefix-suffix',
          preserve_nulls: true,
          on_null_reference: 'empty',
        },
      },
    });

    const editor = screen.getByRole<HTMLTextAreaElement>('combobox', {
      name: /Template expression/i,
    });
    const insertBtn = screen.getByRole('button', { name: /Insert column/i });

    // Place caret between "prefix-" and "suffix"
    editor.focus();
    editor.setSelectionRange(7, 7);

    // Click Insert column -> focuses textarea at preserved caret and allows immediate ArrowDown + Enter
    await user.click(insertBtn);
    expect(
      screen.getByRole('listbox', { name: /Sibling column suggestions/i }),
    ).toBeInTheDocument();
    expect(editor).toHaveFocus();
    expect(editor.selectionStart).toBe(7);

    await user.keyboard('{ArrowDown}{Enter}');
    expect(editor).toHaveValue('prefix-{{ last_name }}suffix');
    expect(
      screen.queryByRole('listbox', { name: /Sibling column suggestions/i }),
    ).not.toBeInTheDocument();

    // Open again, then toggle closed via Insert column -> focus stays on Insert column
    await user.click(insertBtn);
    expect(
      screen.getByRole('listbox', { name: /Sibling column suggestions/i }),
    ).toBeInTheDocument();
    expect(editor).toHaveFocus();

    await user.click(insertBtn);
    expect(
      screen.queryByRole('listbox', { name: /Sibling column suggestions/i }),
    ).not.toBeInTheDocument();
    expect(insertBtn).toHaveFocus();
  });

  it('dismisses both popovers on outside click without stealing focus from the clicked target', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const insertBtn = screen.getByRole('button', { name: /Insert column/i });
    const filtersBtn = screen.getByRole('button', { name: /Filters \(19\)/i });
    const nullRefSelect = screen.getByRole('combobox', { name: /On Null Reference/i });

    // Column listbox dismisses on outside click and leaves focus on clicked target
    await user.click(insertBtn);
    expect(
      screen.getByRole('listbox', { name: /Sibling column suggestions/i }),
    ).toBeInTheDocument();
    await user.click(nullRefSelect);
    expect(
      screen.queryByRole('listbox', { name: /Sibling column suggestions/i }),
    ).not.toBeInTheDocument();
    expect(nullRefSelect).toHaveFocus();

    // Filter picker dismisses on outside click and leaves focus on clicked target
    await user.click(filtersBtn);
    expect(screen.getByRole('region', { name: /Liquid filter picker/i })).toBeInTheDocument();
    await user.click(nullRefSelect);
    expect(screen.queryByRole('region', { name: /Liquid filter picker/i })).not.toBeInTheDocument();
    expect(nullRefSelect).toHaveFocus();

    // Clicking Filters toggle while open closes it without reopening
    await user.click(filtersBtn);
    expect(screen.getByRole('region', { name: /Liquid filter picker/i })).toBeInTheDocument();
    await user.click(filtersBtn);
    expect(screen.queryByRole('region', { name: /Liquid filter picker/i })).not.toBeInTheDocument();
    expect(filtersBtn).toHaveFocus();
  });

  it('renders an empty state with Clear search when no Liquid filters match and restores focus to search input', async () => {
    const user = userEvent.setup();
    renderDrawer();

    await user.click(screen.getByRole('button', { name: /Filters \(19\)/i }));
    const searchInput = screen.getByRole('textbox', { name: /Search Liquid filters/i });

    await user.type(searchInput, 'zzz_no_match');
    expect(screen.getByText(/No filters match/i)).toBeInTheDocument();
    expect(screen.queryByText('downcase')).not.toBeInTheDocument();

    const clearBtn = screen.getByRole('button', { name: /Clear search/i });
    await user.click(clearBtn);

    expect(searchInput).toHaveValue('');
    expect(searchInput).toHaveFocus();
    expect(screen.getByText('downcase')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /Liquid filter picker/i })).toBeInTheDocument();
  });

  it('displays formatted action labels on dependency chips and plain-language dependency copy', async () => {
    const user = userEvent.setup();
    const tableRule = makeTableRule();
    tableRule.columns.push({
      column: 'birth_date',
      action: 'date_shift',
      classification: 'phi.direct',
    });
    const columnRule: PolicyColumnRule = {
      column: 'email',
      action: 'template',
      classification: 'phi.direct',
      transform_params: {
        template: '{{ first_name | downcase }}.{{ birth_date }}@example.test',
        preserve_nulls: true,
        on_null_reference: 'empty',
      },
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TemplateEditorDrawer
          policyId="pol-1"
          snapshotId="snap-1"
          environment="lower-env"
          tableRule={tableRule}
          columnRule={columnRule}
          editable={true}
          canPreview={true}
          onApply={vi.fn()}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // Valid dependency badge & privacy notice use plain language (no DAG jargon)
    expect(screen.getByText('Dependencies valid')).toBeInTheDocument();
    expect(screen.queryByText('DAG validated')).not.toBeInTheDocument();
    expect(screen.getByText(/in dependency order/i)).toBeInTheDocument();
    expect(screen.queryByText(/in DAG order/i)).not.toBeInTheDocument();

    // Dependency chips and target badge use formatted action labels
    expect(screen.getByText('Fake')).toBeInTheDocument();
    expect(screen.getByText('Date shift')).toBeInTheDocument();
    expect(screen.getByText('Template')).toBeInTheDocument();
    expect(screen.queryByText('date_shift')).not.toBeInTheDocument();

    // Invalid state shows plain-language badge
    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    await user.clear(editor);
    await user.type(editor, '{{{{ ssn }}@example.test');
    expect(screen.getByText('Invalid dependencies')).toBeInTheDocument();
    expect(screen.queryByText('Invalid DAG')).not.toBeInTheDocument();
  });

  it('keeps only role="option" children with tabIndex=-1 inside listbox and unmounts listbox on zero matches', async () => {
    const user = userEvent.setup();
    renderDrawer({
      columnRule: {
        column: 'email',
        action: 'template',
        classification: 'phi.direct',
        transform_params: { template: '', preserve_nulls: true, on_null_reference: 'empty' },
      },
    });

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    const insertBtn = screen.getByRole('button', { name: /Insert column/i });

    await user.click(insertBtn);
    const listbox = screen.getByRole('listbox', { name: /Sibling column suggestions/i });
    const directChildren = Array.from(listbox.children);
    expect(directChildren.length).toBeGreaterThan(0);
    for (const child of directChildren) {
      expect(child).toHaveAttribute('role', 'option');
      expect(child).toHaveAttribute('tabindex', '-1');
    }

    // Header text renders in the floating popup, outside role="listbox"
    const headerText = screen.getByText(/Sibling columns in patients/i);
    expect(listbox).not.toContainElement(headerText);

    // Zero matches unmount role="listbox" and clear aria-controls / aria-expanded
    await user.type(editor, '{{{{ zzz_no_match');
    expect(
      screen.queryByRole('listbox', { name: /Sibling column suggestions/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/No matching non-dropped sibling columns\./i)).toBeInTheDocument();
    expect(editor).toHaveAttribute('aria-expanded', 'false');
    expect(editor).not.toHaveAttribute('aria-controls');
    expect(editor).not.toHaveAttribute('aria-activedescendant');
    expect(insertBtn).toHaveAttribute('aria-expanded', 'false');
    expect(insertBtn).not.toHaveAttribute('aria-controls');
  });

  it('closes column autocomplete on Tab without trapping focus in populated, blocked, and empty states', async () => {
    const user = userEvent.setup();
    renderDrawer({
      columnRule: {
        column: 'email',
        action: 'template',
        classification: 'phi.direct',
        transform_params: { template: '', preserve_nulls: true, on_null_reference: 'empty' },
      },
    });

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    const insertBtn = screen.getByRole('button', { name: /Insert column/i });

    // Populated state: Tab closes listbox and advances focus past options without inserting
    await user.click(insertBtn);
    expect(
      screen.getByRole('listbox', { name: /Sibling column suggestions/i }),
    ).toBeInTheDocument();
    expect(editor).toHaveFocus();

    await user.tab();
    expect(
      screen.queryByRole('listbox', { name: /Sibling column suggestions/i }),
    ).not.toBeInTheDocument();
    expect(editor).toHaveValue('');
    expect(editor).not.toHaveFocus();

    // Blocked-option state: Tab still closes listbox and advances focus
    await user.click(insertBtn);
    await user.keyboard('{ArrowDown}{ArrowDown}'); // highlights lower-env blocked `ssn`
    const ssnOption = screen.getByRole('option', { name: /ssn/i });
    expect(ssnOption).toHaveAttribute('aria-selected', 'true');
    expect(ssnOption).toBeDisabled();

    await user.tab();
    expect(
      screen.queryByRole('listbox', { name: /Sibling column suggestions/i }),
    ).not.toBeInTheDocument();
    expect(editor).not.toHaveFocus();

    // Empty state: Tab closes the empty popup and advances focus
    await user.clear(editor);
    await user.type(editor, '{{{{ zzz_no_match');
    expect(screen.getByText(/No matching non-dropped sibling columns\./i)).toBeInTheDocument();

    await user.tab();
    expect(
      screen.queryByText(/No matching non-dropped sibling columns\./i),
    ).not.toBeInTheDocument();
    expect(editor).not.toHaveFocus();
  });

  it('moves focus to the filter search input when Filters (19) opens', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const filtersBtn = screen.getByRole('button', { name: /Filters \(19\)/i });
    await user.click(filtersBtn);

    const searchInput = screen.getByRole('textbox', { name: /Search Liquid filters/i });
    expect(searchInput).toHaveFocus();
  });

  it('uses focus-ring-visible without focus:outline-hidden on form controls and high-contrast error border when invalid', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const editor = screen.getByRole('combobox', { name: /Template expression/i });
    const nullRefSelect = screen.getByRole('combobox', { name: /On Null Reference/i });

    expect(editor).toHaveClass('focus-ring-visible', 'border-outline');
    expect(editor).not.toHaveClass('focus:outline-hidden');
    expect(editor).toHaveAttribute('aria-invalid', 'false');

    expect(nullRefSelect).toHaveClass('focus-ring-visible', 'border-outline');
    expect(nullRefSelect).not.toHaveClass('focus:outline-hidden');

    // Open filter picker and verify search input and 28x28px close button classes
    const filtersBtn = screen.getByRole('button', { name: /Filters \(19\)/i });
    await user.click(filtersBtn);

    const searchInput = screen.getByRole('textbox', { name: /Search Liquid filters/i });
    expect(searchInput).toHaveClass('focus-ring-visible', 'border-outline');
    expect(searchInput).not.toHaveClass('focus:outline-hidden');

    const closePickerBtn = screen.getByRole('button', { name: /Close filter picker/i });
    expect(closePickerBtn).toHaveClass('h-7', 'w-7', 'shrink-0');
    expect(closePickerBtn).toHaveAttribute('aria-label', 'Close filter picker');

    // Clicking close restores focus to Filters; Escape also restores focus to Filters
    await user.click(closePickerBtn);
    expect(screen.queryByRole('region', { name: /Liquid filter picker/i })).not.toBeInTheDocument();
    expect(filtersBtn).toHaveFocus();

    await user.click(filtersBtn);
    expect(screen.getByRole('textbox', { name: /Search Liquid filters/i })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('region', { name: /Liquid filter picker/i })).not.toBeInTheDocument();
    expect(filtersBtn).toHaveFocus();

    // Invalid template expression applies border-rose-600 and aria-invalid="true"
    await user.clear(editor);
    await user.type(editor, '{{{{ ssn }}@example.test');
    expect(editor).toHaveClass('border-rose-600', 'focus-ring-visible');
    expect(editor).not.toHaveClass('focus:outline-hidden');
    expect(editor).toHaveAttribute('aria-invalid', 'true');
  });
});
