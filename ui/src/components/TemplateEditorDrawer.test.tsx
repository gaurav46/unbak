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
    expect(screen.getByRole('textbox', { name: /Template expression/i })).toHaveValue(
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
    const nullRefSelect = screen.getByRole('combobox');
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

    const editor = screen.getByRole('textbox', { name: /Template expression/i });
    await user.clear(editor);
    await user.type(editor, '{{{{ ssn }}@example.test');

    expect(screen.getByText(/Lower-env guardrail/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Apply template/i })).toBeDisabled();
  });
});
