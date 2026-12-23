import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { PolicyColumnRule, PolicyTableRule, TransformPresetRecord } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { POLICY_CLINICAL, SNAP_CLINICAL_FULL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { TransformPresetDrawer } from './TransformPresetDrawer';

const SAMPLE_COLUMN_RULE: PolicyColumnRule = {
  column: 'mrn',
  action: 'tokenize',
  classification: 'phi.direct',
  key_name: 'patient-token-key',
  entity_type: 'patient',
};

const SAMPLE_TABLE_RULE: PolicyTableRule = {
  schema_name: 'dbo',
  table_name: 'Patients',
  entity_type: 'patient',
  entity_key_column: 'patient_id',
  columns: [SAMPLE_COLUMN_RULE],
  rows: [],
};

const SAMPLE_PRESETS: TransformPresetRecord[] = [
  {
    id: '00000000-0000-0000-0000-000000000301',
    name: 'HIPAA Safe Harbor DOB Shift',
    description: 'Shift dates up to 90 days and generalize ages over 89',
    action: 'date_shift',
    key_name: null,
    transform_params: { max_days: 90, generalize_over_89: true },
    built_in: true,
    created_by: null,
    created_at: '2026-04-01T00:00:00Z',
    updated_at: '2026-04-01T00:00:00Z',
  },
];

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
}

