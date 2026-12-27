import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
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
  columnRule?: PolicyColumnRule;
  onApply?: (patch: Partial<PolicyColumnRule>) => void;
  onClose?: () => void;
}) {
  const tableRule = makeTableRule();
  const columnRule = overrides?.columnRule ?? tableRule.columns.find((c) => c.column === 'email')!;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onApply = overrides?.onApply ?? vi.fn();
  const onClose = overrides?.onClose ?? vi.fn();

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
        onApply={onApply}
        onClose={onClose}
      />
    </QueryClientProvider>,
  );

  return { onApply, onClose };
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

    // Open filter picker via click/Enter and press Escape while focus remains on Filters
    await user.click(filtersBtn);
    expect(screen.getByRole('region', { name: /Liquid filter picker/i })).toBeInTheDocument();
    expect(filtersBtn).toHaveFocus();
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

    // Invalid state links validation alert via aria-describedby and sets aria-invalid="true"
    await user.clear(editor);
    await user.type(editor, '{{{{ ssn }}@example.test');
    const alert = screen.getByRole('alert');
    expect(alert.id).toBeTruthy();
    expect(editor).toHaveAttribute('aria-invalid', 'true');
    expect(editor.getAttribute('aria-describedby')).toContain(alert.id);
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
});
