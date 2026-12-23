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

  function renderStatefulDrawer({
    initialColumnRule,
    initialPresets = SAMPLE_PRESETS,
    canPreview = false,
  }: {
    initialColumnRule: PolicyColumnRule;
    initialPresets?: TransformPresetRecord[];
    canPreview?: boolean;
  }) {
    const onUpdateSpy = vi.fn();

    function StatefulHarness() {
      const [open, setOpen] = useState(true);
      const [columnRule, setColumnRule] = useState<PolicyColumnRule>(initialColumnRule);
      const [presets, setPresets] = useState<TransformPresetRecord[]>(initialPresets);

      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open drawer trigger
          </button>
          <button
            type="button"
            onClick={() =>
              setColumnRule({
                column: 'other_amount',
                action: 'cast',
                classification: 'phi.quasi',
                transform_params: { target_type: { decimal: { precision: 12, scale: 3 } } },
              })
            }
          >
            Switch column
          </button>
          <button type="button" onClick={() => setPresets((prev) => prev.slice(0, 1))}>
            Trim presets
          </button>
          {open && (
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={{ ...SAMPLE_TABLE_RULE, columns: [columnRule] }}
              columnRule={columnRule}
              presets={presets}
              editable
              canAuthor
              canPreview={canPreview}
              onUpdateColumn={(patch) => {
                onUpdateSpy(patch);
                setColumnRule((prev) => ({ ...prev, ...patch }));
              }}
              onClose={() => setOpen(false)}
            />
          )}
        </div>
      );
    }

    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');
    return {
      onUpdateSpy,
      ...render(
        <QueryClientProvider client={queryClient}>
          <SessionProvider initialSession={session}>
            <StatefulHarness />
          </SessionProvider>
        </QueryClientProvider>,
      ),
    };
  }

  it('preserves empty and partial drafts for Bucket width, Precision, Scale, and Byte length and validates on blur', async () => {
    const user = userEvent.setup();

    // 1. Bucket width
    const { unmount: unmountBucket } = renderStatefulDrawer({
      initialColumnRule: {
        column: 'age',
        action: 'generalize',
        classification: 'phi.quasi',
        transform_params: { mode: { bucket: 10 } },
      },
    });

    const bucketInput = screen.getByRole('spinbutton', { name: 'Bucket width' });
    expect(bucketInput).toHaveValue(10);

    await user.clear(bucketInput);
    expect(bucketInput).toHaveValue(null);

    // Out-of-range (< 2) stays as draft while typing, then clamps to 2 on blur.
    await user.type(bucketInput, '1');
    expect(bucketInput).toHaveValue(1);
    fireEvent.blur(bucketInput);
    expect(bucketInput).toHaveValue(2);

    // Clearing and blurring reverts to the last committed value (2).
    await user.clear(bucketInput);
    expect(bucketInput).toHaveValue(null);
    fireEvent.blur(bucketInput);
    expect(bucketInput).toHaveValue(2);

    // Valid integer commits immediately.
    await user.clear(bucketInput);
    await user.type(bucketInput, '25');
    expect(bucketInput).toHaveValue(25);
    fireEvent.blur(bucketInput);
    expect(bucketInput).toHaveValue(25);

    unmountBucket();

    // 2. Precision and Scale (including scale clamping when Precision is lowered)
    const { unmount: unmountDecimal } = renderStatefulDrawer({
      initialColumnRule: {
        column: 'balance',
        action: 'cast',
        classification: 'phi.quasi',
        transform_params: { target_type: { decimal: { precision: 18, scale: 4 } } },
      },
    });

    const precisionInput = screen.getByRole('spinbutton', { name: 'Precision' });
    const scaleInput = screen.getByRole('spinbutton', { name: 'Scale' });
    expect(precisionInput).toHaveValue(18);
    expect(scaleInput).toHaveValue(4);

    // Clearing Precision does not snap back to 18.
    await user.clear(precisionInput);
    expect(precisionInput).toHaveValue(null);

    // Typing out-of-range precision (> 38) clamps to 38 on blur.
    await user.type(precisionInput, '50');
    expect(precisionInput).toHaveValue(50);
    fireEvent.blur(precisionInput);
    expect(precisionInput).toHaveValue(38);

    // Lowering Precision below current Scale (4 -> 2) clamps Scale to 2.
    await user.clear(precisionInput);
    await user.type(precisionInput, '2');
    expect(precisionInput).toHaveValue(2);
    expect(scaleInput).toHaveValue(2);

    // Clearing Scale does not snap back to 0, and blurring reverts to 2.
    await user.clear(scaleInput);
    expect(scaleInput).toHaveValue(null);
    fireEvent.blur(scaleInput);
    expect(scaleInput).toHaveValue(2);

    // Typing Scale > Precision clamps to Precision on blur.
    await user.clear(scaleInput);
    await user.type(scaleInput, '9');
    expect(scaleInput).toHaveValue(9);
    fireEvent.blur(scaleInput);
    expect(scaleInput).toHaveValue(2);

    unmountDecimal();

    // 3. Byte length
    renderStatefulDrawer({
      initialColumnRule: {
        column: 'digest',
        action: 'cast',
        classification: 'public',
        transform_params: { target_type: { fixed_size_binary: 16 } },
      },
    });

    const byteLenInput = screen.getByRole('spinbutton', { name: 'Byte length' });
    expect(byteLenInput).toHaveValue(16);

    await user.clear(byteLenInput);
    expect(byteLenInput).toHaveValue(null);

    await user.type(byteLenInput, '0');
    expect(byteLenInput).toHaveValue(0);
    fireEvent.blur(byteLenInput);
    expect(byteLenInput).toHaveValue(1);

    await user.clear(byteLenInput);
    fireEvent.blur(byteLenInput);
    expect(byteLenInput).toHaveValue(1);

    await user.clear(byteLenInput);
    await user.type(byteLenInput, '32');
    expect(byteLenInput).toHaveValue(32);
  });

  it('resets numeric drafts when switching presets or columns and normalizes pending drafts before preset submit', async () => {
    const user = userEvent.setup();
    let capturedCreateBody: {
      name: string;
      description?: string;
      action: string;
      key_name?: string | null;
      transform_params?: unknown;
    } | null = null;
    server.use(
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        capturedCreateBody = (await request.json()) as {
          name: string;
          description?: string;
          action: string;
          key_name?: string | null;
          transform_params?: unknown;
        };
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000499',
            name: capturedCreateBody.name,
            description: capturedCreateBody.description ?? '',
            action: capturedCreateBody.action,
            key_name: capturedCreateBody.key_name ?? null,
            transform_params: capturedCreateBody.transform_params ?? null,
            built_in: false,
            created_by: 'casey.admin',
            created_at: '2026-04-01T00:00:00Z',
            updated_at: '2026-04-01T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    const decimalPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000401',
      name: 'Clinical Decimal (10, 2)',
      description: 'Standard decimal precision',
      action: 'cast',
      key_name: null,
      transform_params: { target_type: { decimal: { precision: 10, scale: 2 } } },
      built_in: false,
      created_by: 'casey.admin',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    renderStatefulDrawer({
      initialColumnRule: {
        column: 'balance',
        action: 'cast',
        classification: 'phi.quasi',
        transform_params: { target_type: { decimal: { precision: 18, scale: 2 } } },
      },
      initialPresets: [...SAMPLE_PRESETS, decimalPreset],
    });

    const precisionInput = screen.getByRole('spinbutton', { name: 'Precision' });
    await user.clear(precisionInput);
    expect(precisionInput).toHaveValue(null);

    // Switching preset resets the empty draft to the preset's precision (10).
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Workspace preset' }),
      decimalPreset.id,
    );
    expect(precisionInput).toHaveValue(10);

    // Open save form, type an out-of-range precision draft without blurring, and submit the form.
    await user.click(screen.getByRole('button', { name: /save as preset/i }));
    const saveForm = screen.getByTestId('preset-save-form');
    await user.type(within(saveForm).getByRole('textbox', { name: 'Preset name' }), 'Clamped Dec');
    fireEvent.change(precisionInput, { target: { value: '99' } });
    expect(precisionInput).toHaveValue(99);
    fireEvent.submit(saveForm);

    await waitFor(() => {
      expect(capturedCreateBody).not.toBeNull();
    });
    expect(capturedCreateBody).toMatchObject({
      name: 'Clamped Dec',
      action: 'cast',
      transform_params: { target_type: { decimal: { precision: 38, scale: 2 } } },
    });
    expect(precisionInput).toHaveValue(38);

    // Switching to another column resets an active numeric draft so stale text never carries over.
    await user.clear(precisionInput);
    expect(precisionInput).toHaveValue(null);
    fireEvent.click(screen.getByRole('button', { name: /switch column/i }));
    expect(screen.getByRole('spinbutton', { name: 'Precision' })).toHaveValue(12);
    expect(screen.getByRole('spinbutton', { name: 'Scale' })).toHaveValue(3);
  });

  it('requires InlineConfirmAction confirmation for custom preset deletion, supports Escape and focus restoration, and preserves focus recovery on API errors', async () => {
    const user = userEvent.setup();
    const deleteSpy = vi.fn();
    let shouldFailDelete = false;

    const customPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000402',
      name: 'Clinical Decimal (18, 2)',
      description: 'Workspace decimal cast',
      action: 'cast',
      key_name: null,
      transform_params: { target_type: { decimal: { precision: 18, scale: 2 } } },
      built_in: false,
      created_by: 'casey.admin',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    server.use(
      http.delete(`${API_BASE}/transform-presets/:id`, ({ params }) => {
        deleteSpy(params.id);
        if (shouldFailDelete) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Preset deletion failed on server' } },
            { status: 500 },
          );
        }
        return HttpResponse.json({ deleted: true });
      }),
    );

    renderStatefulDrawer({
      initialColumnRule: {
        column: 'balance',
        action: 'cast',
        classification: 'phi.quasi',
        preset_id: customPreset.id,
        transform_params: { target_type: { decimal: { precision: 18, scale: 2 } } },
      },
      initialPresets: [...SAMPLE_PRESETS, customPreset],
    });

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const presetSelect = within(dialog).getByRole('combobox', { name: 'Workspace preset' });
    const deleteTrigger = within(dialog).getByRole('button', { name: /^delete$/i });
    const editButton = within(dialog).getByRole('button', {
      name: /edit preset clinical decimal \(18, 2\)/i,
    });

    // Clicking Delete opens inline confirmation without invoking DELETE.
    await user.click(deleteTrigger);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(editButton).toBeDisabled();

    const confirmGroup = within(dialog).getByRole('group', {
      name: /confirm delete preset clinical decimal \(18, 2\)/i,
    });
    expect(confirmGroup).toHaveTextContent(/removes preset across workspace/i);
    const cancelBtn = within(confirmGroup).getByRole('button', { name: /^cancel$/i });
    expect(cancelBtn).toHaveFocus();

    // Backdrop click must NOT close the drawer while confirmation is open.
    fireEvent.mouseDown(dialog.parentElement!);
    expect(screen.getByRole('dialog', { name: /transform & preset/i })).toBeInTheDocument();

    // First Escape dismisses only the delete confirmation and restores focus to Delete.
    await user.keyboard('{Escape}');
    expect(
      within(dialog).queryByRole('group', {
        name: /confirm delete preset clinical decimal \(18, 2\)/i,
      }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /transform & preset/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^delete$/i })).toHaveFocus();

    // API failure displays role="alert", keeps confirmation open, and Cancel restores focus to Delete.
    shouldFailDelete = true;
    await user.click(within(dialog).getByRole('button', { name: /^delete$/i }));
    await user.click(within(dialog).getByRole('button', { name: /confirm delete/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /preset deletion failed on server/i,
    );
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    const cancelAfterError = within(dialog).getByRole('button', { name: /^cancel$/i });
    await user.click(cancelAfterError);
    expect(within(dialog).getByRole('button', { name: /^delete$/i })).toHaveFocus();

    // Confirming delete succeeds, clears preset_id, and restores focus to the preset select.
    shouldFailDelete = false;
    await user.click(within(dialog).getByRole('button', { name: /^delete$/i }));
    await user.click(within(dialog).getByRole('button', { name: /confirm delete/i }));
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledTimes(2);
      expect(presetSelect).toHaveValue('');
    });
    expect(presetSelect).toHaveFocus();
  });

  it('renders every live preview warning in a Policy validation warnings list', async () => {
    const warnings = [
      'Lower-env policy requires explicit rounding review for decimal casts on quasi-identifiers.',
      'Column precision differs from catalog metadata (decimal 10,2); verify truncation risk.',
    ] as const;
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () =>
        HttpResponse.json({
          policy_id: POLICY_CLINICAL,
          snapshot_id: SNAP_CLINICAL_FULL,
          environment: 'lower-env',
          audit_entry_id: null,
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [
            {
              column: 'balance',
              logical_type: 'decimal(10, 2)',
              classification: 'phi.quasi',
              action: 'cast',
              key_name: null,
              dropped: false,
              sample_source: 'synthetic',
              samples: [
                { input: '142.50', output: '142.50' },
                { input: '89.95', output: '89.95' },
              ],
              warnings,
            },
          ],
        }),
      ),
    );

    renderStatefulDrawer({
      initialColumnRule: {
        column: 'balance',
        action: 'cast',
        classification: 'phi.quasi',
        transform_params: { target_type: { decimal: { precision: 18, scale: 2 } } },
      },
      canPreview: true,
    });

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const warningsSection = await within(dialog).findByTestId('transform-preset-preview-warnings');
    expect(warningsSection).toHaveAccessibleName('Policy validation warnings');
    const items = within(warningsSection).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent(warnings[0]);
    expect(items[1]).toHaveTextContent(warnings[1]);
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

  it('renders json_mask Path Rules editor with add, reorder, delete, and lower-env parse error guardrails', async () => {
    const user = userEvent.setup();
    const { onUpdateColumn } = renderDrawer({
      column: 'clinical_payload',
      action: 'json_mask',
      classification: 'phi.direct',
      transform_params: {
        path_rules: [
          {
            path: '$.patient.ssn',
            action: 'redact',
            transform_params: { mask_char: '*', keep_last: 4 },
          },
          {
            path: '$.patient.dob',
            action: 'date_shift',
            key_name: 'hipaa-token-key',
            transform_params: { max_days: 90 },
          },
        ],
        on_parse_error: 'null',
      },
    });

    expect(screen.getByTestId('semi-structured-path-rules')).toBeInTheDocument();
    expect(screen.getByTestId('path-rule-0')).toBeInTheDocument();
    expect(screen.getByTestId('path-rule-1')).toBeInTheDocument();

    // `keep` fallback must be disabled for phi.direct in lower-env.
    const fallbackSelect = screen.getByTestId('parse-error-fallback-select');
    const keepOption = Array.from(fallbackSelect.querySelectorAll('option')).find(
      (opt) => opt.value === 'keep',
    );
    expect(keepOption).toBeDefined();
    expect(keepOption?.disabled).toBe(true);

    // Add a new path rule.
    await user.click(screen.getByTestId('add-path-rule-button'));
    const addCall = onUpdateColumn.mock.calls.at(-1)?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(addCall?.transform_params?.path_rules?.map((r) => r.path)).toEqual([
      '$.patient.ssn',
      '$.patient.dob',
      '$.patient.name',
    ]);

    // Move second rule up.
    await user.click(screen.getByRole('button', { name: 'Move path rule 2 up' }));
    const moveCall = onUpdateColumn.mock.calls.at(-1)?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(moveCall?.transform_params?.path_rules?.[0]?.path).toBe('$.patient.dob');
    expect(moveCall?.transform_params?.path_rules?.[1]?.path).toBe('$.patient.ssn');
  });

  it('supports cast target_type, NumericDraft clearing/clamping for keep_last, max_days, and bucket, unregistered keys, and pending path diff preview inside path rules', async () => {
    const user = userEvent.setup();
    renderStatefulDrawer({
      initialColumnRule: {
        column: 'payload',
        action: 'json_mask',
        classification: 'phi.direct',
        transform_params: {
          path_rules: [
            {
              path: '$.patient.ssn',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 2 },
            },
            {
              path: '$.patient.id',
              action: 'tokenize',
              key_name: 'legacy-patient-key',
              transform_params: { format_preserving: true },
            },
            {
              path: '$.patient.dob',
              action: 'date_shift',
              transform_params: { max_days: 90, generalize_over_89: false },
            },
            {
              path: '$.patient.score',
              action: 'generalize',
              transform_params: { mode: { bucket: 10 } },
            },
            {
              path: '$.patient.age',
              action: 'cast',
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    // 1. Unregistered key on path rule 1 displays `<key> (unregistered)` and badge instead of Default preview key.
    const tokenizeCard = screen.getByTestId('path-rule-1');
    const keySelect = await within(tokenizeCard).findByRole('combobox', { name: 'Key reference' });
    await waitFor(() => {
      expect(keySelect).toHaveValue('legacy-patient-key');
    });
    expect(
      within(tokenizeCard).getByRole('option', { name: 'legacy-patient-key (unregistered)' }),
    ).toBeInTheDocument();
    expect(within(tokenizeCard).getByText('Unregistered')).toBeInTheDocument();

    // 2. Clearing keep_last does not snap back while typing and clamps out-of-range values on blur.
    const redactCard = screen.getByTestId('path-rule-0');
    const keepLastInput = within(redactCard).getByRole('spinbutton', { name: /keep last/i });
    expect(keepLastInput).toHaveValue(2);
    await user.clear(keepLastInput);
    expect(keepLastInput).toHaveValue(null);
    await user.type(keepLastInput, '99');
    expect(keepLastInput).toHaveValue(99);
    fireEvent.blur(keepLastInput);
    expect(keepLastInput).toHaveValue(4);

    // 3. Clearing max_days does not snap back while typing and clamps to 1..3650 on blur.
    const dateShiftCard = screen.getByTestId('path-rule-2');
    const maxDaysInput = within(dateShiftCard).getByRole('spinbutton', { name: 'Max shift days' });
    expect(maxDaysInput).toHaveValue(90);
    await user.clear(maxDaysInput);
    expect(maxDaysInput).toHaveValue(null);
    await user.type(maxDaysInput, '0');
    expect(maxDaysInput).toHaveValue(0);
    fireEvent.blur(maxDaysInput);
    expect(maxDaysInput).toHaveValue(1);

    // 4. Clearing bucket width does not snap back while typing and clamps to >= 2 on blur.
    const generalizeCard = screen.getByTestId('path-rule-3');
    const bucketInput = within(generalizeCard).getByRole('spinbutton', { name: 'Bucket width' });
    expect(bucketInput).toHaveValue(10);
    await user.clear(bucketInput);
    expect(bucketInput).toHaveValue(null);
    await user.type(bucketInput, '1');
    expect(bucketInput).toHaveValue(1);
    fireEvent.blur(bucketInput);
    expect(bucketInput).toHaveValue(2);

    // 5. Selecting cast target_type works for simple types, decimal, and fixed_size_binary.
    const castCard = screen.getByTestId('path-rule-4');
    const castSelect = within(castCard).getByRole('combobox', { name: 'Target logical type' });
    await user.selectOptions(castSelect, 'int32');
    expect(castSelect).toHaveValue('int32');

    // Pending path diff preview reflects the live edits in the drawer.
    const diffPreview = screen.getByTestId('pending-path-diff-preview');
    expect(diffPreview).toHaveTextContent('$.patient.ssn');
    expect(diffPreview).toHaveTextContent('redact(mask_char=*, keep_last=2)');
    expect(diffPreview).toHaveTextContent('redact(mask_char=*, keep_last=4)');
    expect(diffPreview).toHaveTextContent('$.patient.age');
    expect(diffPreview).toHaveTextContent('cast(target_type=int32)');

    // Also test decimal and fixed_size_binary inside path rule cast.
    await user.selectOptions(castSelect, 'decimal');
    const precisionInput = within(castCard).getByRole('spinbutton', { name: 'Precision' });
    await user.clear(precisionInput);
    expect(precisionInput).toHaveValue(null);
    await user.type(precisionInput, '20');
    fireEvent.blur(precisionInput);
    expect(diffPreview).toHaveTextContent('cast(target_type=decimal(20,2))');

    await user.selectOptions(castSelect, 'fixed_size_binary');
    const byteLenInput = within(castCard).getByRole('spinbutton', { name: 'Byte length' });
    await user.clear(byteLenInput);
    expect(byteLenInput).toHaveValue(null);
    await user.type(byteLenInput, '32');
    fireEvent.blur(byteLenInput);
    expect(diffPreview).toHaveTextContent('cast(target_type=fixed_size_binary(32))');
  });

  it('preserves read-only mode on path rule leaf controls when editable is false', () => {
    const queryClient = createQueryClient();
    const session = issueMockSession('pat.viewer');
    const rule: PolicyColumnRule = {
      column: 'payload',
      action: 'json_mask',
      classification: 'phi.direct',
      transform_params: {
        path_rules: [
          {
            path: '$.patient.age',
            action: 'cast',
            transform_params: { target_type: 'int32' },
          },
        ],
        on_parse_error: 'null',
      },
    };
    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={{ ...SAMPLE_TABLE_RULE, columns: [rule] }}
            columnRule={rule}
            presets={SAMPLE_PRESETS}
            editable={false}
            canAuthor={false}
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={vi.fn()}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const castCard = screen.getByTestId('path-rule-0');
    expect(within(castCard).getByRole('combobox', { name: 'Target logical type' })).toBeDisabled();
    expect(within(castCard).getByRole('combobox', { name: 'Leaf action' })).toBeDisabled();
  });

  it('resets pending path diff baseline when switching columns A -> B -> A without remounting', async () => {
    const user = userEvent.setup();
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');

    const initialColA: PolicyColumnRule = {
      column: 'payload_a',
      action: 'json_mask',
      classification: 'phi.direct',
      transform_params: {
        path_rules: [
          { path: '$.a.ssn', action: 'redact', transform_params: { mask_char: '*', keep_last: 2 } },
        ],
        on_parse_error: 'null',
      },
    };
    const initialColB: PolicyColumnRule = {
      column: 'payload_b',
      action: 'json_mask',
      classification: 'phi.direct',
      transform_params: {
        path_rules: [{ path: '$.b.dob', action: 'date_shift', transform_params: { max_days: 90 } }],
        on_parse_error: 'null',
      },
    };

    function StatefulSwitcher() {
      const [activeCol, setActiveCol] = useState<'a' | 'b'>('a');
      const [cols, setCols] = useState<{ a: PolicyColumnRule; b: PolicyColumnRule }>({
        a: initialColA,
        b: initialColB,
      });
      const current = cols[activeCol];
      return (
        <div>
          <button type="button" onClick={() => setActiveCol('a')}>
            Switch A
          </button>
          <button type="button" onClick={() => setActiveCol('b')}>
            Switch B
          </button>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={{ ...SAMPLE_TABLE_RULE, columns: [cols.a, cols.b] }}
            columnRule={current}
            presets={SAMPLE_PRESETS}
            editable={true}
            canAuthor={true}
            canPreview={false}
            onUpdateColumn={(patch) =>
              setCols((prev) => ({
                ...prev,
                [activeCol]: { ...prev[activeCol], ...patch },
              }))
            }
            onClose={vi.fn()}
          />
        </div>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <StatefulSwitcher />
        </SessionProvider>
      </QueryClientProvider>,
    );

    // Edit column A: pending path diff preview appears for $.a.ssn.
    expect(screen.queryByTestId('pending-path-diff-preview')).not.toBeInTheDocument();
    const keepLastA = within(screen.getByTestId('path-rule-0')).getByRole('spinbutton', {
      name: /Keep last/i,
    });
    await user.clear(keepLastA);
    await user.type(keepLastA, '4');
    fireEvent.blur(keepLastA);
    expect(screen.getByTestId('pending-path-diff-preview')).toHaveTextContent('$.a.ssn');

    // Switch to column B without remounting: baseline resets to B's initial rules (no diff yet).
    await user.click(screen.getByRole('button', { name: 'Switch B' }));
    expect(screen.queryByTestId('pending-path-diff-preview')).not.toBeInTheDocument();

    // Editing column B produces a pending diff for $.b.dob.
    const maxDaysB = within(screen.getByTestId('path-rule-0')).getByRole('spinbutton', {
      name: /Max.*days/i,
    });
    await user.clear(maxDaysB);
    await user.type(maxDaysB, '30');
    fireEvent.blur(maxDaysB);
    expect(screen.getByTestId('pending-path-diff-preview')).toHaveTextContent('$.b.dob');

    // Switch back to column A without remounting: baseline is A's current rules (keep_last=4),
    // not the stale mount-time snapshot (keep_last=2).
    await user.click(screen.getByRole('button', { name: 'Switch A' }));
    expect(screen.queryByTestId('pending-path-diff-preview')).not.toBeInTheDocument();
  });
});