function DrawerHostHarness({
  initialColumnRule = SAMPLE_COLUMN_RULE,
  canPreview = true,
}: {
  initialColumnRule?: PolicyColumnRule;
  canPreview?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [columnRule, setColumnRule] = useState<PolicyColumnRule>(initialColumnRule);

  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Configure parameters for mrn
      </button>
      <button type="button">Background action</button>
      {open && (
        <TransformPresetDrawer
          policyId={POLICY_CLINICAL}
          snapshotId={SNAP_CLINICAL_FULL}
          environment="lower-env"
          tableRule={{ ...SAMPLE_TABLE_RULE, columns: [columnRule] }}
          columnRule={columnRule}
          presets={SAMPLE_PRESETS}
          editable
          canAuthor
          canPreview={canPreview}
          onUpdateColumn={(patch) => setColumnRule((prev) => ({ ...prev, ...patch }))}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function renderHarness(props?: { initialColumnRule?: PolicyColumnRule; canPreview?: boolean }) {
  const queryClient = createQueryClient();
  const session = issueMockSession('alex.steward');
  return render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider initialSession={session}>
        <DrawerHostHarness {...props} />
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe('TransformPresetDrawer', () => {
  it('renders as an accessible modal dialog, traps Tab and Shift+Tab focus, handles two-stage Escape, and restores trigger focus', async () => {
    const user = userEvent.setup();
    renderHarness({ canPreview: false });

    const trigger = screen.getByRole('button', { name: /configure parameters for mrn/i });
    const backgroundBtn = screen.getByRole('button', { name: /background action/i });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    const closeButton = within(dialog).getByRole('button', {
      name: /close transform and preset panel/i,
    });
    const savePresetButton = within(dialog).getByRole('button', { name: /save as preset/i });
    const fpeCheckbox = within(dialog).getByRole('checkbox', {
      name: 'Format-preserving (Feistel FPE)',
    });

    // Initial focus moves to the Close button.
    expect(closeButton).toHaveFocus();

    // Shift+Tab from the first control wraps to the last focusable control inside the drawer.
    await user.tab({ shift: true });
    expect(fpeCheckbox).toHaveFocus();
    expect(backgroundBtn).not.toHaveFocus();

    // Tab from the last control wraps back to the Close button without escaping to background controls.
    await user.tab();
    expect(closeButton).toHaveFocus();
    expect(backgroundBtn).not.toHaveFocus();

    // Open the inline save preset form: backdrop click and first Escape must NOT close the drawer.
    await user.click(savePresetButton);
    const saveForm = within(dialog).getByTestId('preset-save-form');
    const nameInput = within(saveForm).getByLabelText(/preset name/i);
    await user.click(nameInput);
    expect(nameInput).toHaveFocus();

    const backdrop = dialog.parentElement!;
    fireEvent.mouseDown(backdrop);
    expect(screen.getByRole('dialog', { name: /transform & preset/i })).toBeInTheDocument();
    expect(within(dialog).getByTestId('preset-save-form')).toBeInTheDocument();

    // First Escape closes only the inline preset form and restores focus to Save as preset.
    await user.keyboard('{Escape}');
    expect(within(dialog).queryByTestId('preset-save-form')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /transform & preset/i })).toBeInTheDocument();
    expect(savePresetButton).toHaveFocus();

    // Second Escape closes the modal dialog and restores focus to the triggering button.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /transform & preset/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on backdrop click when no inline preset form is open and restores trigger focus', async () => {
    const user = userEvent.setup();
    renderHarness({ canPreview: false });

    const trigger = screen.getByRole('button', { name: /configure parameters for mrn/i });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    fireEvent.mouseDown(dialog.parentElement!);

    expect(screen.queryByRole('dialog', { name: /transform & preset/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('announces live preview loading and completion via a persistent polite role="status" region', async () => {
    const user = userEvent.setup();
    renderHarness({ canPreview: true });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const previewCard = within(dialog).getByTestId('transform-preset-live-preview');

    // Persistent role="status" container is mounted immediately with polite live attributes.
    const statusRegion = within(previewCard).getByTestId('transform-preset-preview-status');
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toHaveTextContent(/updating live preview/i);

    // Initial loading fallback uses LoadingStatus (role="status").
    const initialLoading = within(previewCard).getByText(/loading sample preview/i);
    expect(initialLoading).toHaveAttribute('role', 'status');

    // Once debounced preview resolves, the persistent status region announces completion.
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/live preview updated: \d+ samples? shown\./i);
    });
    expect(within(previewCard).queryByText(/loading sample preview/i)).not.toBeInTheDocument();

    // Updating a parameter triggers loading and completion announcements again on the same region.
    const keyInput = within(dialog).getByLabelText(/^key name$/i);
    await user.clear(keyInput);
    await user.type(keyInput, 'alternate-mrn-key');

    expect(statusRegion).toHaveTextContent(/updating live preview/i);
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/live preview updated: \d+ samples? shown\./i);
    });
  });

  it('announces live preview errors with role="alert" and clears the polite status region', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'preview engine unavailable' } },
          { status: 500 },
        ),
      ),
    );

    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={SAMPLE_TABLE_RULE}
            columnRule={SAMPLE_COLUMN_RULE}
            presets={SAMPLE_PRESETS}
            editable
            canAuthor
            canPreview
            onUpdateColumn={vi.fn()}
            onClose={onClose}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const previewCard = within(dialog).getByTestId('transform-preset-live-preview');
    const statusRegion = within(previewCard).getByTestId('transform-preset-preview-status');

    expect(await within(previewCard).findByRole('alert')).toHaveTextContent(
      /preview engine unavailable/i,
    );
    expect(statusRegion).toHaveTextContent('');

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  function renderDrawer(columnRule: PolicyColumnRule, onUpdateColumn = vi.fn()) {
    const tableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'patient',
      entity_key_column: 'patient_id',
      columns: [columnRule],
      rows: [],
    };
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');

    return {
      onUpdateColumn,
      ...render(
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={tableRule}
              columnRule={columnRule}
              presets={[]}
              editable={true}
              canAuthor={true}
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </QueryClientProvider>,
      ),
    };
  }

  it('computes accessible names from visible labels for preset form and tokenize controls without aria-label overrides', async () => {
    const user = userEvent.setup();
    renderDrawer({
      column: 'mrn',
      action: 'tokenize',
      classification: 'phi.direct',
      key_name: 'hipaa-token-key',
    });

    const presetSelect = screen.getByRole('combobox', { name: 'Workspace preset' });
    expect(presetSelect).not.toHaveAttribute('aria-label');

    const actionSelect = screen.getByRole('combobox', { name: 'Action' });
    expect(actionSelect).not.toHaveAttribute('aria-label');

    const keySelect = screen.getByRole('combobox', { name: 'Key name' });
    expect(keySelect).not.toHaveAttribute('aria-label');

    const fpeCheckbox = screen.getByRole('checkbox', { name: 'Format-preserving (Feistel FPE)' });
    expect(fpeCheckbox).not.toHaveAttribute('aria-label');

    await user.click(screen.getByRole('button', { name: /save as preset/i }));
    const presetNameInput = screen.getByRole('textbox', { name: 'Preset name' });
    expect(presetNameInput).not.toHaveAttribute('aria-label');

    const descriptionInput = screen.getByRole('textbox', { name: 'Description (optional)' });
    expect(descriptionInput).not.toHaveAttribute('aria-label');
  });

  it('links helper text via FormField aria-describedby for redact and date_shift controls', () => {
    const { unmount } = renderDrawer({
      column: 'ssn',
      action: 'redact',
      classification: 'phi.direct',
    });

    const maskCharInput = screen.getByRole('textbox', { name: 'Mask character' });
    expect(maskCharInput).not.toHaveAttribute('aria-label');
    expect(maskCharInput).toHaveAccessibleDescription('Single non-whitespace character');

    const keepLastInput = screen.getByRole('spinbutton', { name: 'Keep last characters' });
    expect(keepLastInput).not.toHaveAttribute('aria-label');
    expect(keepLastInput).toHaveAccessibleDescription(
      '0–4 characters allowed for PHI in lower-env',
    );

    unmount();

    renderDrawer({
      column: 'date_of_birth',
      action: 'date_shift',
      classification: 'phi.direct',
      key_name: 'hipaa-token-key',
    });

    const maxDaysInput = screen.getByRole('spinbutton', { name: 'Max shift days' });
    expect(maxDaysInput).not.toHaveAttribute('aria-label');
    expect(maxDaysInput).toHaveAccessibleDescription('Must be at least 1 day');

    const hipaaCheckbox = screen.getByRole('checkbox', {
      name: 'Generalize age > 89 (HIPAA Safe Harbor)',
    });
    expect(hipaaCheckbox).not.toHaveAttribute('aria-label');
  });

  it('uses visible labels for generalize bucket and cast controls without aria-label overrides', () => {
    const { unmount } = renderDrawer({
      column: 'age',
      action: 'generalize',
      classification: 'phi.quasi',
      transform_params: { mode: { bucket: 10 } },
    });

    const modeSelect = screen.getByRole('combobox', { name: 'Generalization mode' });
    expect(modeSelect).not.toHaveAttribute('aria-label');

    const bucketInput = screen.getByRole('spinbutton', { name: 'Bucket width' });
    expect(bucketInput).not.toHaveAttribute('aria-label');
    expect(bucketInput).toHaveAccessibleDescription('Must be at least 2');

    unmount();

    renderDrawer({
      column: 'balance',
      action: 'cast',
      classification: 'public',
      transform_params: { target_type: { decimal: { precision: 18, scale: 2 } } },
    });

    expect(screen.getByRole('combobox', { name: 'Target logical type' })).not.toHaveAttribute(
      'aria-label',
    );
    expect(screen.getByRole('spinbutton', { name: 'Precision' })).not.toHaveAttribute('aria-label');
    expect(screen.getByRole('spinbutton', { name: 'Scale' })).not.toHaveAttribute('aria-label');
  });

  it('supports configuring fake link_group, shows sibling chips and coherent linked preview, validates input, and preserves link_group across kind changes', async () => {
    const user = userEvent.setup();
    const firstNameRule: PolicyColumnRule = {
      column: 'first_name',
      action: 'fake',
      classification: 'phi.direct',
      key_name: 'patient-token-key',
      entity_type: 'patient',
      transform_params: { kind: 'first_name', link_group: 'patient_identity' },
    };
    const lastNameRule: PolicyColumnRule = {
      column: 'last_name',
      action: 'fake',
      classification: 'phi.direct',
      key_name: 'patient-token-key',
      entity_type: 'patient',
      transform_params: { kind: 'last_name', link_group: 'patient_identity' },
    };
    const initialEmailRule: PolicyColumnRule = {
      column: 'email',
      action: 'fake',
      classification: 'phi.direct',
      key_name: 'patient-token-key',
      entity_type: 'patient',
      transform_params: { kind: 'email', link_group: 'patient_identity' },
    };

    function LinkedFakeHarness() {
      const [emailRule, setEmailRule] = useState<PolicyColumnRule>(initialEmailRule);
      const tableRule: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: 'Patients',
        entity_type: 'patient',
        entity_key_column: 'patient_id',
        columns: [firstNameRule, lastNameRule, emailRule],
        rows: [],
      };
      return (
        <TransformPresetDrawer
          policyId={POLICY_CLINICAL}
          snapshotId={SNAP_CLINICAL_FULL}
          environment="lower-env"
          tableRule={tableRule}
          columnRule={emailRule}
          presets={SAMPLE_PRESETS}
          editable
          canAuthor
          canPreview
          onUpdateColumn={(patch) => setEmailRule((prev) => ({ ...prev, ...patch }))}
          onClose={vi.fn()}
        />
      );
    }

    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <LinkedFakeHarness />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    expect(linkGroupInput).toHaveValue('patient_identity');

    // Sibling chips list the other columns in the same link group.
    const siblings = within(dialog).getByTestId('link-group-siblings');
    expect(siblings).toHaveTextContent(/shares entity seed with 2 other columns in dbo\.patients/i);
    expect(within(siblings).getByText('first_name')).toBeInTheDocument();
    expect(within(siblings).getByText('last_name')).toBeInTheDocument();

    // Linked preview strip renders coherent row-aligned outputs across linked columns.
    const linkedPreview = await within(dialog).findByTestId('transform-preset-linked-preview');
    expect(linkedPreview).toHaveTextContent('Linked preview (patient_identity)');
    expect(linkedPreview).toHaveTextContent('@synthetic.invalid');

    // Changing Synthetic kind preserves link_group.
    const kindSelect = within(dialog).getByRole('combobox', { name: 'Synthetic kind' });
    await user.selectOptions(kindSelect, 'full_name');
    expect(linkGroupInput).toHaveValue('patient_identity');
    expect(within(dialog).getByTestId('link-group-siblings')).toBeInTheDocument();

    // Invalid link_group shows inline validation error without clearing the draft text.
    await user.clear(linkGroupInput);
    await user.type(linkGroupInput, 'bad group!');
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();

    // Clear button removes link_group and hides sibling chips.
    await user.click(within(dialog).getByRole('button', { name: /clear link group/i }));
    expect(linkGroupInput).toHaveValue('');
    expect(within(dialog).queryByTestId('link-group-siblings')).not.toBeInTheDocument();
  });
});
