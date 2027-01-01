import { useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  PolicyColumnRule,
  PolicyEnvironment,
  PolicyTableRule,
  TransformPresetRecord,
} from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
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
  environment = 'lower-env',
}: {
  initialColumnRule?: PolicyColumnRule;
  canPreview?: boolean;
  environment?: PolicyEnvironment;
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
          environment={environment}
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

function renderHarness(props?: {
  initialColumnRule?: PolicyColumnRule;
  canPreview?: boolean;
  environment?: PolicyEnvironment;
}) {
  const queryClient = createQueryClient();
  const session = issueMockSession('alex.steward');
  return render(
    <QueryClientProvider client={queryClient}>
      <LiveAnnouncerProvider>
        <SessionProvider initialSession={session}>
          <DrawerHostHarness {...props} />
        </SessionProvider>
      </LiveAnnouncerProvider>
    </QueryClientProvider>,
  );
}

describe('TransformPresetDrawer', () => {
  it('uses semantic scrim backdrop classes in light and dark mode and preserves 360px/460px drawer widths', async () => {
    const user = userEvent.setup();
    const { unmount } = renderHarness({ canPreview: false });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('justify-end', 'bg-scrim/40', 'dark:bg-scrim/60');
    expect(backdrop).not.toHaveClass('bg-slate-900/25');
    expect(screen.getByTestId('transform-preset-drawer')).toHaveClass(
      'max-w-[360px]',
      'border-l',
      'border-outline',
    );

    unmount();

    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'payload_json',
        action: 'json_mask',
        classification: 'phi.direct',
      },
    });
    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

    const wideBackdrop = screen.getByRole('presentation');
    expect(wideBackdrop).toHaveClass('justify-end', 'bg-scrim/40', 'dark:bg-scrim/60');
    expect(wideBackdrop).not.toHaveClass('bg-slate-900/25');
    expect(screen.getByTestId('transform-preset-drawer')).toHaveClass(
      'max-w-[460px]',
      'border-l',
      'border-outline',
    );
  });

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

  it('announces live preview loading and completion through LiveAnnouncerProvider without duplicate polite live attributes', async () => {
    const user = userEvent.setup();
    renderHarness({ canPreview: true });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const previewCard = within(dialog).getByTestId('transform-preset-live-preview');
    const announcer = screen.getByTestId('live-announcer');

    // Local preview status text node has no duplicate polite live-region attributes.
    const statusNode = within(previewCard).getByTestId('transform-preset-preview-status');
    expect(statusNode).not.toHaveAttribute('role');
    expect(statusNode).not.toHaveAttribute('aria-live');
    expect(statusNode).not.toHaveAttribute('aria-atomic');
    expect(statusNode).toHaveTextContent(/updating live preview/i);
    expect(announcer).toHaveTextContent(/updating live preview/i);

    // Initial loading fallback uses LoadingStatus (role="status").
    const initialLoading = within(previewCard).getByText(/loading sample preview/i);
    expect(initialLoading).toHaveAttribute('role', 'status');

    // Once debounced preview resolves, the shared live announcer speaks completion once.
    await waitFor(() => {
      expect(announcer).toHaveTextContent(/live preview updated: \d+ samples? shown\./i);
    });
    expect(statusNode).toHaveTextContent(/live preview updated: \d+ samples? shown\./i);
    expect(within(previewCard).queryByText(/loading sample preview/i)).not.toBeInTheDocument();

    // Updating a parameter triggers loading and completion announcements again via live-announcer.
    const keyInput = within(dialog).getByLabelText(/^key name$/i);
    await user.clear(keyInput);
    await user.type(keyInput, 'alternate-mrn-key');

    await waitFor(() => {
      expect(announcer).toHaveTextContent(/updating live preview/i);
    });
    await waitFor(() => {
      expect(announcer).toHaveTextContent(/live preview updated: \d+ samples? shown\./i);
    });
  });

  it('announces live preview errors with role="alert" without duplicating into live-announcer', async () => {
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
        <LiveAnnouncerProvider>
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
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const previewCard = within(dialog).getByTestId('transform-preset-live-preview');
    const statusNode = within(previewCard).getByTestId('transform-preset-preview-status');
    const announcer = screen.getByTestId('live-announcer');

    expect(await within(previewCard).findByRole('alert')).toHaveTextContent(
      /preview engine unavailable/i,
    );
    expect(statusNode).toHaveTextContent('');
    expect(announcer).not.toHaveTextContent(/preview engine unavailable/i);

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

    const keySelect = await screen.findByRole('combobox', { name: 'Key name' });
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
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <StatefulHarness />
            </SessionProvider>
          </LiveAnnouncerProvider>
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

    // Shared live announcer speaks both sample count and policy validation warning summary.
    const announcer = screen.getByTestId('live-announcer');
    await waitFor(() => {
      expect(announcer).toHaveTextContent(/live preview updated: 2 samples shown\./i);
      expect(announcer).toHaveTextContent(/2 policy validation warnings:/i);
      expect(announcer).toHaveTextContent(warnings[0]);
      expect(announcer).toHaveTextContent(warnings[1]);
    });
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

    // Linked preview renders an accessible semantic table inside a focusable ScrollableRegion.
    const linkedPreview = await within(dialog).findByTestId('transform-preset-linked-preview');
    expect(linkedPreview).toHaveTextContent('Linked preview (patient_identity)');

    const linkedRegion = within(linkedPreview).getByRole('region', {
      name: 'Linked preview (patient_identity)',
    });
    expect(linkedRegion).toHaveAttribute('tabindex', '0');

    const linkedTable = within(linkedRegion).getByRole('table', {
      name: 'Linked preview (patient_identity)',
    });
    const columnHeaders = within(linkedTable).getAllByRole('columnheader');
    expect(columnHeaders).toHaveLength(3);
    const [firstNameHeader, lastNameHeader, emailHeader] = columnHeaders;
    expect(firstNameHeader).toHaveAccessibleName('first_name');
    expect(firstNameHeader).toHaveAttribute('scope', 'col');
    expect(lastNameHeader).toHaveAccessibleName('last_name');
    expect(lastNameHeader).toHaveAttribute('scope', 'col');
    expect(emailHeader).toHaveAccessibleName('email (current column)');
    expect(emailHeader).toHaveAttribute('scope', 'col');
    if (!emailHeader) {
      throw new Error('Expected email columnheader to be present');
    }
    expect(within(emailHeader).getByText('(current column)')).toHaveClass('sr-only');

    const rows = within(linkedTable).getAllByRole('row');
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const dataRows = rows.slice(1);
    for (const row of dataRows) {
      const cells = within(row).getAllByRole('cell');
      expect(cells).toHaveLength(3);
      const [firstNameCell, lastNameCell, emailCell] = cells;
      expect(firstNameCell?.textContent?.trim()).not.toBe('');
      expect(lastNameCell?.textContent?.trim()).not.toBe('');
      expect(emailCell).toHaveTextContent('@synthetic.invalid');
    }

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

    // Clear button removes link_group, hides sibling chips, and restores focus to the input.
    await user.click(within(dialog).getByRole('button', { name: /clear link group/i }));
    expect(linkGroupInput).toHaveValue('');
    expect(linkGroupInput).toHaveFocus();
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

  it('renders html_mask Path Rules editor with lenient HTML5 XPath placeholder and lower-env guardrails', async () => {
    const user = userEvent.setup();
    const { onUpdateColumn } = renderDrawer({
      column: 'clinical_note_html',
      action: 'html_mask',
      classification: 'phi.direct',
      transform_params: {
        path_rules: [
          {
            path: '//span/@data-mrn',
            action: 'tokenize',
            key_name: 'hipaa-token-key',
          },
        ],
        on_parse_error: 'null',
      },
    });

    expect(screen.getByTestId('semi-structured-path-rules')).toBeInTheDocument();
    expect(screen.getByTestId('path-rule-0')).toBeInTheDocument();

    // `keep` fallback must be disabled for phi.direct in lower-env.
    const fallbackSelect = screen.getByTestId('parse-error-fallback-select');
    const keepOption = Array.from(fallbackSelect.querySelectorAll('option')).find(
      (opt) => opt.value === 'keep',
    );
    expect(keepOption?.disabled).toBe(true);

    // Add a new HTML5 XPath rule.
    await user.click(screen.getByTestId('add-path-rule-button'));
    const addCall = onUpdateColumn.mock.calls.at(-1)?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(addCall?.transform_params?.path_rules?.length).toBe(2);
    expect(addCall?.transform_params?.path_rules?.[1]?.path).toBe('//span/@data-mrn');
  });

  it('renders csv_mask editor with delimiter preset selector, quote selector, preserve_quotes, index rules, default rule, and lower-env guardrails', async () => {
    const user = userEvent.setup();
    const { onUpdateColumn } = renderDrawer({
      column: 'billing_csv',
      action: 'csv_mask',
      classification: 'phi.direct',
      transform_params: {
        delimiter: ',',
        quote_char: '"',
        preserve_quotes: true,
        index_rules: [
          {
            index: 0,
            action: 'fake',
            transform_params: { kind: 'full_name' },
          },
          {
            index: 1,
            action: 'redact',
            transform_params: { mask_char: '*', keep_last: 4 },
          },
        ],
        on_parse_error: 'null',
      },
    });

    expect(screen.getByTestId('csv-mask-rules')).toBeInTheDocument();
    expect(screen.getByTestId('csv-delimiter-select')).toHaveValue(',');
    expect(screen.queryByTestId('csv-delimiter-input')).not.toBeInTheDocument();
    expect(screen.getByTestId('csv-quote-select')).toHaveValue('"');
    expect(screen.queryByTestId('csv-quote-input')).not.toBeInTheDocument();
    expect(screen.getByTestId('csv-preserve-quotes-checkbox')).toBeChecked();
    expect(screen.getByTestId('csv-preserve-quotes-checkbox')).not.toBeDisabled();
    expect(screen.queryByTestId('csv-quote-disabled-note')).not.toBeInTheDocument();
    expect(screen.getByTestId('csv-index-rule-0')).toBeInTheDocument();
    expect(screen.getByTestId('csv-index-rule-1')).toBeInTheDocument();

    // `keep` fallback must be disabled for phi.direct in lower-env.
    const fallbackSelect = screen.getByTestId('csv-parse-error-fallback-select');
    const keepOption = Array.from(fallbackSelect.querySelectorAll('option')).find(
      (opt) => opt.value === 'keep',
    );
    expect(keepOption?.disabled).toBe(true);

    // Selecting Tab (TAB) persists delimiter "\t" with no validation error.
    await user.selectOptions(screen.getByTestId('csv-delimiter-select'), '\t');
    const tabCall = onUpdateColumn.mock.calls.at(-1)?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(tabCall?.transform_params?.delimiter).toBe('\t');

    // Add a new index rule (should pick next unused index = 2).
    await user.click(screen.getByTestId('add-csv-index-rule-button'));
    const addCall = onUpdateColumn.mock.calls.at(-1)?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(addCall?.transform_params?.index_rules?.map((r) => r.index)).toEqual([0, 1, 2]);

    // Select a default rule for unmapped fields.
    await user.selectOptions(screen.getByTestId('csv-default-rule-select'), 'tokenize');
    const defaultCall = onUpdateColumn.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(defaultCall?.transform_params?.default_rule?.action).toBe('tokenize');
    const defaultSelectOptions = Array.from(
      screen.getByTestId<HTMLSelectElement>('csv-default-rule-select').options,
    ).map((opt) => opt.value);
    expect(defaultSelectOptions).not.toContain('integer_key');
  });

  it('surfaces a disabled legacy option and inline alert for a loaded csv_mask default_rule with integer_key without mutating it', () => {
    const { onUpdateColumn } = renderDrawer({
      column: 'billing_csv',
      action: 'csv_mask',
      classification: 'public',
      transform_params: {
        delimiter: ',',
        quote_char: '"',
        preserve_quotes: true,
        index_rules: [{ index: 0, action: 'redact' }],
        default_rule: { action: 'integer_key' },
        on_parse_error: 'null',
      },
    });

    expect(onUpdateColumn).not.toHaveBeenCalled();

    const defaultSelect = screen.getByTestId<HTMLSelectElement>('csv-default-rule-select');
    expect(defaultSelect.value).toBe('integer_key');
    expect(defaultSelect).toHaveAttribute('aria-invalid', 'true');
    const legacyOption = Array.from(defaultSelect.options).find(
      (opt) => opt.value === 'integer_key',
    );
    expect(legacyOption?.disabled).toBe(true);
    expect(legacyOption?.textContent).toBe('integer_key (not supported in composite rules)');

    const alert = screen.getByTestId('csv-default-rule-blocked-warning');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toContain(
      'Default rule action integer_key is not supported inside composite transforms.',
    );
  });

  it('persists disabled quoting as empty string, stays disabled across re-render, and disables preserve_quotes with helper note', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'billing_csv',
        action: 'csv_mask',
        classification: 'phi.direct',
        transform_params: {
          delimiter: ',',
          quote_char: '"',
          preserve_quotes: true,
          index_rules: [{ index: 0, action: 'fake', transform_params: { kind: 'full_name' } }],
          default_rule: { action: 'null' },
          on_parse_error: 'null',
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

    // Select Tab delimiter and Disabled quoting.
    await user.selectOptions(screen.getByTestId('csv-delimiter-select'), '\t');
    expect(screen.getByTestId('csv-delimiter-select')).toHaveValue('\t');
    expect(screen.queryByText(/must be a single/i)).not.toBeInTheDocument();

    await user.selectOptions(screen.getByTestId('csv-quote-select'), '');
    expect(screen.getByTestId('csv-quote-select')).toHaveValue('');
    expect(screen.getByTestId('csv-preserve-quotes-checkbox')).toBeDisabled();
    expect(screen.getByTestId('csv-quote-disabled-note')).toHaveTextContent(
      /Quoting is disabled; fields are parsed and emitted without quote wrappers\./i,
    );

    // Unrelated edit (adding a rule) keeps quoting disabled without snapping back to double quotes.
    await user.click(screen.getByTestId('add-csv-index-rule-button'));
    expect(screen.getByTestId('csv-quote-select')).toHaveValue('');
    expect(screen.getByTestId('csv-preserve-quotes-checkbox')).toBeDisabled();
  });

  it('defaults omitted preserve_quotes to true and preserves true on unrelated edits', async () => {
    const user = userEvent.setup();
    const { onUpdateColumn } = renderDrawer({
      column: 'billing_csv',
      action: 'csv_mask',
      classification: 'phi.direct',
      transform_params: {
        delimiter: ',',
        index_rules: [
          { index: 0, action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
        ],
        default_rule: { action: 'null' },
        on_parse_error: 'null',
      },
    });

    expect(screen.getByTestId('csv-preserve-quotes-checkbox')).toBeChecked();

    await user.click(screen.getByTestId('add-csv-index-rule-button'));
    const addCall = onUpdateColumn.mock.calls.at(-1)?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(addCall?.transform_params?.preserve_quotes).toBe(true);
    expect(addCall?.transform_params?.quote_char).toBe('"');
  });

  it('supports Custom delimiter and quote inline inputs, auto-selects Custom for non-preset values, and flags collisions', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'billing_csv',
        action: 'csv_mask',
        classification: 'phi.direct',
        transform_params: {
          delimiter: '^',
          quote_char: '`',
          preserve_quotes: true,
          index_rules: [
            { index: 0, action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
          ],
          default_rule: { action: 'null' },
          on_parse_error: 'null',
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

    // Auto-selects Custom for non-preset delimiter and quote characters.
    expect(screen.getByTestId('csv-delimiter-select')).toHaveValue('__custom__');
    expect(screen.getByTestId('csv-delimiter-input')).toHaveValue('^');
    expect(screen.getByTestId('csv-quote-select')).toHaveValue('__custom__');
    expect(screen.getByTestId('csv-quote-input')).toHaveValue('`');

    // Colliding custom quote character with delimiter surfaces a validation error.
    const quoteInput = screen.getByTestId('csv-quote-input');
    await user.clear(quoteInput);
    await user.type(quoteInput, '^');
    expect(screen.getByText(/quote character must differ from delimiter/i)).toBeInTheDocument();

    // Multi-character custom delimiter flags an error.
    const delimInput = screen.getByTestId('csv-delimiter-input');
    await user.type(delimInput, '!');
    expect(
      screen.getByText(/must be a single non-control character \(or tab\)/i),
    ).toBeInTheDocument();

    // Switching back to a preset hides the inline custom input and clears the error.
    await user.selectOptions(screen.getByTestId('csv-delimiter-select'), '|');
    expect(screen.queryByTestId('csv-delimiter-input')).not.toBeInTheDocument();
    expect(
      screen.queryByText(/must be a single non-control character \(or tab\)/i),
    ).not.toBeInTheDocument();
  });

  it('preserves quotes by default in mock csv_mask previews when preserve_quotes is omitted', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: true,
      initialColumnRule: {
        column: 'billing_csv',
        action: 'csv_mask',
        classification: 'phi.direct',
        transform_params: {
          delimiter: ',',
          quote_char: '"',
          index_rules: [{ index: 0, action: 'constant', transform_params: { value: 'REDACTED' } }],
          default_rule: { action: 'null' },
          on_parse_error: 'null',
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

    // Synthetic sample inputs have quoted field 0 (`"Doe, Jane"`, `"Smith, John"`, `"Garcia, Maria"`).
    // With omitted preserve_quotes defaulting to true, the originally quoted field 0 stays quoted (`"REDACTED"`).
    const maskedRows = await screen.findAllByText(/^"REDACTED",,,$/);
    expect(maskedRows.length).toBeGreaterThanOrEqual(3);
  });

  it.each([
    {
      action: 'json_mask' as const,
      path: '$.patient.ssn',
      expectedText: '"patient"',
    },
    {
      action: 'xml_mask' as const,
      path: '/record/patient/ssn',
      expectedText: '<record>',
    },
  ])(
    'renders $action Before and After payload previews inside keyboard-focusable ScrollableRegion landmarks',
    async ({ action, path, expectedText }) => {
      const user = userEvent.setup();
      renderHarness({
        canPreview: true,
        initialColumnRule: {
          column: 'clinical_payload',
          action,
          classification: 'phi.direct',
          transform_params: {
            path_rules: [
              {
                path,
                action: 'redact',
                transform_params: { mask_char: '*', keep_last: 4 },
              },
            ],
            on_parse_error: 'null',
          },
        },
      });

      await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

      const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
      const payloadPreview = await within(dialog).findByTestId('semi-structured-payload-preview');

      const beforeRegion = within(payloadPreview).getByRole('region', {
        name: 'Before masking payload preview',
      });
      const afterRegion = within(payloadPreview).getByRole('region', {
        name: 'After masking payload preview',
      });

      for (const region of [beforeRegion, afterRegion]) {
        expect(region).toHaveAttribute('role', 'region');
        expect(region).toHaveAttribute('tabindex', '0');
        expect(region).toHaveClass('overflow-y-auto', 'focus-visible:outline-offset-[-2px]');
        const pre = region.querySelector('pre');
        expect(pre).not.toBeNull();
        expect(pre).not.toHaveClass('overflow-y-auto');
        expect(pre).toHaveTextContent(expectedText);
      }

      // Collapsing Live payload preview unmounts both ScrollableRegion landmarks cleanly.
      await user.click(within(dialog).getByRole('button', { name: /live payload preview/i }));
      expect(
        within(dialog).queryByTestId('semi-structured-payload-preview'),
      ).not.toBeInTheDocument();
      expect(
        within(dialog).queryByRole('region', { name: 'Before masking payload preview' }),
      ).not.toBeInTheDocument();
      expect(
        within(dialog).queryByRole('region', { name: 'After masking payload preview' }),
      ).not.toBeInTheDocument();
    },
  );

  it('clears invalid link_group drafts on preset and action changes without reviving stale errors', async () => {
    const user = userEvent.setup();
    const fakePreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000403',
      name: 'Household Identity Name',
      description: 'Coherent synthetic household first name',
      action: 'fake',
      key_name: 'patient-token-key',
      transform_params: { kind: 'first_name', link_group: 'household_identity' },
      built_in: false,
      created_by: 'casey.admin',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    renderStatefulDrawer({
      initialColumnRule: {
        column: 'first_name',
        action: 'fake',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
        transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      },
      initialPresets: [...SAMPLE_PRESETS, fakePreset],
    });

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    expect(linkGroupInput).toHaveValue('patient_identity');

    // Type an invalid link group.
    await user.clear(linkGroupInput);
    await user.click(linkGroupInput);
    await user.paste('patient identity!');
    expect(linkGroupInput).toHaveValue('patient identity!');
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();

    // Selecting a preset clears the stale invalid draft and shows the preset's link_group.
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: 'Workspace preset' }),
      fakePreset.id,
    );
    expect(linkGroupInput).toHaveValue('household_identity');
    expect(
      within(dialog).queryByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).not.toBeInTheDocument();

    // Enter an invalid draft again, switch away from fake, and switch back to fake.
    await user.clear(linkGroupInput);
    await user.click(linkGroupInput);
    await user.paste('bad group!');
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();

    const actionSelect = within(dialog).getByRole('combobox', { name: 'Action' });
    await user.selectOptions(actionSelect, 'tokenize');
    expect(within(dialog).queryByLabelText('Link group')).not.toBeInTheDocument();

    await user.selectOptions(actionSelect, 'fake');
    const restoredInput = within(dialog).getByLabelText('Link group');
    expect(restoredInput).toHaveValue('');
    expect(
      within(dialog).queryByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).not.toBeInTheDocument();
  });

  it('blocks preset creation and updates while a link_group validation error is active', async () => {
    const user = userEvent.setup();
    const createSpy = vi.fn();
    const updateSpy = vi.fn();

    const customFakePreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000404',
      name: 'Patient Name Synthetic',
      description: 'Coherent synthetic name',
      action: 'fake',
      key_name: 'patient-token-key',
      transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      built_in: false,
      created_by: 'casey.admin',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    server.use(
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        const body = (await request.json()) as {
          name: string;
          description?: string;
          action: string;
          key_name?: string | null;
          transform_params?: unknown;
        };
        createSpy(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000498',
            name: body.name,
            description: body.description ?? '',
            action: body.action,
            key_name: body.key_name ?? null,
            transform_params: body.transform_params ?? null,
            built_in: false,
            created_by: 'casey.admin',
            created_at: '2026-04-01T00:00:00Z',
            updated_at: '2026-04-01T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.patch(`${API_BASE}/transform-presets/:id`, async ({ params, request }) => {
        const body = (await request.json()) as {
          name: string;
          description?: string;
          action: string;
          key_name?: string | null;
          transform_params?: unknown;
        };
        updateSpy(params.id, body);
        return HttpResponse.json({
          id: String(params.id),
          name: body.name,
          description: body.description ?? '',
          action: body.action,
          key_name: body.key_name ?? null,
          transform_params: body.transform_params ?? null,
          built_in: false,
          created_by: 'casey.admin',
          created_at: '2026-04-01T00:00:00Z',
          updated_at: '2026-04-01T00:00:00Z',
        });
      }),
    );

    renderStatefulDrawer({
      initialColumnRule: {
        column: 'first_name',
        action: 'fake',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
        preset_id: customFakePreset.id,
        transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      },
      initialPresets: [...SAMPLE_PRESETS, customFakePreset],
    });

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');

    // Open Edit preset form, enter an invalid link group, and verify update is blocked.
    await user.click(within(dialog).getByRole('button', { name: /edit preset patient name/i }));
    fireEvent.change(linkGroupInput, { target: { value: 'patient identity!' } });
    const editForm = within(dialog).getByTestId('preset-save-form');
    expect(within(editForm).getByRole('alert')).toHaveTextContent(
      'Fix the invalid link group before saving this preset.',
    );
    expect(within(editForm).getByRole('button', { name: /save changes/i })).toBeDisabled();
    fireEvent.submit(editForm);
    expect(updateSpy).not.toHaveBeenCalled();

    // Cancel edit and open Save as preset; creation must also be blocked.
    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(dialog).getByTestId('preset-save-form');
    const nameInput = within(saveForm).getByRole('textbox', { name: 'Preset name' });
    await user.click(nameInput);
    await user.paste('Blocked Preset');

    expect(within(saveForm).getByRole('alert')).toHaveTextContent(
      'Fix the invalid link group before saving this preset.',
    );
    const createBtn = within(saveForm).getByRole('button', { name: /create preset/i });
    expect(createBtn).toBeDisabled();
    fireEvent.submit(saveForm);
    expect(createSpy).not.toHaveBeenCalled();

    // Fixing the link group clears the error, re-enables Create preset, and persists the new value.
    await user.clear(linkGroupInput);
    await user.click(linkGroupInput);
    await user.paste('patient_identity_v2');
    expect(within(saveForm).queryByRole('alert')).not.toBeInTheDocument();
    expect(createBtn).toBeEnabled();

    await user.click(createBtn);
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Blocked Preset',
        action: 'fake',
        transform_params: { kind: 'first_name', link_group: 'patient_identity_v2' },
      }),
    );
  });

  it('isolates invalid link_group drafts across tables with identical column names', async () => {
    const user = userEvent.setup();

    function MultiTableHarness() {
      const [activeTable, setActiveTable] = useState<'Patients' | 'Providers'>('Patients');
      const [rulesByTable, setRulesByTable] = useState<
        Record<'Patients' | 'Providers', PolicyColumnRule>
      >({
        Patients: {
          column: 'first_name',
          action: 'fake',
          classification: 'phi.direct',
          key_name: 'patient-token-key',
          transform_params: { kind: 'first_name', link_group: 'patient_identity' },
        },
        Providers: {
          column: 'first_name',
          action: 'fake',
          classification: 'phi.direct',
          key_name: 'patient-token-key',
          transform_params: { kind: 'first_name', link_group: 'provider_identity' },
        },
      });

      const columnRule = rulesByTable[activeTable];
      const tableRule: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: activeTable,
        entity_type: activeTable === 'Patients' ? 'patient' : 'provider',
        entity_key_column: 'id',
        columns: [columnRule],
        rows: [],
      };

      return (
        <div>
          <button
            type="button"
            onClick={() =>
              setActiveTable((prev) => (prev === 'Patients' ? 'Providers' : 'Patients'))
            }
          >
            Switch table
          </button>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={tableRule}
            columnRule={columnRule}
            presets={SAMPLE_PRESETS}
            editable
            canAuthor
            canPreview={false}
            onUpdateColumn={(patch) =>
              setRulesByTable((prev) => ({
                ...prev,
                [activeTable]: { ...prev[activeTable], ...patch },
              }))
            }
            onClose={vi.fn()}
          />
        </div>
      );
    }

    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');
    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <MultiTableHarness />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    expect(linkGroupInput).toHaveValue('patient_identity');

    // Enter an invalid draft on dbo.Patients.first_name.
    await user.clear(linkGroupInput);
    await user.click(linkGroupInput);
    await user.paste('patient identity!');
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();

    // Switch to dbo.Providers.first_name without remounting the drawer.
    fireEvent.click(screen.getByRole('button', { name: /switch table/i }));
    expect(within(dialog).getByLabelText('Link group')).toHaveValue('provider_identity');
    expect(
      within(dialog).queryByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).not.toBeInTheDocument();

    // Save as preset is not blocked on dbo.Providers.first_name.
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(dialog).getByTestId('preset-save-form');
    expect(within(saveForm).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(saveForm).getByRole('button', { name: /create preset/i })).toBeEnabled();
  });

  it('edits all five leaf action parameters inside json_mask path rules', async () => {
    const user = userEvent.setup();
    const { onUpdateSpy } = renderStatefulDrawer({
      initialColumnRule: {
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
              path: '$.patient.mrn',
              action: 'tokenize',
              key_name: 'patient-token-key',
              transform_params: { format_preserving: false },
            },
            {
              path: '$.patient.name',
              action: 'fake',
              transform_params: { kind: 'full_name' },
            },
            {
              path: '$.patient.dob',
              action: 'date_shift',
              key_name: 'patient-token-key',
              transform_params: { max_days: 90, generalize_over_89: false },
            },
            {
              path: '$.patient.age',
              action: 'generalize',
              transform_params: { mode: { bucket: 10 } },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    // 1. redact
    const redactCard = screen.getByTestId('path-rule-0');
    const maskCharInput = within(redactCard).getByLabelText('Mask char');
    expect(maskCharInput).toHaveValue('*');
    fireEvent.change(maskCharInput, { target: { value: '#' } });
    expect(maskCharInput).toHaveValue('#');

    const keepLastInput = within(redactCard).getByLabelText('Keep last (0–4)');
    expect(keepLastInput).toHaveValue(4);
    fireEvent.change(keepLastInput, { target: { value: '2' } });
    expect(keepLastInput).toHaveValue(2);
    fireEvent.change(keepLastInput, { target: { value: '' } });
    expect(keepLastInput).toHaveValue(null);

    // 2. tokenize
    const tokenizeCard = screen.getByTestId('path-rule-1');
    const fpeCheckbox = within(tokenizeCard).getByRole('checkbox', {
      name: 'Format-preserving (FPE)',
    });
    expect(fpeCheckbox).not.toBeChecked();
    await user.click(fpeCheckbox);
    expect(fpeCheckbox).toBeChecked();

    // 3. fake
    const fakeCard = screen.getByTestId('path-rule-2');
    const fakeSelect = within(fakeCard).getByRole('combobox', { name: 'Fake category' });
    expect(fakeSelect).toHaveValue('full_name');
    expect(within(fakeSelect).getByRole('option', { name: 'Auto (infer from path)' })).toHaveValue(
      '',
    );
    await user.selectOptions(fakeSelect, 'email');
    expect(fakeSelect).toHaveValue('email');
    await user.selectOptions(fakeSelect, '');
    expect(fakeSelect).toHaveValue('');
    const clearFakeCall = onUpdateSpy.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(clearFakeCall?.transform_params?.path_rules?.[2]?.transform_params).toBeUndefined();

    // 4. date_shift
    const dateShiftCard = screen.getByTestId('path-rule-3');
    const maxDaysInput = within(dateShiftCard).getByLabelText('Max shift days');
    expect(maxDaysInput).toHaveAttribute('max', '3650');
    expect(maxDaysInput).toHaveValue(90);
    fireEvent.change(maxDaysInput, { target: { value: '365' } });
    expect(maxDaysInput).toHaveValue(365);
    fireEvent.change(maxDaysInput, { target: { value: '' } });
    expect(maxDaysInput).toHaveValue(null);

    const hipaaCheckbox = within(dateShiftCard).getByRole('checkbox', {
      name: 'HIPAA Safe Harbor age > 89 top-coding',
    });
    expect(hipaaCheckbox).not.toBeChecked();
    await user.click(hipaaCheckbox);
    expect(hipaaCheckbox).toBeChecked();

    // 5. generalize
    const generalizeCard = screen.getByTestId('path-rule-4');
    const modeSelect = within(generalizeCard).getByRole('combobox', { name: 'Mode' });
    expect(modeSelect).toHaveValue('bucket');
    const bucketInput = within(generalizeCard).getByLabelText('Bucket width');
    expect(bucketInput).toHaveValue(10);
    fireEvent.change(bucketInput, { target: { value: '5' } });
    expect(bucketInput).toHaveValue(5);
    fireEvent.change(bucketInput, { target: { value: '' } });
    expect(bucketInput).toHaveValue(null);

    await user.selectOptions(modeSelect, 'zip3_safe_harbor');
    expect(modeSelect).toHaveValue('zip3_safe_harbor');
    expect(within(generalizeCard).queryByLabelText('Bucket width')).not.toBeInTheDocument();

    await user.selectOptions(modeSelect, '');
    expect(modeSelect).toHaveValue('');
    const clearGeneralizeCall = onUpdateSpy.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(
      clearGeneralizeCall?.transform_params?.path_rules?.[4]?.transform_params,
    ).toBeUndefined();
  });

  it('edits leaf action parameters inside xml_mask path rules across all five leaf actions', async () => {
    const user = userEvent.setup();
    const { onUpdateSpy } = renderStatefulDrawer({
      initialColumnRule: {
        column: 'xml_document',
        action: 'xml_mask',
        classification: 'phi.direct',
        transform_params: {
          path_rules: [
            {
              path: '/record/patient/ssn',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
            {
              path: '/record/patient/mrn',
              action: 'tokenize',
              key_name: 'patient-token-key',
            },
            {
              path: '/record/patient/name',
              action: 'fake',
            },
            {
              path: '/record/patient/dob',
              action: 'date_shift',
              key_name: 'patient-token-key',
              transform_params: { max_days: 120 },
            },
            {
              path: '/record/patient/zip',
              action: 'generalize',
              transform_params: { mode: 'year_only' },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    // redact
    const redactCard = screen.getByTestId('path-rule-0');
    fireEvent.change(within(redactCard).getByLabelText('Mask char'), { target: { value: 'X' } });
    fireEvent.change(within(redactCard).getByLabelText('Keep last (0–4)'), {
      target: { value: '3' },
    });

    // tokenize
    const tokenizeCard = screen.getByTestId('path-rule-1');
    await user.click(
      within(tokenizeCard).getByRole('checkbox', { name: 'Format-preserving (FPE)' }),
    );

    // fake
    const fakeCard = screen.getByTestId('path-rule-2');
    await user.selectOptions(
      within(fakeCard).getByRole('combobox', { name: 'Fake category' }),
      'phone',
    );

    // date_shift
    const dateShiftCard = screen.getByTestId('path-rule-3');
    fireEvent.change(within(dateShiftCard).getByLabelText('Max shift days'), {
      target: { value: '45' },
    });
    await user.click(
      within(dateShiftCard).getByRole('checkbox', {
        name: 'HIPAA Safe Harbor age > 89 top-coding',
      }),
    );

    // generalize
    const generalizeCard = screen.getByTestId('path-rule-4');
    await user.selectOptions(
      within(generalizeCard).getByRole('combobox', { name: 'Mode' }),
      'bucket',
    );
    fireEvent.change(within(generalizeCard).getByLabelText('Bucket width'), {
      target: { value: '20' },
    });

    const lastCall = onUpdateSpy.mock.calls.at(-1)?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(lastCall?.transform_params?.path_rules).toEqual([
      {
        path: '/record/patient/ssn',
        action: 'redact',
        transform_params: { mask_char: 'X', keep_last: 3 },
      },
      {
        path: '/record/patient/mrn',
        action: 'tokenize',
        key_name: 'patient-token-key',
        transform_params: { format_preserving: true },
      },
      {
        path: '/record/patient/name',
        action: 'fake',
        transform_params: { kind: 'phone' },
      },
      {
        path: '/record/patient/dob',
        action: 'date_shift',
        key_name: 'patient-token-key',
        transform_params: { max_days: 45, generalize_over_89: true },
      },
      {
        path: '/record/patient/zip',
        action: 'generalize',
        transform_params: { mode: { bucket: 20 } },
      },
    ]);
  });

  it('clamps an unblurred top-level generalize bucket draft on preset submit and clears mode to null on Auto', async () => {
    const user = userEvent.setup();
    let capturedCreateBody: {
      name: string;
      action: string;
      transform_params?: unknown;
    } | null = null;
    server.use(
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        capturedCreateBody = (await request.json()) as {
          name: string;
          action: string;
          transform_params?: unknown;
        };
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000501',
            name: capturedCreateBody.name,
            description: '',
            action: capturedCreateBody.action,
            key_name: null,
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

    const { onUpdateSpy } = renderStatefulDrawer({
      initialColumnRule: {
        column: 'age',
        action: 'generalize',
        classification: 'phi.quasi',
        transform_params: { mode: { bucket: 10 } },
      },
    });

    await user.click(screen.getByRole('button', { name: /save as preset/i }));
    const saveForm = screen.getByTestId('preset-save-form');
    await user.type(within(saveForm).getByRole('textbox', { name: 'Preset name' }), 'Age Bucket');

    const bucketInput = screen.getByRole('spinbutton', { name: 'Bucket width' });
    fireEvent.change(bucketInput, { target: { value: '1' } });
    expect(bucketInput).toHaveValue(1);
    fireEvent.submit(saveForm);

    await waitFor(() => {
      expect(capturedCreateBody).not.toBeNull();
    });
    expect(capturedCreateBody).toMatchObject({
      name: 'Age Bucket',
      action: 'generalize',
      transform_params: { mode: { bucket: 2 } },
    });
    expect(bucketInput).toHaveValue(2);

    // Clearing mode to Auto passes null at top level.
    const modeSelect = screen.getByRole('combobox', { name: 'Generalization mode' });
    await user.selectOptions(modeSelect, '');
    const clearModeCall = onUpdateSpy.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(clearModeCall?.transform_params).toBeNull();
  });

  it('keeps focus inside transform-preset-drawer on Delete path rule, Clear link group, and preset form save', async () => {
    const user = userEvent.setup();
    render(
      <main id="main-content" tabIndex={-1}>
        <span>Background workspace</span>
      </main>,
    );

    // 1. Delete path rule (3 -> 2 -> 1) keeps focus inside the drawer and never falls back to #main-content or body.
    const pathDrawer = renderStatefulDrawer({
      initialColumnRule: {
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
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
            {
              path: '$.patient.name',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 2 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });
    const drawer = screen.getByTestId('transform-preset-drawer');
    const deleteRule2 = within(drawer).getByRole('button', { name: 'Delete path rule 2' });
    deleteRule2.focus();
    await user.keyboard('{Enter}');
    expect(within(drawer).getByRole('button', { name: 'Delete path rule 2' })).toHaveFocus();
    expect(drawer.contains(document.activeElement)).toBe(true);

    // Deleting from 2 -> 1 disables the remaining Delete button, so focus moves to Add rule inside the drawer.
    await user.keyboard('{Enter}');
    expect(within(drawer).getByTestId('add-path-rule-button')).toHaveFocus();
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.getElementById('main-content')).not.toHaveFocus();
    pathDrawer.unmount();

    // 2. Clear link group restores focus to the Link group input inside the drawer.
    const linkDrawer = renderStatefulDrawer({
      initialColumnRule: {
        column: 'email',
        action: 'fake',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
        transform_params: { kind: 'email', link_group: 'patient_identity' },
      },
    });
    const linkDialog = screen.getByTestId('transform-preset-drawer');
    const clearLinkGroupBtn = within(linkDialog).getByRole('button', { name: /clear link group/i });
    clearLinkGroupBtn.focus();
    await user.keyboard('{Enter}');
    expect(within(linkDialog).getByLabelText('Link group')).toHaveFocus();
    expect(linkDialog.contains(document.activeElement)).toBe(true);

    // 3. Saving a new preset via the inline preset form restores focus inside the drawer.
    await user.click(within(linkDialog).getByRole('button', { name: /save as preset/i }));
    const presetForm = within(linkDialog).getByTestId('preset-save-form');
    await user.type(within(presetForm).getByLabelText(/preset name/i), 'Focus Test Preset');
    const createBtn = within(presetForm).getByRole('button', { name: /create preset/i });
    createBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(within(linkDialog).queryByTestId('preset-save-form')).not.toBeInTheDocument();
    });
    expect(linkDialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    linkDrawer.unmount();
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

  it('renders mutually exclusive compiler status badges for passed, warning, and failed conditional previews and blocks Apply Override on errors', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    let previewMode: 'warning' | 'error' | 'pass' = 'warning';

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        if (previewMode === 'error') {
          return HttpResponse.json(
            { error: { code: 'invalid_argument', message: 'Invalid SQL predicate syntax.' } },
            { status: 422 },
          );
        }
        return HttpResponse.json({
          columns: [
            {
              column: 'mrn',
              action: 'redact',
              dropped: false,
              samples: [{ input: 'MRN-1001', output: '****1001' }],
              warnings:
                previewMode === 'warning'
                  ? ['HIPAA Safe Harbor recommends full redaction for direct PHI.']
                  : [],
            },
          ],
        });
      }),
    );

    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');
    const overrideTableRule: PolicyTableRule = {
      ...SAMPLE_TABLE_RULE,
      rows: [
        {
          when: "region = 'EU'",
          column_overrides: {
            mrn: { action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
          },
        },
      ],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={overrideTableRule}
            columnRule={SAMPLE_COLUMN_RULE}
            presets={SAMPLE_PRESETS}
            editable
            canAuthor
            canPreview
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: { action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
              onApply,
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });

    // 1. Warning state: amber badge shown, green Compiler check passed never shown, Apply Override enabled.
    const warningBadge = await within(dialog).findByTestId('compiler-check-warning-badge');
    expect(warningBadge).toHaveTextContent('Passed with 1 warning');
    expect(within(dialog).queryByTestId('compiler-check-passed-badge')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('compiler-check-failed-badge')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('apply-override-button')).toBeEnabled();

    // 2. Error state: red failed badge shown, Apply Override disabled.
    previewMode = 'error';
    const predicateInput = within(dialog).getByLabelText(/when condition/i);
    await user.clear(predicateInput);
    await user.click(predicateInput);
    await user.paste('region === INVALID');

    const failedBadge = await within(dialog).findByTestId('compiler-check-failed-badge');
    expect(failedBadge).toHaveTextContent('Compiler check failed');
    expect(within(dialog).queryByTestId('compiler-check-passed-badge')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('compiler-check-warning-badge')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('apply-override-button')).toBeDisabled();

    // 3. Passed with 0 warnings: green Compiler check passed badge shown and Apply Override enabled.
    previewMode = 'pass';
    await user.clear(predicateInput);
    await user.click(predicateInput);
    await user.paste("region = 'US'");

    const passedBadge = await within(dialog).findByTestId('compiler-check-passed-badge');
    expect(passedBadge).toHaveTextContent('Compiler check passed');
    expect(within(dialog).queryByTestId('compiler-check-warning-badge')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('compiler-check-failed-badge')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('apply-override-button')).toBeEnabled();

    await user.click(within(dialog).getByTestId('apply-override-button'));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps link-group validation errors on Link group, blocks Apply Override without polluting When condition, and allows Apply when canPreview is false', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');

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
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: { action: 'fake', transform_params: { kind: 'first_name' } },
              onApply,
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });
    const applyBtn = within(dialog).getByTestId('apply-override-button');
    // Allowed when canPreview is false and fields are valid.
    expect(applyBtn).toBeEnabled();

    // Enter invalid link group.
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    await user.click(linkGroupInput);
    await user.paste('invalid group!');

    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();
    expect(applyBtn).toBeDisabled();

    // Editing When condition must not clear the Link group error or pollute When condition.
    const predicateInput = within(dialog).getByLabelText(/when condition/i);
    await user.clear(predicateInput);
    await user.click(predicateInput);
    await user.paste("region = 'APAC'");
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByText(/fix the invalid link group before applying/i),
    ).not.toBeInTheDocument();
    expect(applyBtn).toBeDisabled();

    // Clearing the invalid link group re-enables Apply Override.
    await user.click(within(dialog).getByRole('button', { name: /clear link group/i }));
    expect(applyBtn).toBeEnabled();

    // Empty predicate disables Apply Override.
    await user.clear(predicateInput);
    expect(applyBtn).toBeDisabled();

    await user.click(predicateInput);
    await user.paste("region = 'APAC'");
    expect(applyBtn).toBeEnabled();
    await user.click(applyBtn);
    expect(onApply).toHaveBeenCalledWith("region = 'APAC'", {
      action: 'fake',
      transform_params: { kind: 'first_name' },
    });
  });

  it('guards dirty conditional override edits with an inline discard confirmation bar on close, Cancel, backdrop click, and Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');

    const { rerender } = render(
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
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: { action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
              siblingColumns: ['dob', 'ssn'],
              onApply: vi.fn(),
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });

    // Shared-predicate notice lists all sibling columns.
    const notice = within(dialog).getByTestId('shared-predicate-notice');
    expect(notice).toHaveTextContent(
      /shared condition: editing this predicate also updates sibling overrides dob and ssn\./i,
    );

    // Clean drawer closes immediately without confirmation.
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();

    // Make the drawer dirty by editing the predicate.
    const predicateInput = within(dialog).getByLabelText(/when condition/i);
    await user.clear(predicateInput);
    await user.click(predicateInput);
    await user.paste("region = 'US'");

    // 1. Cancel shows inline discard bar; Keep editing preserves edits.
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(onClose).not.toHaveBeenCalled();
    const confirmBar = within(dialog).getByTestId('override-discard-confirm-bar');
    expect(within(confirmBar).getByRole('button', { name: /keep editing/i })).toHaveFocus();
    await user.click(within(confirmBar).getByRole('button', { name: /keep editing/i }));
    expect(within(dialog).queryByTestId('override-discard-confirm-bar')).not.toBeInTheDocument();
    expect(predicateInput).toHaveValue("region = 'US'");

    // 2. Header close button shows inline discard bar; Escape dismisses the bar back to editing.
    await user.click(
      within(dialog).getByRole('button', { name: /close conditional override panel/i }),
    );
    expect(within(dialog).getByTestId('override-discard-confirm-bar')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(within(dialog).queryByTestId('override-discard-confirm-bar')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // 3. Escape while dirty shows inline discard bar.
    await user.keyboard('{Escape}');
    expect(within(dialog).getByTestId('override-discard-confirm-bar')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /keep editing/i }));

    // 4. Backdrop click while dirty shows inline discard bar; Discard changes closes the drawer.
    const backdrop = dialog.parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    expect(within(dialog).getByTestId('override-discard-confirm-bar')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /discard changes/i }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Rerender without siblingColumns to confirm notice is omitted.
    rerender(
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
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: { action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
              onApply: vi.fn(),
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );
    expect(within(dialog).queryByTestId('shared-predicate-notice')).not.toBeInTheDocument();
  });

  it('wires When condition and Link group via FormField without polluting When condition on link group errors', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const fakeColumnRule: PolicyColumnRule = {
      column: 'email',
      action: 'fake',
      classification: 'phi.direct',
      key_name: 'patient-token-key',
      transform_params: { kind: 'email' },
    };

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={{
                ...SAMPLE_TABLE_RULE,
                columns: [fakeColumnRule],
                rows: [
                  {
                    when: "diagnosis_code LIKE 'F%'",
                    column_overrides: {
                      email: {
                        action: 'fake',
                        key_name: 'patient-token-key',
                        transform_params: { kind: 'email' },
                      },
                    },
                  },
                ],
              }}
              columnRule={fakeColumnRule}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={onClose}
              conditionalOverride={{
                rowRuleIndex: 0,
                predicate: "diagnosis_code LIKE 'F%'",
                override: {
                  action: 'fake',
                  key_name: 'patient-token-key',
                  transform_params: { kind: 'email' },
                },
                onApply,
              }}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const predicateInput = within(dialog).getByLabelText('When condition');
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    const applyButton = within(dialog).getByTestId('apply-override-button');

    // Initially valid: FormField omits aria-invalid/aria-describedby and keeps outline border.
    expect(predicateInput).toHaveAttribute('id');
    expect(predicateInput).not.toHaveAttribute('aria-invalid');
    expect(predicateInput).not.toHaveAttribute('aria-describedby');
    expect(predicateInput).toHaveClass('border-outline');
    expect(predicateInput).not.toHaveClass('border-rose-600');
    expect(linkGroupInput).toHaveAttribute('id');

    // Entering an invalid link group marks Link group invalid and disables Apply Override
    // without polluting When condition.
    await user.click(linkGroupInput);
    await user.paste('bad group!');
    expect(linkGroupInput).toHaveAttribute('aria-invalid', 'true');
    expect(predicateInput).not.toHaveAttribute('aria-invalid');
    expect(predicateInput).not.toHaveAttribute('aria-describedby');
    expect(predicateInput).toHaveClass('border-outline');
    expect(applyButton).toBeDisabled();

    // Clearing the predicate keeps Apply Override disabled without leaking link-group error.
    await user.clear(predicateInput);
    expect(predicateInput).not.toHaveAttribute('aria-invalid');
    expect(applyButton).toBeDisabled();

    // Fixing both re-enables Apply Override and submits cleanly.
    await user.click(predicateInput);
    await user.paste("diagnosis_code LIKE 'Z%'");
    await user.clear(linkGroupInput);
    await user.paste('patient_identity');
    expect(applyButton).toBeEnabled();

    await user.click(applyButton);
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith("diagnosis_code LIKE 'Z%'", {
      action: 'fake',
      key_name: 'patient-token-key',
      transform_params: { kind: 'email', link_group: 'patient_identity' },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('enforces read-only mode with a lock banner when tableRule.mode is preserve_destination (column and conditional override modes)', () => {
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const onUpdateColumn = vi.fn();
    const onApply = vi.fn();
    const preservedTableRule: PolicyTableRule = {
      ...SAMPLE_TABLE_RULE,
      mode: 'preserve_destination',
    };

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={preservedTableRule}
              columnRule={SAMPLE_COLUMN_RULE}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('transform-preset-preserved-notice')).toHaveTextContent(
      /rules are locked while table mode is set to preserve destination/i,
    );
    expect(within(dialog).getByLabelText(/workspace preset/i)).toBeDisabled();
    expect(within(dialog).getByLabelText(/^action$/i)).toBeDisabled();
    expect(within(dialog).getByLabelText(/^key name$/i)).toBeDisabled();
    expect(
      within(dialog).queryByRole('button', { name: /save as preset/i }),
    ).not.toBeInTheDocument();

    rerender(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={preservedTableRule}
              columnRule={SAMPLE_COLUMN_RULE}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
              conditionalOverride={{
                rowRuleIndex: 0,
                predicate: "diagnosis_code LIKE 'F%'",
                override: { action: 'redact', transform_params: { keep_last: 4 } },
                onApply,
              }}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const overrideDialog = screen.getByRole('dialog');
    expect(
      within(overrideDialog).getByTestId('transform-preset-preserved-notice'),
    ).toHaveTextContent(/rules are locked while table mode is set to preserve destination/i);
    expect(within(overrideDialog).getByLabelText('When condition')).toBeDisabled();
    expect(within(overrideDialog).getByLabelText(/workspace preset/i)).toBeDisabled();
    expect(within(overrideDialog).getByLabelText(/^action$/i)).toBeDisabled();
    expect(within(overrideDialog).queryByTestId('apply-override-button')).not.toBeInTheDocument();
    expect(onUpdateColumn).not.toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('toggles key_name visibility for character_scramble only when consistent is enabled', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'order_code',
        action: 'character_scramble',
        classification: 'phi.direct',
        transform_params: { preserve_case: true, consistent: false },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');

    // Non-consistent mode hides key_name.
    expect(within(dialog).queryByLabelText(/^key name$/i)).not.toBeInTheDocument();
    const preserveCaseBox = within(dialog).getByRole('checkbox', { name: /preserve case/i });
    const consistentBox = within(dialog).getByRole('checkbox', { name: /consistent/i });
    expect(preserveCaseBox).toBeChecked();
    expect(consistentBox).not.toBeChecked();

    // Enabling consistent reveals key_name.
    await user.click(consistentBox);
    expect(consistentBox).toBeChecked();
    expect(within(dialog).getByLabelText(/^key name$/i)).toBeInTheDocument();

    // Disabling consistent hides key_name again.
    await user.click(consistentBox);
    expect(within(dialog).queryByLabelText(/^key name$/i)).not.toBeInTheDocument();
  });

  it('edits regex_mask patterns, syncs capture group rows, validates syntax, enforces lower-env fallback, and navigates live preview samples', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: true,
      initialColumnRule: {
        column: 'order_reference',
        action: 'regex_mask',
        classification: 'phi.direct',
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');

    // Uses wide 460px drawer width and renders default 2-group regex rule.
    expect(dialog).toHaveClass('max-w-[460px]');
    expect(within(dialog).getByTestId('regex-mask-rules')).toBeInTheDocument();
    expect(within(dialog).getByTestId('regex-rule-0-group-0')).toBeInTheDocument();
    expect(within(dialog).getByTestId('regex-rule-0-group-1')).toBeInTheDocument();

    // Lower-env blocks `keep` on no-match fallback for sensitive columns.
    const fallbackSelect = within(dialog).getByTestId('no-match-fallback-select');
    const keepOption = within(fallbackSelect).getByRole<HTMLOptionElement>('option', {
      name: /keep raw value/i,
    });
    expect(keepOption.disabled).toBe(true);

    // Live preview loads 5 samples with pager navigation and highlighted capture groups.
    await waitFor(() => {
      expect(within(dialog).getByTestId('regex-preview-pager')).toHaveTextContent('Sample 1 of 5');
    });
    expect(within(dialog).getByTestId('regex-preview-before')).toHaveTextContent(
      'ProductId:123-BuyerId:234',
    );
    expect(within(dialog).getByTestId('regex-preview-after')).toHaveTextContent(
      /^ProductId:\d{3}-BuyerId:\*\*\*$/,
    );

    const nextBtn = within(dialog).getByRole('button', { name: /next sample/i });
    await user.click(nextBtn);
    expect(within(dialog).getByTestId('regex-preview-pager')).toHaveTextContent('Sample 2 of 5');
    expect(within(dialog).getByTestId('regex-preview-before')).toHaveTextContent(
      'ProductId:456-BuyerId:789',
    );

    // Editing pattern to 3 capture groups adds Group 3 automatically.
    const patternInput = within(dialog).getByTestId('regex-pattern-input-0');
    await user.clear(patternInput);
    fireEvent.change(patternInput, { target: { value: '^([A-Z]+)-([0-9]+)-([0-9]+)$' } });
    expect(within(dialog).getByTestId('regex-rule-0-group-2')).toBeInTheDocument();

    // Entering an invalid lookahead pattern wires aria-invalid and aria-describedby to the polite live error.
    fireEvent.change(patternInput, { target: { value: '(?=foo)([0-9]+)' } });
    expect(patternInput).toHaveAttribute('aria-invalid', 'true');
    const lookaheadErrorId = patternInput.getAttribute('aria-describedby');
    expect(lookaheadErrorId).toBeTruthy();
    const lookaheadErrorEl = document.getElementById(lookaheadErrorId ?? '');
    expect(lookaheadErrorEl).not.toBeNull();
    expect(lookaheadErrorEl).toHaveAttribute('aria-live', 'polite');
    expect(lookaheadErrorEl).toHaveTextContent(/lookahead/i);
  });

  it.each([
    {
      action: 'json_mask' as const,
      path: '$.patient.ssn',
      expectedText: '"patient"',
    },
    {
      action: 'xml_mask' as const,
      path: '/record/patient/ssn',
      expectedText: '<record>',
    },
  ])(
    'renders $action Before and After payload previews inside keyboard-focusable ScrollableRegion landmarks',
    async ({ action, path, expectedText }) => {
      const user = userEvent.setup();
      renderHarness({
        canPreview: true,
        initialColumnRule: {
          column: 'clinical_payload',
          action,
          classification: 'phi.direct',
          transform_params: {
            path_rules: [
              {
                path,
                action: 'redact',
                transform_params: { mask_char: '*', keep_last: 4 },
              },
            ],
            on_parse_error: 'null',
          },
        },
      });

      await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

      const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
      const payloadPreview = await within(dialog).findByTestId('semi-structured-payload-preview');

      const beforeRegion = within(payloadPreview).getByRole('region', {
        name: 'Before masking payload preview',
      });
      const afterRegion = within(payloadPreview).getByRole('region', {
        name: 'After masking payload preview',
      });

      for (const region of [beforeRegion, afterRegion]) {
        expect(region).toHaveAttribute('role', 'region');
        expect(region).toHaveAttribute('tabindex', '0');
        expect(region).toHaveClass('overflow-y-auto', 'focus-visible:outline-offset-[-2px]');
        const pre = region.querySelector('pre');
        expect(pre).not.toBeNull();
        expect(pre).not.toHaveClass('overflow-y-auto');
        expect(pre).toHaveTextContent(expectedText);
      }

      // Collapsing Live payload preview unmounts both ScrollableRegion landmarks cleanly.
      await user.click(within(dialog).getByRole('button', { name: /live payload preview/i }));
      expect(
        within(dialog).queryByTestId('semi-structured-payload-preview'),
      ).not.toBeInTheDocument();
      expect(
        within(dialog).queryByRole('region', { name: 'Before masking payload preview' }),
      ).not.toBeInTheDocument();
      expect(
        within(dialog).queryByRole('region', { name: 'After masking payload preview' }),
      ).not.toBeInTheDocument();
    },
  );

  it('clears invalid link_group drafts on preset and action changes without reviving stale errors', async () => {
    const user = userEvent.setup();
    const fakePreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000403',
      name: 'Household Identity Name',
      description: 'Coherent synthetic household first name',
      action: 'fake',
      key_name: 'patient-token-key',
      transform_params: { kind: 'first_name', link_group: 'household_identity' },
      built_in: false,
      created_by: 'casey.admin',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    renderStatefulDrawer({
      initialColumnRule: {
        column: 'first_name',
        action: 'fake',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
        transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      },
      initialPresets: [...SAMPLE_PRESETS, fakePreset],
    });

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    expect(linkGroupInput).toHaveValue('patient_identity');

    // Type an invalid link group.
    await user.clear(linkGroupInput);
    await user.click(linkGroupInput);
    await user.paste('patient identity!');
    expect(linkGroupInput).toHaveValue('patient identity!');
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();

    // Selecting a preset clears the stale invalid draft and shows the preset's link_group.
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: 'Workspace preset' }),
      fakePreset.id,
    );
    expect(linkGroupInput).toHaveValue('household_identity');
    expect(
      within(dialog).queryByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).not.toBeInTheDocument();

    // Enter an invalid draft again, switch away from fake, and switch back to fake.
    await user.clear(linkGroupInput);
    await user.click(linkGroupInput);
    await user.paste('bad group!');
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();

    const actionSelect = within(dialog).getByRole('combobox', { name: 'Action' });
    await user.selectOptions(actionSelect, 'tokenize');
    expect(within(dialog).queryByLabelText('Link group')).not.toBeInTheDocument();

    await user.selectOptions(actionSelect, 'fake');
    const restoredInput = within(dialog).getByLabelText('Link group');
    expect(restoredInput).toHaveValue('');
    expect(
      within(dialog).queryByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).not.toBeInTheDocument();
  });

  it('blocks preset creation and updates while a link_group validation error is active', async () => {
    const user = userEvent.setup();
    const createSpy = vi.fn();
    const updateSpy = vi.fn();

    const customFakePreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000404',
      name: 'Patient Name Synthetic',
      description: 'Coherent synthetic name',
      action: 'fake',
      key_name: 'patient-token-key',
      transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      built_in: false,
      created_by: 'casey.admin',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    server.use(
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        const body = (await request.json()) as {
          name: string;
          description?: string;
          action: string;
          key_name?: string | null;
          transform_params?: unknown;
        };
        createSpy(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000498',
            name: body.name,
            description: body.description ?? '',
            action: body.action,
            key_name: body.key_name ?? null,
            transform_params: body.transform_params ?? null,
            built_in: false,
            created_by: 'casey.admin',
            created_at: '2026-04-01T00:00:00Z',
            updated_at: '2026-04-01T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.patch(`${API_BASE}/transform-presets/:id`, async ({ params, request }) => {
        const body = (await request.json()) as {
          name: string;
          description?: string;
          action: string;
          key_name?: string | null;
          transform_params?: unknown;
        };
        updateSpy(params.id, body);
        return HttpResponse.json({
          id: String(params.id),
          name: body.name,
          description: body.description ?? '',
          action: body.action,
          key_name: body.key_name ?? null,
          transform_params: body.transform_params ?? null,
          built_in: false,
          created_by: 'casey.admin',
          created_at: '2026-04-01T00:00:00Z',
          updated_at: '2026-04-01T00:00:00Z',
        });
      }),
    );

    renderStatefulDrawer({
      initialColumnRule: {
        column: 'first_name',
        action: 'fake',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
        preset_id: customFakePreset.id,
        transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      },
      initialPresets: [...SAMPLE_PRESETS, customFakePreset],
    });

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');

    // Open Edit preset form, enter an invalid link group, and verify update is blocked.
    await user.click(within(dialog).getByRole('button', { name: /edit preset patient name/i }));
    fireEvent.change(linkGroupInput, { target: { value: 'patient identity!' } });
    const editForm = within(dialog).getByTestId('preset-save-form');
    expect(within(editForm).getByRole('alert')).toHaveTextContent(
      'Fix the invalid link group before saving this preset.',
    );
    expect(within(editForm).getByRole('button', { name: /save changes/i })).toBeDisabled();
    fireEvent.submit(editForm);
    expect(updateSpy).not.toHaveBeenCalled();

    // Cancel edit and open Save as preset; creation must also be blocked.
    await user.click(within(editForm).getByRole('button', { name: /^cancel$/i }));
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(dialog).getByTestId('preset-save-form');
    const nameInput = within(saveForm).getByRole('textbox', { name: 'Preset name' });
    await user.click(nameInput);
    await user.paste('Blocked Preset');

    expect(within(saveForm).getByRole('alert')).toHaveTextContent(
      'Fix the invalid link group before saving this preset.',
    );
    const createBtn = within(saveForm).getByRole('button', { name: /create preset/i });
    expect(createBtn).toBeDisabled();
    fireEvent.submit(saveForm);
    expect(createSpy).not.toHaveBeenCalled();

    // Fixing the link group clears the error, re-enables Create preset, and persists the new value.
    await user.clear(linkGroupInput);
    await user.click(linkGroupInput);
    await user.paste('patient_identity_v2');
    expect(within(saveForm).queryByRole('alert')).not.toBeInTheDocument();
    expect(createBtn).toBeEnabled();

    await user.click(createBtn);
    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Blocked Preset',
        action: 'fake',
        transform_params: { kind: 'first_name', link_group: 'patient_identity_v2' },
      }),
    );
  });

  it('isolates invalid link_group drafts across tables with identical column names', async () => {
    const user = userEvent.setup();

    function MultiTableHarness() {
      const [activeTable, setActiveTable] = useState<'Patients' | 'Providers'>('Patients');
      const [rulesByTable, setRulesByTable] = useState<
        Record<'Patients' | 'Providers', PolicyColumnRule>
      >({
        Patients: {
          column: 'first_name',
          action: 'fake',
          classification: 'phi.direct',
          key_name: 'patient-token-key',
          transform_params: { kind: 'first_name', link_group: 'patient_identity' },
        },
        Providers: {
          column: 'first_name',
          action: 'fake',
          classification: 'phi.direct',
          key_name: 'patient-token-key',
          transform_params: { kind: 'first_name', link_group: 'provider_identity' },
        },
      });

      const columnRule = rulesByTable[activeTable];
      const tableRule: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: activeTable,
        entity_type: activeTable === 'Patients' ? 'patient' : 'provider',
        entity_key_column: 'id',
        columns: [columnRule],
        rows: [],
      };

      return (
        <div>
          <button
            type="button"
            onClick={() =>
              setActiveTable((prev) => (prev === 'Patients' ? 'Providers' : 'Patients'))
            }
          >
            Switch table
          </button>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={tableRule}
            columnRule={columnRule}
            presets={SAMPLE_PRESETS}
            editable
            canAuthor
            canPreview={false}
            onUpdateColumn={(patch) =>
              setRulesByTable((prev) => ({
                ...prev,
                [activeTable]: { ...prev[activeTable], ...patch },
              }))
            }
            onClose={vi.fn()}
          />
        </div>
      );
    }

    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');
    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <MultiTableHarness />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    expect(linkGroupInput).toHaveValue('patient_identity');

    // Enter an invalid draft on dbo.Patients.first_name.
    await user.clear(linkGroupInput);
    await user.click(linkGroupInput);
    await user.paste('patient identity!');
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();

    // Switch to dbo.Providers.first_name without remounting the drawer.
    fireEvent.click(screen.getByRole('button', { name: /switch table/i }));
    expect(within(dialog).getByLabelText('Link group')).toHaveValue('provider_identity');
    expect(
      within(dialog).queryByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).not.toBeInTheDocument();

    // Save as preset is not blocked on dbo.Providers.first_name.
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(dialog).getByTestId('preset-save-form');
    expect(within(saveForm).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(saveForm).getByRole('button', { name: /create preset/i })).toBeEnabled();
  });

  it('edits all five leaf action parameters inside json_mask path rules', async () => {
    const user = userEvent.setup();
    const { onUpdateSpy } = renderStatefulDrawer({
      initialColumnRule: {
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
              path: '$.patient.mrn',
              action: 'tokenize',
              key_name: 'patient-token-key',
              transform_params: { format_preserving: false },
            },
            {
              path: '$.patient.name',
              action: 'fake',
              transform_params: { kind: 'full_name' },
            },
            {
              path: '$.patient.dob',
              action: 'date_shift',
              key_name: 'patient-token-key',
              transform_params: { max_days: 90, generalize_over_89: false },
            },
            {
              path: '$.patient.age',
              action: 'generalize',
              transform_params: { mode: { bucket: 10 } },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    // 1. redact
    const redactCard = screen.getByTestId('path-rule-0');
    const maskCharInput = within(redactCard).getByLabelText('Mask char');
    expect(maskCharInput).toHaveValue('*');
    fireEvent.change(maskCharInput, { target: { value: '#' } });
    expect(maskCharInput).toHaveValue('#');

    const keepLastInput = within(redactCard).getByLabelText('Keep last (0–4)');
    expect(keepLastInput).toHaveValue(4);
    fireEvent.change(keepLastInput, { target: { value: '2' } });
    expect(keepLastInput).toHaveValue(2);
    fireEvent.change(keepLastInput, { target: { value: '' } });
    expect(keepLastInput).toHaveValue(null);

    // 2. tokenize
    const tokenizeCard = screen.getByTestId('path-rule-1');
    const fpeCheckbox = within(tokenizeCard).getByRole('checkbox', {
      name: 'Format-preserving (FPE)',
    });
    expect(fpeCheckbox).not.toBeChecked();
    await user.click(fpeCheckbox);
    expect(fpeCheckbox).toBeChecked();

    // 3. fake
    const fakeCard = screen.getByTestId('path-rule-2');
    const fakeSelect = within(fakeCard).getByRole('combobox', { name: 'Fake category' });
    expect(fakeSelect).toHaveValue('full_name');
    expect(within(fakeSelect).getByRole('option', { name: 'Auto (infer from path)' })).toHaveValue(
      '',
    );
    await user.selectOptions(fakeSelect, 'email');
    expect(fakeSelect).toHaveValue('email');
    await user.selectOptions(fakeSelect, '');
    expect(fakeSelect).toHaveValue('');
    const clearFakeCall = onUpdateSpy.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(clearFakeCall?.transform_params?.path_rules?.[2]?.transform_params).toBeUndefined();

    // 4. date_shift
    const dateShiftCard = screen.getByTestId('path-rule-3');
    const maxDaysInput = within(dateShiftCard).getByLabelText('Max shift days');
    expect(maxDaysInput).toHaveAttribute('max', '3650');
    expect(maxDaysInput).toHaveValue(90);
    fireEvent.change(maxDaysInput, { target: { value: '365' } });
    expect(maxDaysInput).toHaveValue(365);
    fireEvent.change(maxDaysInput, { target: { value: '' } });
    expect(maxDaysInput).toHaveValue(null);

    const hipaaCheckbox = within(dateShiftCard).getByRole('checkbox', {
      name: 'HIPAA Safe Harbor age > 89 top-coding',
    });
    expect(hipaaCheckbox).not.toBeChecked();
    await user.click(hipaaCheckbox);
    expect(hipaaCheckbox).toBeChecked();

    // 5. generalize
    const generalizeCard = screen.getByTestId('path-rule-4');
    const modeSelect = within(generalizeCard).getByRole('combobox', { name: 'Mode' });
    expect(modeSelect).toHaveValue('bucket');
    const bucketInput = within(generalizeCard).getByLabelText('Bucket width');
    expect(bucketInput).toHaveValue(10);
    fireEvent.change(bucketInput, { target: { value: '5' } });
    expect(bucketInput).toHaveValue(5);
    fireEvent.change(bucketInput, { target: { value: '' } });
    expect(bucketInput).toHaveValue(null);

    await user.selectOptions(modeSelect, 'zip3_safe_harbor');
    expect(modeSelect).toHaveValue('zip3_safe_harbor');
    expect(within(generalizeCard).queryByLabelText('Bucket width')).not.toBeInTheDocument();

    await user.selectOptions(modeSelect, '');
    expect(modeSelect).toHaveValue('');
    const clearGeneralizeCall = onUpdateSpy.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(
      clearGeneralizeCall?.transform_params?.path_rules?.[4]?.transform_params,
    ).toBeUndefined();
  });

  it('edits leaf action parameters inside xml_mask path rules across all five leaf actions', async () => {
    const user = userEvent.setup();
    const { onUpdateSpy } = renderStatefulDrawer({
      initialColumnRule: {
        column: 'xml_document',
        action: 'xml_mask',
        classification: 'phi.direct',
        transform_params: {
          path_rules: [
            {
              path: '/record/patient/ssn',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
            {
              path: '/record/patient/mrn',
              action: 'tokenize',
              key_name: 'patient-token-key',
            },
            {
              path: '/record/patient/name',
              action: 'fake',
            },
            {
              path: '/record/patient/dob',
              action: 'date_shift',
              key_name: 'patient-token-key',
              transform_params: { max_days: 120 },
            },
            {
              path: '/record/patient/zip',
              action: 'generalize',
              transform_params: { mode: 'year_only' },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    // redact
    const redactCard = screen.getByTestId('path-rule-0');
    fireEvent.change(within(redactCard).getByLabelText('Mask char'), { target: { value: 'X' } });
    fireEvent.change(within(redactCard).getByLabelText('Keep last (0–4)'), {
      target: { value: '3' },
    });

    // tokenize
    const tokenizeCard = screen.getByTestId('path-rule-1');
    await user.click(
      within(tokenizeCard).getByRole('checkbox', { name: 'Format-preserving (FPE)' }),
    );

    // fake
    const fakeCard = screen.getByTestId('path-rule-2');
    await user.selectOptions(
      within(fakeCard).getByRole('combobox', { name: 'Fake category' }),
      'phone',
    );

    // date_shift
    const dateShiftCard = screen.getByTestId('path-rule-3');
    fireEvent.change(within(dateShiftCard).getByLabelText('Max shift days'), {
      target: { value: '45' },
    });
    await user.click(
      within(dateShiftCard).getByRole('checkbox', {
        name: 'HIPAA Safe Harbor age > 89 top-coding',
      }),
    );

    // generalize
    const generalizeCard = screen.getByTestId('path-rule-4');
    await user.selectOptions(
      within(generalizeCard).getByRole('combobox', { name: 'Mode' }),
      'bucket',
    );
    fireEvent.change(within(generalizeCard).getByLabelText('Bucket width'), {
      target: { value: '20' },
    });

    const lastCall = onUpdateSpy.mock.calls.at(-1)?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(lastCall?.transform_params?.path_rules).toEqual([
      {
        path: '/record/patient/ssn',
        action: 'redact',
        transform_params: { mask_char: 'X', keep_last: 3 },
      },
      {
        path: '/record/patient/mrn',
        action: 'tokenize',
        key_name: 'patient-token-key',
        transform_params: { format_preserving: true },
      },
      {
        path: '/record/patient/name',
        action: 'fake',
        transform_params: { kind: 'phone' },
      },
      {
        path: '/record/patient/dob',
        action: 'date_shift',
        key_name: 'patient-token-key',
        transform_params: { max_days: 45, generalize_over_89: true },
      },
      {
        path: '/record/patient/zip',
        action: 'generalize',
        transform_params: { mode: { bucket: 20 } },
      },
    ]);
  });

  it('clamps an unblurred top-level generalize bucket draft on preset submit and clears mode to null on Auto', async () => {
    const user = userEvent.setup();
    let capturedCreateBody: {
      name: string;
      action: string;
      transform_params?: unknown;
    } | null = null;
    server.use(
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        capturedCreateBody = (await request.json()) as {
          name: string;
          action: string;
          transform_params?: unknown;
        };
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000501',
            name: capturedCreateBody.name,
            description: '',
            action: capturedCreateBody.action,
            key_name: null,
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

    const { onUpdateSpy } = renderStatefulDrawer({
      initialColumnRule: {
        column: 'age',
        action: 'generalize',
        classification: 'phi.quasi',
        transform_params: { mode: { bucket: 10 } },
      },
    });

    await user.click(screen.getByRole('button', { name: /save as preset/i }));
    const saveForm = screen.getByTestId('preset-save-form');
    await user.type(within(saveForm).getByRole('textbox', { name: 'Preset name' }), 'Age Bucket');

    const bucketInput = screen.getByRole('spinbutton', { name: 'Bucket width' });
    fireEvent.change(bucketInput, { target: { value: '1' } });
    expect(bucketInput).toHaveValue(1);
    fireEvent.submit(saveForm);

    await waitFor(() => {
      expect(capturedCreateBody).not.toBeNull();
    });
    expect(capturedCreateBody).toMatchObject({
      name: 'Age Bucket',
      action: 'generalize',
      transform_params: { mode: { bucket: 2 } },
    });
    expect(bucketInput).toHaveValue(2);

    // Clearing mode to Auto passes null at top level.
    const modeSelect = screen.getByRole('combobox', { name: 'Generalization mode' });
    await user.selectOptions(modeSelect, '');
    const clearModeCall = onUpdateSpy.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(clearModeCall?.transform_params).toBeNull();
  });

  it('keeps focus inside transform-preset-drawer on Delete path rule, Clear link group, and preset form save', async () => {
    const user = userEvent.setup();
    render(
      <main id="main-content" tabIndex={-1}>
        <span>Background workspace</span>
      </main>,
    );

    // 1. Delete path rule (3 -> 2 -> 1) keeps focus inside the drawer and never falls back to #main-content or body.
    const pathDrawer = renderStatefulDrawer({
      initialColumnRule: {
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
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
            {
              path: '$.patient.name',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 2 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });
    const drawer = screen.getByTestId('transform-preset-drawer');
    const deleteRule2 = within(drawer).getByRole('button', { name: 'Delete path rule 2' });
    deleteRule2.focus();
    await user.keyboard('{Enter}');
    expect(within(drawer).getByRole('button', { name: 'Delete path rule 2' })).toHaveFocus();
    expect(drawer.contains(document.activeElement)).toBe(true);

    // Deleting from 2 -> 1 disables the remaining Delete button, so focus moves to Add rule inside the drawer.
    await user.keyboard('{Enter}');
    expect(within(drawer).getByTestId('add-path-rule-button')).toHaveFocus();
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.getElementById('main-content')).not.toHaveFocus();
    pathDrawer.unmount();

    // 2. Clear link group restores focus to the Link group input inside the drawer.
    const linkDrawer = renderStatefulDrawer({
      initialColumnRule: {
        column: 'email',
        action: 'fake',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
        transform_params: { kind: 'email', link_group: 'patient_identity' },
      },
    });
    const linkDialog = screen.getByTestId('transform-preset-drawer');
    const clearLinkGroupBtn = within(linkDialog).getByRole('button', { name: /clear link group/i });
    clearLinkGroupBtn.focus();
    await user.keyboard('{Enter}');
    expect(within(linkDialog).getByLabelText('Link group')).toHaveFocus();
    expect(linkDialog.contains(document.activeElement)).toBe(true);

    // 3. Saving a new preset via the inline preset form restores focus inside the drawer.
    await user.click(within(linkDialog).getByRole('button', { name: /save as preset/i }));
    const presetForm = within(linkDialog).getByTestId('preset-save-form');
    await user.type(within(presetForm).getByLabelText(/preset name/i), 'Focus Test Preset');
    const createBtn = within(presetForm).getByRole('button', { name: /create preset/i });
    createBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(within(linkDialog).queryByTestId('preset-save-form')).not.toBeInTheDocument();
    });
    expect(linkDialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    linkDrawer.unmount();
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

  it('renders mutually exclusive compiler status badges for passed, warning, and failed conditional previews and blocks Apply Override on errors', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    let previewMode: 'warning' | 'error' | 'pass' = 'warning';

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        if (previewMode === 'error') {
          return HttpResponse.json(
            { error: { code: 'invalid_argument', message: 'Invalid SQL predicate syntax.' } },
            { status: 422 },
          );
        }
        return HttpResponse.json({
          columns: [
            {
              column: 'mrn',
              action: 'redact',
              dropped: false,
              samples: [{ input: 'MRN-1001', output: '****1001' }],
              warnings:
                previewMode === 'warning'
                  ? ['HIPAA Safe Harbor recommends full redaction for direct PHI.']
                  : [],
            },
          ],
        });
      }),
    );

    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');
    const overrideTableRule: PolicyTableRule = {
      ...SAMPLE_TABLE_RULE,
      rows: [
        {
          when: "region = 'EU'",
          column_overrides: {
            mrn: { action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
          },
        },
      ],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={overrideTableRule}
            columnRule={SAMPLE_COLUMN_RULE}
            presets={SAMPLE_PRESETS}
            editable
            canAuthor
            canPreview
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: { action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
              onApply,
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });

    // 1. Warning state: amber badge shown, green Compiler check passed never shown, Apply Override enabled.
    const warningBadge = await within(dialog).findByTestId('compiler-check-warning-badge');
    expect(warningBadge).toHaveTextContent('Passed with 1 warning');
    expect(within(dialog).queryByTestId('compiler-check-passed-badge')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('compiler-check-failed-badge')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('apply-override-button')).toBeEnabled();

    // 2. Error state: red failed badge shown, Apply Override disabled.
    previewMode = 'error';
    const predicateInput = within(dialog).getByLabelText(/when condition/i);
    await user.clear(predicateInput);
    await user.click(predicateInput);
    await user.paste('region === INVALID');

    const failedBadge = await within(dialog).findByTestId('compiler-check-failed-badge');
    expect(failedBadge).toHaveTextContent('Compiler check failed');
    expect(within(dialog).queryByTestId('compiler-check-passed-badge')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('compiler-check-warning-badge')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('apply-override-button')).toBeDisabled();

    // 3. Passed with 0 warnings: green Compiler check passed badge shown and Apply Override enabled.
    previewMode = 'pass';
    await user.clear(predicateInput);
    await user.click(predicateInput);
    await user.paste("region = 'US'");

    const passedBadge = await within(dialog).findByTestId('compiler-check-passed-badge');
    expect(passedBadge).toHaveTextContent('Compiler check passed');
    expect(within(dialog).queryByTestId('compiler-check-warning-badge')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('compiler-check-failed-badge')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('apply-override-button')).toBeEnabled();

    await user.click(within(dialog).getByTestId('apply-override-button'));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps link-group validation errors on Link group, blocks Apply Override without polluting When condition, and allows Apply when canPreview is false', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');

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
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: { action: 'fake', transform_params: { kind: 'first_name' } },
              onApply,
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });
    const applyBtn = within(dialog).getByTestId('apply-override-button');
    // Allowed when canPreview is false and fields are valid.
    expect(applyBtn).toBeEnabled();

    // Enter invalid link group.
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    await user.click(linkGroupInput);
    await user.paste('invalid group!');

    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();
    expect(applyBtn).toBeDisabled();

    // Editing When condition must not clear the Link group error or pollute When condition.
    const predicateInput = within(dialog).getByLabelText(/when condition/i);
    await user.clear(predicateInput);
    await user.click(predicateInput);
    await user.paste("region = 'APAC'");
    expect(
      within(dialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByText(/fix the invalid link group before applying/i),
    ).not.toBeInTheDocument();
    expect(applyBtn).toBeDisabled();

    // Clearing the invalid link group re-enables Apply Override.
    await user.click(within(dialog).getByRole('button', { name: /clear link group/i }));
    expect(applyBtn).toBeEnabled();

    // Empty predicate disables Apply Override.
    await user.clear(predicateInput);
    expect(applyBtn).toBeDisabled();

    await user.click(predicateInput);
    await user.paste("region = 'APAC'");
    expect(applyBtn).toBeEnabled();
    await user.click(applyBtn);
    expect(onApply).toHaveBeenCalledWith("region = 'APAC'", {
      action: 'fake',
      transform_params: { kind: 'first_name' },
    });
  });

  it('guards dirty conditional override edits with an inline discard confirmation bar on close, Cancel, backdrop click, and Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');

    const { rerender } = render(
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
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: { action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
              siblingColumns: ['dob', 'ssn'],
              onApply: vi.fn(),
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });

    // Shared-predicate notice lists all sibling columns.
    const notice = within(dialog).getByTestId('shared-predicate-notice');
    expect(notice).toHaveTextContent(
      /shared condition: editing this predicate also updates sibling overrides dob and ssn\./i,
    );

    // Clean drawer closes immediately without confirmation.
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();

    // Make the drawer dirty by editing the predicate.
    const predicateInput = within(dialog).getByLabelText(/when condition/i);
    await user.clear(predicateInput);
    await user.click(predicateInput);
    await user.paste("region = 'US'");

    // 1. Cancel shows inline discard bar; Keep editing preserves edits.
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    expect(onClose).not.toHaveBeenCalled();
    const confirmBar = within(dialog).getByTestId('override-discard-confirm-bar');
    expect(within(confirmBar).getByRole('button', { name: /keep editing/i })).toHaveFocus();
    await user.click(within(confirmBar).getByRole('button', { name: /keep editing/i }));
    expect(within(dialog).queryByTestId('override-discard-confirm-bar')).not.toBeInTheDocument();
    expect(predicateInput).toHaveValue("region = 'US'");

    // 2. Header close button shows inline discard bar; Escape dismisses the bar back to editing.
    await user.click(
      within(dialog).getByRole('button', { name: /close conditional override panel/i }),
    );
    expect(within(dialog).getByTestId('override-discard-confirm-bar')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(within(dialog).queryByTestId('override-discard-confirm-bar')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // 3. Escape while dirty shows inline discard bar.
    await user.keyboard('{Escape}');
    expect(within(dialog).getByTestId('override-discard-confirm-bar')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /keep editing/i }));

    // 4. Backdrop click while dirty shows inline discard bar; Discard changes closes the drawer.
    const backdrop = dialog.parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    expect(within(dialog).getByTestId('override-discard-confirm-bar')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /discard changes/i }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Rerender without siblingColumns to confirm notice is omitted.
    rerender(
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
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: { action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } },
              onApply: vi.fn(),
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );
    expect(within(dialog).queryByTestId('shared-predicate-notice')).not.toBeInTheDocument();
  });

  it('wires When condition and Link group via FormField without polluting When condition on link group errors', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const fakeColumnRule: PolicyColumnRule = {
      column: 'email',
      action: 'fake',
      classification: 'phi.direct',
      key_name: 'patient-token-key',
      transform_params: { kind: 'email' },
    };

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={{
                ...SAMPLE_TABLE_RULE,
                columns: [fakeColumnRule],
                rows: [
                  {
                    when: "diagnosis_code LIKE 'F%'",
                    column_overrides: {
                      email: {
                        action: 'fake',
                        key_name: 'patient-token-key',
                        transform_params: { kind: 'email' },
                      },
                    },
                  },
                ],
              }}
              columnRule={fakeColumnRule}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={onClose}
              conditionalOverride={{
                rowRuleIndex: 0,
                predicate: "diagnosis_code LIKE 'F%'",
                override: {
                  action: 'fake',
                  key_name: 'patient-token-key',
                  transform_params: { kind: 'email' },
                },
                onApply,
              }}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const predicateInput = within(dialog).getByLabelText('When condition');
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    const applyButton = within(dialog).getByTestId('apply-override-button');

    // Initially valid: FormField omits aria-invalid/aria-describedby and keeps outline border.
    expect(predicateInput).toHaveAttribute('id');
    expect(predicateInput).not.toHaveAttribute('aria-invalid');
    expect(predicateInput).not.toHaveAttribute('aria-describedby');
    expect(predicateInput).toHaveClass('border-outline');
    expect(predicateInput).not.toHaveClass('border-rose-600');
    expect(linkGroupInput).toHaveAttribute('id');

    // Entering an invalid link group marks Link group invalid and disables Apply Override
    // without polluting When condition.
    await user.click(linkGroupInput);
    await user.paste('bad group!');
    expect(linkGroupInput).toHaveAttribute('aria-invalid', 'true');
    expect(predicateInput).not.toHaveAttribute('aria-invalid');
    expect(predicateInput).not.toHaveAttribute('aria-describedby');
    expect(predicateInput).toHaveClass('border-outline');
    expect(applyButton).toBeDisabled();

    // Clearing the predicate keeps Apply Override disabled without leaking link-group error.
    await user.clear(predicateInput);
    expect(predicateInput).not.toHaveAttribute('aria-invalid');
    expect(applyButton).toBeDisabled();

    // Fixing both re-enables Apply Override and submits cleanly.
    await user.click(predicateInput);
    await user.paste("diagnosis_code LIKE 'Z%'");
    await user.clear(linkGroupInput);
    await user.paste('patient_identity');
    expect(applyButton).toBeEnabled();

    await user.click(applyButton);
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith("diagnosis_code LIKE 'Z%'", {
      action: 'fake',
      key_name: 'patient-token-key',
      transform_params: { kind: 'email', link_group: 'patient_identity' },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('enforces read-only mode with a lock banner when tableRule.mode is preserve_destination (column and conditional override modes)', () => {
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const onUpdateColumn = vi.fn();
    const onApply = vi.fn();
    const preservedTableRule: PolicyTableRule = {
      ...SAMPLE_TABLE_RULE,
      mode: 'preserve_destination',
    };

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={preservedTableRule}
              columnRule={SAMPLE_COLUMN_RULE}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('transform-preset-preserved-notice')).toHaveTextContent(
      /rules are locked while table mode is set to preserve destination/i,
    );
    expect(within(dialog).getByLabelText(/workspace preset/i)).toBeDisabled();
    expect(within(dialog).getByLabelText(/^action$/i)).toBeDisabled();
    expect(within(dialog).getByLabelText(/^key name$/i)).toBeDisabled();
    expect(
      within(dialog).queryByRole('button', { name: /save as preset/i }),
    ).not.toBeInTheDocument();

    rerender(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={preservedTableRule}
              columnRule={SAMPLE_COLUMN_RULE}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
              conditionalOverride={{
                rowRuleIndex: 0,
                predicate: "diagnosis_code LIKE 'F%'",
                override: { action: 'redact', transform_params: { keep_last: 4 } },
                onApply,
              }}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const overrideDialog = screen.getByRole('dialog');
    expect(
      within(overrideDialog).getByTestId('transform-preset-preserved-notice'),
    ).toHaveTextContent(/rules are locked while table mode is set to preserve destination/i);
    expect(within(overrideDialog).getByLabelText('When condition')).toBeDisabled();
    expect(within(overrideDialog).getByLabelText(/workspace preset/i)).toBeDisabled();
    expect(within(overrideDialog).getByLabelText(/^action$/i)).toBeDisabled();
    expect(within(overrideDialog).queryByTestId('apply-override-button')).not.toBeInTheDocument();
    expect(onUpdateColumn).not.toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('toggles key_name visibility for character_scramble only when consistent is enabled', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'order_code',
        action: 'character_scramble',
        classification: 'phi.direct',
        transform_params: { preserve_case: true, consistent: false },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');

    // Non-consistent mode hides key_name.
    expect(within(dialog).queryByLabelText(/^key name$/i)).not.toBeInTheDocument();
    const preserveCaseBox = within(dialog).getByRole('checkbox', { name: /preserve case/i });
    const consistentBox = within(dialog).getByRole('checkbox', { name: /consistent/i });
    expect(preserveCaseBox).toBeChecked();
    expect(consistentBox).not.toBeChecked();

    // Enabling consistent reveals key_name.
    await user.click(consistentBox);
    expect(consistentBox).toBeChecked();
    expect(within(dialog).getByLabelText(/^key name$/i)).toBeInTheDocument();

    // Disabling consistent hides key_name again.
    await user.click(consistentBox);
    expect(within(dialog).queryByLabelText(/^key name$/i)).not.toBeInTheDocument();
  });

  it('edits regex_mask patterns, syncs capture group rows, validates syntax, enforces lower-env fallback, and navigates live preview samples', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: true,
      initialColumnRule: {
        column: 'order_reference',
        action: 'regex_mask',
        classification: 'phi.direct',
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');

    // Uses wide 460px drawer width and renders default 2-group regex rule.
    expect(dialog).toHaveClass('max-w-[460px]');
    expect(within(dialog).getByTestId('regex-mask-rules')).toBeInTheDocument();
    expect(within(dialog).getByTestId('regex-rule-0-group-0')).toBeInTheDocument();
    expect(within(dialog).getByTestId('regex-rule-0-group-1')).toBeInTheDocument();

    // Lower-env blocks `keep` on no-match fallback for sensitive columns.
    const fallbackSelect = within(dialog).getByTestId('no-match-fallback-select');
    const keepOption = within(fallbackSelect).getByRole<HTMLOptionElement>('option', {
      name: /keep raw value/i,
    });
    expect(keepOption.disabled).toBe(true);

    // Live preview loads 5 samples with pager navigation and highlighted capture groups.
    await waitFor(() => {
      expect(within(dialog).getByTestId('regex-preview-pager')).toHaveTextContent('Sample 1 of 5');
    });
    expect(within(dialog).getByTestId('regex-preview-before')).toHaveTextContent(
      'ProductId:123-BuyerId:234',
    );
    expect(within(dialog).getByTestId('regex-preview-after')).toHaveTextContent(
      /^ProductId:\d{3}-BuyerId:\*\*\*$/,
    );

    const nextBtn = within(dialog).getByRole('button', { name: /next sample/i });
    await user.click(nextBtn);
    expect(within(dialog).getByTestId('regex-preview-pager')).toHaveTextContent('Sample 2 of 5');
    expect(within(dialog).getByTestId('regex-preview-before')).toHaveTextContent(
      'ProductId:456-BuyerId:789',
    );

    // Editing pattern to 3 capture groups adds Group 3 automatically.
    const patternInput = within(dialog).getByTestId('regex-pattern-input-0');
    await user.clear(patternInput);
    fireEvent.change(patternInput, { target: { value: '^([A-Z]+)-([0-9]+)-([0-9]+)$' } });
    expect(within(dialog).getByTestId('regex-rule-0-group-2')).toBeInTheDocument();

    // Entering an invalid lookahead pattern wires aria-invalid and aria-describedby to the polite live error.
    fireEvent.change(patternInput, { target: { value: '(?=foo)([0-9]+)' } });
    expect(patternInput).toHaveAttribute('aria-invalid', 'true');
    const lookaheadErrorId = patternInput.getAttribute('aria-describedby');
    expect(lookaheadErrorId).toBeTruthy();
    const lookaheadErrorEl = document.getElementById(lookaheadErrorId ?? '');
    expect(lookaheadErrorEl).not.toBeNull();
    expect(lookaheadErrorEl).toHaveAttribute('aria-live', 'polite');
    expect(lookaheadErrorEl).toHaveTextContent(/lookahead/i);
  });

  it.each([
    {
      action: 'json_mask' as const,
      label: /JSONPath expression/i,
      validPath: '$.patient.ssn',
      invalidPath: 'patient.ssn',
      invalidMessage: /JSONPath must start with `\$/i,
    },
    {
      action: 'xml_mask' as const,
      label: /XPath expression/i,
      validPath: '/record/patient/ssn',
      invalidPath: 'record/patient/ssn',
      invalidMessage: /XPath must start with `\//i,
    },
  ])(
    'wires aria-invalid and aria-describedby on $action path inputs only when syntax is invalid',
    async ({ action, label, validPath, invalidPath, invalidMessage }) => {
      const user = userEvent.setup();
      renderHarness({
        canPreview: false,
        initialColumnRule: {
          column: 'clinical_payload',
          action,
          classification: 'phi.direct',
          transform_params: {
            path_rules: [
              {
                path: validPath,
                action: 'redact',
                transform_params: { mask_char: '*', keep_last: 4 },
              },
            ],
            on_parse_error: 'null',
          },
        },
      });

      await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
      const dialog = screen.getByRole('dialog');
      const card = within(dialog).getByTestId('path-rule-0');
      const pathInput = within(card).getByLabelText(label);

      // Valid path omits aria-invalid and aria-describedby.
      expect(pathInput).not.toHaveAttribute('aria-invalid');
      expect(pathInput).not.toHaveAttribute('aria-describedby');

      // Clearing the path sets aria-invalid="true" and links aria-describedby to the error element.
      await user.clear(pathInput);
      expect(pathInput).toHaveAttribute('aria-invalid', 'true');
      const requiredDescribedBy = pathInput.getAttribute('aria-describedby');
      expect(requiredDescribedBy).toBeTruthy();
      const requiredErrorEl = document.getElementById(requiredDescribedBy ?? '');
      expect(requiredErrorEl).not.toBeNull();
      expect(requiredErrorEl).toHaveAttribute('aria-live', 'polite');
      expect(requiredErrorEl).toHaveTextContent(/Path expression is required\./i);

      // Invalid syntax prefix keeps aria-invalid="true" and updates the linked error message.
      await user.paste(invalidPath);
      expect(pathInput).toHaveAttribute('aria-invalid', 'true');
      const syntaxDescribedBy = pathInput.getAttribute('aria-describedby');
      expect(syntaxDescribedBy).toBe(requiredDescribedBy);
      expect(document.getElementById(syntaxDescribedBy ?? '')).toHaveTextContent(invalidMessage);

      // Restoring a valid path clears aria-invalid and omits aria-describedby.
      await user.clear(pathInput);
      await user.paste(validPath);
      expect(pathInput).not.toHaveAttribute('aria-invalid');
      expect(pathInput).not.toHaveAttribute('aria-describedby');
    },
  );

  it('supports Escape dismissal when focus is inside docked aside, respects nested preset form Escape, ignores outside Escape, and restores returnFocusRef on explicit close', async () => {
    const user = userEvent.setup();

    function DockedHarness() {
      const [open, setOpen] = useState(false);
      const [columnRule, setColumnRule] = useState<PolicyColumnRule>(SAMPLE_COLUMN_RULE);
      const triggerRef = useRef<HTMLButtonElement | null>(null);

      return (
        <div>
          <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
            Open docked mrn panel
          </button>
          <input aria-label="Outside filter" type="text" />
          {open && (
            <TransformPresetDrawer
              docked
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={{ ...SAMPLE_TABLE_RULE, columns: [columnRule] }}
              columnRule={columnRule}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              returnFocusRef={triggerRef}
              onUpdateColumn={(patch) => setColumnRule((prev) => ({ ...prev, ...patch }))}
              onClose={() => setOpen(false)}
            />
          )}
        </div>
      );
    }

    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <DockedHarness />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const trigger = screen.getByRole('button', { name: /open docked mrn panel/i });
    const outsideInput = screen.getByLabelText(/outside filter/i);

    await user.click(trigger);
    const aside = screen.getByTestId('transform-preset-drawer');
    expect(aside.tagName).toBe('ASIDE');

    // Escape while focus is outside the docked aside must not close it.
    await user.click(outsideInput);
    expect(outsideInput).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('transform-preset-drawer')).toBeInTheDocument();
    expect(outsideInput).toHaveFocus();

    // Nested Save as preset form intercepts Escape first without closing the docked drawer.
    const savePresetBtn = within(aside).getByRole('button', { name: /save as preset/i });
    await user.click(savePresetBtn);
    const presetNameInput = within(aside).getByLabelText(/preset name/i);
    await user.click(presetNameInput);
    await user.keyboard('{Escape}');
    expect(within(aside).queryByLabelText(/preset name/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('transform-preset-drawer')).toBeInTheDocument();
    expect(savePresetBtn).toHaveFocus();

    // Pressing Escape again while focus is inside the docked aside closes it and restores trigger focus.
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('transform-preset-drawer')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Closing via the explicit close button also restores focus to the trigger.
    await user.click(trigger);
    const reopenedAside = screen.getByTestId('transform-preset-drawer');
    await user.click(
      within(reopenedAside).getByRole('button', { name: /close column rule panel for mrn/i }),
    );
    expect(screen.queryByTestId('transform-preset-drawer')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('supports inline flags, non-capturing and nested groups, lower-env secret defaults, and blocked group actions in regex_mask', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: true,
      initialColumnRule: {
        column: 'api_token',
        action: 'regex_mask',
        classification: 'secret',
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');

    // Default groups on a lower-env secret column must not use `redact`.
    const group0Select = within(dialog).getByLabelText<HTMLSelectElement>('Rule 1 Group 1 action');
    const group1Select = within(dialog).getByLabelText<HTMLSelectElement>('Rule 1 Group 2 action');
    expect(group0Select.value).toBe('character_scramble');
    expect(group1Select.value).toBe('character_scramble');

    // Blocked lower-env secret actions are disabled and labeled.
    for (const blocked of ['redact', 'keep', 'cast', 'generalize']) {
      const opt = within(group0Select).getByRole<HTMLOptionElement>('option', {
        name: `${blocked} (blocked in lower-env)`,
      });
      expect(opt.disabled).toBe(true);
    }
    const scrambleOpt = within(group0Select).getByRole<HTMLOptionElement>('option', {
      name: 'character_scramble',
    });
    expect(scrambleOpt.disabled).toBe(false);

    // Pattern with inline flag, non-capturing group, and nested capture validates cleanly.
    const patternInput = within(dialog).getByTestId('regex-pattern-input-0');
    fireEvent.change(patternInput, {
      target: { value: '(?i)(?:productid:)?([0-9]{2}([0-9]))-buyerid:([0-9]{3})' },
    });
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('regex-pattern-capture-summary-0')).toHaveTextContent(
      /2 top-level capture groups detected/i,
    );

    // Live preview highlights both top-level captures (`123` and `234`, not nested `3`).
    await waitFor(() => {
      const before = within(dialog).getByTestId('regex-preview-before');
      const spans = Array.from(before.querySelectorAll('span')).map((el) => el.textContent);
      expect(spans).toEqual(['123', '234']);
    });

    // Adding a second rule on a lower-env secret column defaults to character_scramble (not redact).
    await user.click(within(dialog).getByTestId('add-regex-rule-button'));
    const rule2Group1Select =
      within(dialog).getByLabelText<HTMLSelectElement>('Rule 2 Group 1 action');
    expect(rule2Group1Select.value).toBe('character_scramble');

    // Expanding capture groups on Rule 2 also defaults newly added groups to character_scramble.
    const rule2Pattern = within(dialog).getByTestId('regex-pattern-input-1');
    fireEvent.change(rule2Pattern, { target: { value: '(?:tok-)?([0-9]{4})-([A-Z]{2})' } });
    const rule2Group2Select =
      within(dialog).getByLabelText<HTMLSelectElement>('Rule 2 Group 2 action');
    expect(rule2Group2Select.value).toBe('character_scramble');
  });

  it('disables keep/cast/generalize while permitting redact (keep_last <= 4) for lower-env phi.direct regex groups', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'mrn',
        action: 'regex_mask',
        classification: 'phi.direct',
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');
    const group0Select = within(dialog).getByLabelText<HTMLSelectElement>('Rule 1 Group 1 action');

    for (const blocked of ['keep', 'cast', 'generalize']) {
      const opt = within(group0Select).getByRole<HTMLOptionElement>('option', {
        name: `${blocked} (blocked in lower-env)`,
      });
      expect(opt.disabled).toBe(true);
    }
    const redactOpt = within(group0Select).getByRole<HTMLOptionElement>('option', {
      name: 'redact',
    });
    expect(redactOpt.disabled).toBe(false);

    // Group 2 defaults to redact with keep_last capped at 0–4 in lower-env.
    const group1Card = within(dialog).getByTestId('regex-rule-0-group-1');
    expect(within(group1Card).getByLabelText(/keep last \(0–4\)/i)).toBeInTheDocument();
  });

  it('configures noise mode, scale, bounds, keyed consistency, and preserve nulls in the drawer', async () => {
    const user = userEvent.setup();
    renderStatefulDrawer({
      initialColumnRule: {
        column: 'billing_amount',
        action: 'noise',
        classification: 'phi.direct',
        transform_params: {
          noise_mode: 'additive',
          scale: 10,
          preserve_nulls: true,
        },
      },
    });

    const dialog = screen.getByRole('dialog');
    const additiveRadio = within(dialog).getByRole('radio', { name: 'Additive' });
    const multRadio = within(dialog).getByRole('radio', { name: 'Multiplicative' });
    expect(additiveRadio).toHaveAttribute('aria-checked', 'true');
    expect(multRadio).toHaveAttribute('aria-checked', 'false');

    // Switch to Multiplicative mode.
    await user.click(multRadio);
    expect(multRadio).toHaveAttribute('aria-checked', 'true');
    expect(within(dialog).getByText(/maximum relative perturbation/i)).toBeInTheDocument();

    // Key selector is hidden until Consistent output (keyed) is enabled.
    expect(within(dialog).queryByLabelText(/^key name$/i)).not.toBeInTheDocument();
    const consistentBox = within(dialog).getByLabelText(/consistent output \(keyed\)/i);
    await user.click(consistentBox);
    expect(within(dialog).getByLabelText(/^key name$/i)).toBeInTheDocument();

    // Preserve NULL values is checked by default and can be toggled.
    const preserveNullsBox = within(dialog).getByLabelText(/preserve null values/i);
    expect(preserveNullsBox).toBeChecked();
    await user.click(preserveNullsBox);
    expect(preserveNullsBox).not.toBeChecked();
  });

  it('configures constant value and preserve nulls in the drawer', async () => {
    const user = userEvent.setup();
    renderStatefulDrawer({
      initialColumnRule: {
        column: 'status_code',
        action: 'constant',
        classification: 'public',
        transform_params: {
          value: 'ACTIVE',
          preserve_nulls: true,
        },
      },
    });

    const dialog = screen.getByRole('dialog');
    const valueInput = within(dialog).getByLabelText(/constant value/i);
    expect(valueInput).toHaveValue('ACTIVE');
    await user.clear(valueInput);
    await user.type(valueInput, 'ARCHIVED');
    expect(valueInput).toHaveValue('ARCHIVED');

    // Key selector is never shown for constant.
    expect(within(dialog).queryByLabelText(/^key name$/i)).not.toBeInTheDocument();

    const preserveNullsBox = within(dialog).getByLabelText(/preserve null values/i);
    expect(preserveNullsBox).toBeChecked();
  });

  it('reflects live, updating, and error previewStatus in the docked footer', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const session = issueMockSession('alex.steward');
    const renderDocked = (previewStatus: 'live' | 'updating' | 'error') => (
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              docked
              previewStatus={previewStatus}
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
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>
    );

    const { rerender } = render(renderDocked('live'));
    expect(screen.getByTestId('drawer-preview-status')).toHaveTextContent('Preview updates live');

    rerender(renderDocked('updating'));
    expect(screen.getByTestId('drawer-preview-status')).toHaveTextContent('Updating preview');

    rerender(renderDocked('error'));
    expect(screen.getByTestId('drawer-preview-status')).toHaveTextContent(
      'Preview paused on error',
    );
  });

  it('wires aria-invalid and aria-describedby on regex_mask pattern inputs for syntax and capture-group arity errors and clears them when valid', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'mrn',
        action: 'regex_mask',
        classification: 'phi.direct',
        transform_params: {
          regex_rules: [
            {
              pattern: '^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$',
              groups: [{ action: 'redact', transform_params: { mask_char: '*', keep_last: 0 } }],
            },
          ],
          on_no_match: 'redact',
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');
    const patternInput = within(dialog).getByTestId('regex-pattern-input-0');

    // Initial capture-group arity mismatch sets aria-invalid and links aria-describedby to polite error.
    expect(patternInput).toHaveAttribute('aria-invalid', 'true');
    const arityDescribedBy = patternInput.getAttribute('aria-describedby');
    expect(arityDescribedBy).toBeTruthy();
    const errorEl = document.getElementById(arityDescribedBy ?? '');
    expect(errorEl).not.toBeNull();
    expect(errorEl).toHaveAttribute('aria-live', 'polite');
    expect(errorEl).toHaveTextContent(
      /Pattern has 2 capture group\(s\) but 1 group rule\(s\) are configured\./i,
    );
    expect(within(dialog).queryByTestId('regex-pattern-capture-summary-0')).not.toBeInTheDocument();

    // Entering a syntax error keeps aria-invalid="true" and updates the same polite error node.
    fireEvent.change(patternInput, { target: { value: '^([0-9]+$' } });
    expect(patternInput).toHaveAttribute('aria-invalid', 'true');
    expect(patternInput.getAttribute('aria-describedby')).toBe(arityDescribedBy);
    expect(errorEl).toHaveTextContent(/invalid|unterminated|parenthes/i);
    expect(within(dialog).queryByTestId('regex-pattern-capture-summary-0')).not.toBeInTheDocument();

    // Restoring a valid pattern clears aria-invalid, omits aria-describedby, and restores capture summary.
    fireEvent.change(patternInput, { target: { value: '^ProductId:([0-9]{3})$' } });
    expect(patternInput).not.toHaveAttribute('aria-invalid');
    expect(patternInput).not.toHaveAttribute('aria-describedby');
    expect(within(dialog).getByTestId('regex-pattern-capture-summary-0')).toHaveTextContent(
      /1 top-level capture group detected/i,
    );
  });

  it('wires FormField error linkage and focuses Preset name on empty submission while leaving Preset name valid for unrelated errors', async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`${API_BASE}/transform-presets`, () =>
        HttpResponse.json(
          { error: { code: 'INTERNAL_ERROR', message: 'Preset storage unavailable' } },
          { status: 500 },
        ),
      ),
    );

    renderStatefulDrawer({
      initialColumnRule: {
        column: 'first_name',
        action: 'fake',
        classification: 'phi.direct',
        key_name: 'patient-token-key',
        transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      },
    });

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(dialog).getByTestId('preset-save-form');
    const nameInput = within(saveForm).getByRole('textbox', { name: 'Preset name' });

    // Valid initial state omits aria-invalid and aria-describedby.
    expect(nameInput).not.toHaveAttribute('aria-invalid');
    expect(nameInput).not.toHaveAttribute('aria-describedby');

    // Submitting with an empty name marks Preset name invalid, links role="alert" error, and focuses input.
    await user.click(within(saveForm).getByRole('button', { name: /create preset/i }));
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(nameInput).toHaveFocus();
    const errorId = nameInput.getAttribute('aria-describedby');
    expect(errorId).toBeTruthy();
    const nameErrorEl = document.getElementById(errorId ?? '');
    expect(nameErrorEl).not.toBeNull();
    expect(nameErrorEl).toHaveAttribute('role', 'alert');
    expect(nameErrorEl).toHaveTextContent('Enter a preset name.');

    // Editing Preset name clears the inline error and ARIA error attributes.
    await user.type(nameInput, 'Clinical Name Preset');
    expect(nameInput).not.toHaveAttribute('aria-invalid');
    expect(nameInput).not.toHaveAttribute('aria-describedby');

    // A server mutation error renders the form-level alert without marking Preset name invalid.
    await user.click(within(saveForm).getByRole('button', { name: /create preset/i }));
    await waitFor(() => {
      expect(within(saveForm).getByRole('alert')).toHaveTextContent('Preset storage unavailable');
    });
    expect(nameInput).not.toHaveAttribute('aria-invalid');
    expect(nameInput).not.toHaveAttribute('aria-describedby');

    // An invalid link group renders the form-level alert without marking Preset name invalid.
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    fireEvent.change(linkGroupInput, { target: { value: 'patient identity!' } });
    expect(within(saveForm).getByRole('alert')).toHaveTextContent(
      'Fix the invalid link group before saving this preset.',
    );
    expect(nameInput).not.toHaveAttribute('aria-invalid');
    expect(nameInput).not.toHaveAttribute('aria-describedby');
  });

  it('seeds compliant character_scramble defaults and disables blocked leaf actions for lower-env secret json_mask columns', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      environment: 'lower-env',
      initialColumnRule: {
        column: 'credentials_payload',
        action: 'json_mask',
        classification: 'secret',
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');

    // Shows inline lower-env guardrail note for secret columns.
    expect(within(dialog).getByTestId('semi-structured-lower-env-guardrail')).toHaveTextContent(
      /secret columns block keep, cast, redact, generalize, and noise leaf actions/i,
    );

    // Default path rule seeds character_scramble (with preserve_case: true), not redact.
    const rule0Card = within(dialog).getByTestId('path-rule-0');
    const rule0Select = within(rule0Card).getByLabelText<HTMLSelectElement>(/leaf action/i);
    expect(rule0Select.value).toBe('character_scramble');
    expect(within(rule0Card).getByLabelText<HTMLInputElement>(/preserve case/i).checked).toBe(true);

    // Blocked options are disabled with `(blocked in lower-env)` suffix; allowed options stay enabled.
    for (const blocked of ['keep', 'cast', 'redact', 'generalize']) {
      const opt = within(rule0Select).getByRole<HTMLOptionElement>('option', {
        name: `${blocked} (blocked in lower-env)`,
      });
      expect(opt.disabled).toBe(true);
    }
    for (const allowed of [
      'drop',
      'null',
      'tokenize',
      'fake',
      'date_shift',
      'character_scramble',
    ]) {
      const opt = within(rule0Select).getByRole<HTMLOptionElement>('option', { name: allowed });
      expect(opt.disabled).toBe(false);
    }

    // Adding a second path rule also seeds character_scramble (not redact).
    await user.click(within(dialog).getByTestId('add-path-rule-button'));
    const rule1Card = within(dialog).getByTestId('path-rule-1');
    const rule1Select = within(rule1Card).getByLabelText<HTMLSelectElement>(/leaf action/i);
    expect(rule1Select.value).toBe('character_scramble');
    expect(within(rule1Card).getByLabelText<HTMLInputElement>(/preserve case/i).checked).toBe(true);
  });

  it.each(['phi.direct', 'free_text_possible_phi'] as const)(
    'disables keep/cast/generalize while permitting redact (keep_last <= 4) for lower-env %s xml_mask columns',
    async (classification) => {
      const user = userEvent.setup();
      renderHarness({
        canPreview: false,
        environment: 'lower-env',
        initialColumnRule: {
          column: 'clinical_xml',
          action: 'xml_mask',
          classification,
        },
      });

      await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
      const dialog = screen.getByRole('dialog');

      expect(within(dialog).getByTestId('semi-structured-lower-env-guardrail')).toHaveTextContent(
        /block keep, cast, generalize, and noise leaf actions/i,
      );

      const rule0Card = within(dialog).getByTestId('path-rule-0');
      const rule0Select = within(rule0Card).getByLabelText<HTMLSelectElement>(/leaf action/i);
      expect(rule0Select.value).toBe('redact');

      for (const blocked of ['keep', 'cast', 'generalize']) {
        const opt = within(rule0Select).getByRole<HTMLOptionElement>('option', {
          name: `${blocked} (blocked in lower-env)`,
        });
        expect(opt.disabled).toBe(true);
      }
      const redactOpt = within(rule0Select).getByRole<HTMLOptionElement>('option', {
        name: 'redact',
      });
      expect(redactOpt.disabled).toBe(false);
      expect(within(rule0Card).getByLabelText(/keep last \(0–4\)/i)).toBeInTheDocument();
    },
  );

  it('preserves a loaded forbidden leaf action in Select while displaying an inline warning', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      environment: 'lower-env',
      initialColumnRule: {
        column: 'credentials_payload',
        action: 'json_mask',
        classification: 'secret',
        transform_params: {
          path_rules: [
            {
              path: '$.api.token',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');
    const rule0Card = within(dialog).getByTestId('path-rule-0');
    const rule0Select = within(rule0Card).getByLabelText<HTMLSelectElement>(/leaf action/i);

    // Pre-existing saved value remains visible in the select while warning the author.
    expect(rule0Select.value).toBe('redact');
    const warning = within(rule0Card).getByTestId('path-rule-0-blocked-action-warning');
    expect(warning).toHaveTextContent(/leaf action redact is blocked in lower-env for secret/i);

    // Switching to an allowed leaf action clears the warning.
    await user.selectOptions(rule0Select, 'tokenize');
    expect(rule0Select.value).toBe('tokenize');
    expect(within(rule0Card).queryByTestId('path-rule-0-blocked-action-warning')).toBeNull();
  });

  it.each([
    { environment: 'lower-env' as const, classification: 'public' as const },
    { environment: 'prod-analytics' as const, classification: 'secret' as const },
  ])(
    'leaves all semi-structured leaf actions enabled for $environment $classification columns',
    async ({ environment, classification }) => {
      const user = userEvent.setup();
      renderHarness({
        canPreview: false,
        environment,
        initialColumnRule: {
          column: 'payload_json',
          action: 'json_mask',
          classification,
        },
      });

      await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
      const dialog = screen.getByRole('dialog');

      expect(within(dialog).queryByTestId('semi-structured-lower-env-guardrail')).toBeNull();
      const rule0Card = within(dialog).getByTestId('path-rule-0');
      const rule0Select = within(rule0Card).getByLabelText<HTMLSelectElement>(/leaf action/i);
      expect(rule0Select.value).toBe('redact');

      const options = Array.from(rule0Select.querySelectorAll('option'));
      expect(options.every((opt) => !opt.disabled)).toBe(true);
      expect(options.every((opt) => !opt.textContent?.includes('blocked in lower-env'))).toBe(true);
    },
  );

  it('surfaces inline keysQuery error with Retry and manual fallback while preserving existing key_name', async () => {
    const user = userEvent.setup();
    let failKeys = true;

    server.use(
      http.get(`${API_BASE}/keys`, () => {
        if (failKeys) {
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'Tokenization key store unavailable' } },
            { status: 400 },
          );
        }
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8013-000000000055',
            name: 'patient-token-key',
            purpose: 'tokenization',
            version: 1,
            created_at: '2026-01-01T00:00:00Z',
          },
        ]);
      }),
    );

    renderDrawer({
      column: 'mrn',
      action: 'tokenize',
      classification: 'phi.direct',
      key_name: 'patient-token-key',
    });

    const dialog = screen.getByRole('dialog');

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/could not load tokenization keys/i);
    expect(alert).toHaveTextContent(/tokenization key store unavailable/i);

    const keyInput = within(dialog).getByLabelText(/^key name$/i);
    expect(keyInput.tagName).toBe('INPUT');
    expect(keyInput).toHaveValue('patient-token-key');

    failKeys = false;
    await user.click(within(alert).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    });
    const keySelect = within(dialog).getByLabelText(/^key name$/i);
    expect(keySelect.tagName).toBe('SELECT');
    expect(keySelect).toHaveValue('patient-token-key');
  });

  it('seeds custom_categorical values when switching JSON path rule and regex capture group actions', async () => {
    const user = userEvent.setup();

    const jsonDrawer = renderStatefulDrawer({
      initialColumnRule: {
        column: 'profile_json',
        action: 'json_mask',
        classification: 'phi.quasi',
        transform_params: {
          path_rules: [
            {
              path: '$.customer.tier',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });
    const jsonDialog = screen.getByRole('dialog');
    const rule0Card = within(jsonDialog).getByTestId('path-rule-0');
    const pathActionSelect = within(rule0Card).getByLabelText<HTMLSelectElement>(/leaf action/i);
    await user.selectOptions(pathActionSelect, 'custom_categorical');

    const lastJsonPatch = jsonDrawer.onUpdateSpy.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(lastJsonPatch?.transform_params?.path_rules?.[0]).toMatchObject({
      path: '$.customer.tier',
      action: 'custom_categorical',
      transform_params: {
        values: [
          { value: 'Gold', weight: 60 },
          { value: 'Silver', weight: 30 },
          { value: 'Bronze', weight: 10 },
        ],
      },
    });
    jsonDrawer.unmount();

    const regexDrawer = renderStatefulDrawer({
      initialColumnRule: {
        column: 'order_note',
        action: 'regex_mask',
        classification: 'phi.quasi',
        transform_params: {
          regex_rules: [
            {
              pattern: 'Tier:([A-Za-z]+)',
              groups: [
                {
                  action: 'redact',
                  transform_params: { mask_char: '*', keep_last: 0 },
                },
              ],
            },
          ],
          replace_all: true,
          on_no_match: 'null',
        },
      },
    });
    const regexDialog = screen.getByRole('dialog');
    const groupActionSelect =
      within(regexDialog).getByLabelText<HTMLSelectElement>(/group 1 action/i);
    await user.selectOptions(groupActionSelect, 'custom_categorical');

    const lastRegexPatch = regexDrawer.onUpdateSpy.mock.calls.at(-1)?.[0] as
      Partial<PolicyColumnRule> | undefined;
    expect(lastRegexPatch?.transform_params?.regex_rules?.[0]?.groups?.[0]).toMatchObject({
      action: 'custom_categorical',
      transform_params: {
        values: [
          { value: 'Gold', weight: 60 },
          { value: 'Silver', weight: 30 },
          { value: 'Bronze', weight: 10 },
        ],
      },
    });
  });

  it('shows empty-state recovery for missing custom_categorical values and inline errors for invalid category, categorical, and noise inputs', async () => {
    const user = userEvent.setup();

    // 1. Missing values shows empty-state warning + one-click recovery (no phantom rows).
    const emptyDrawer = renderStatefulDrawer({
      initialColumnRule: {
        column: 'tier',
        action: 'custom_categorical',
        classification: 'public',
        transform_params: null,
      },
    });
    const emptyDialog = screen.getByRole('dialog');
    expect(within(emptyDialog).queryByLabelText('Category value 1')).not.toBeInTheDocument();
    expect(within(emptyDialog).getByRole('alert')).toHaveTextContent(
      /at least one category value is required/i,
    );

    await user.click(within(emptyDialog).getByRole('button', { name: /load default categories/i }));
    expect(within(emptyDialog).getByLabelText('Category value 1')).toHaveValue('Gold');
    expect(within(emptyDialog).getByLabelText('Category value 2')).toHaveValue('Silver');
    expect(within(emptyDialog).getByLabelText('Category value 3')).toHaveValue('Bronze');

    // 2. Adding a row flags empty value and preserves invalid weight 0 with polite inline error.
    await user.click(within(emptyDialog).getByRole('button', { name: /\+ add value/i }));
    const value4 = within(emptyDialog).getByLabelText('Category value 4');
    const weight4 = within(emptyDialog).getByLabelText('Category weight 4');
    expect(value4).toHaveAttribute('aria-invalid', 'true');
    expect(within(emptyDialog).queryByRole('alert')).not.toBeInTheDocument();
    const row4ErrorId = value4.getAttribute('aria-describedby');
    expect(row4ErrorId).toBeTruthy();
    const row4ErrorEl = document.getElementById(row4ErrorId!);
    expect(row4ErrorEl).toHaveAttribute('aria-live', 'polite');
    expect(row4ErrorEl).toHaveAttribute('aria-atomic', 'true');
    expect(row4ErrorEl).toHaveTextContent(/category value is required/i);

    fireEvent.change(weight4, { target: { value: '0' } });
    fireEvent.blur(weight4);
    expect(weight4).toHaveValue(0);
    expect(weight4).toHaveAttribute('aria-invalid', 'true');
    expect(within(emptyDialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(row4ErrorEl).toHaveTextContent(
      /category value is required\. weight must be at least 1\./i,
    );
    emptyDrawer.unmount();

    // 3. Categorical max_categories out of bounds keeps raw text and renders polite inline error.
    const catDrawer = renderStatefulDrawer({
      initialColumnRule: {
        column: 'status',
        action: 'categorical',
        classification: 'public',
        transform_params: { max_categories: 100 },
      },
    });
    const catDialog = screen.getByRole('dialog');
    const maxCatInput = within(catDialog).getByLabelText(/max distinct categories/i);
    fireEvent.change(maxCatInput, { target: { value: '0' } });
    fireEvent.blur(maxCatInput);
    expect(maxCatInput).toHaveValue(0);
    expect(maxCatInput).toHaveAttribute('aria-invalid', 'true');
    expect(within(catDialog).queryByRole('alert')).not.toBeInTheDocument();
    const maxCatErrorId = maxCatInput.getAttribute('aria-describedby');
    expect(maxCatErrorId).toBeTruthy();
    const maxCatErrorEl = document.getElementById(maxCatErrorId!);
    expect(maxCatErrorEl).toHaveAttribute('aria-live', 'polite');
    expect(maxCatErrorEl).toHaveAttribute('aria-atomic', 'true');
    expect(maxCatErrorEl).toHaveTextContent(/1 and 100000/i);

    fireEvent.change(maxCatInput, { target: { value: '100001' } });
    expect(maxCatInput).toHaveValue(100001);
    expect(maxCatInput).toHaveAttribute('aria-invalid', 'true');
    catDrawer.unmount();

    // 4. Noise scale <= 0 keeps raw text on blur and renders polite inline error.
    renderStatefulDrawer({
      initialColumnRule: {
        column: 'amount',
        action: 'noise',
        classification: 'public',
        transform_params: { noise_mode: 'additive', scale: 5, preserve_nulls: true },
      },
    });
    const noiseDialog = screen.getByRole('dialog');
    const scaleInput = within(noiseDialog).getByLabelText(/^scale$/i);
    fireEvent.change(scaleInput, { target: { value: '0' } });
    fireEvent.blur(scaleInput);
    expect(scaleInput).toHaveValue(0);
    expect(scaleInput).toHaveAttribute('aria-invalid', 'true');
    expect(within(noiseDialog).getByRole('alert')).toHaveTextContent(
      /positive number greater than 0/i,
    );

    fireEvent.change(scaleInput, { target: { value: '-2' } });
    expect(scaleInput).toHaveValue(-2);
    expect(scaleInput).toHaveAttribute('aria-invalid', 'true');
  });

  it('disables forbidden lower-env actions in the Action select and offers one-click safe replacement for pre-existing categorical', async () => {
    const user = userEvent.setup();
    const { onUpdateColumn } = renderDrawer({
      column: 'ssn',
      action: 'categorical',
      classification: 'phi.direct',
    });

    const dialog = screen.getByRole('dialog');
    const actionSelect = within(dialog).getByLabelText<HTMLSelectElement>(/^action$/i);
    expect(actionSelect).toHaveValue('categorical');
    expect(actionSelect).toHaveAttribute('aria-invalid', 'true');
    for (const action of ['keep', 'generalize', 'cast']) {
      expect(
        within(actionSelect).getByRole('option', { name: new RegExp(`^${action}\\b`) }),
      ).toBeDisabled();
    }
    expect(within(actionSelect).getByRole('option', { name: 'categorical' })).toBeEnabled();
    expect(within(actionSelect).getByRole('option', { name: 'tokenize' })).toBeEnabled();
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      /blocked in lower-env: categorical on phi requires differential privacy/i,
    );

    await user.click(within(dialog).getByRole('button', { name: 'Use tokenize' }));
    expect(onUpdateColumn).toHaveBeenCalledWith(expect.objectContaining({ action: 'tokenize' }));
  });

  it('shows the Consistent with reference selector for keyed noise, includes hidden catalog columns, and clears on uncheck', async () => {
    const user = userEvent.setup();
    const updates: Partial<PolicyColumnRule>[] = [];
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');

    function NoiseConsistentHarness() {
      const [colRule, setColRule] = useState<PolicyColumnRule>({
        column: 'billing_amount',
        action: 'noise',
        classification: 'phi.direct',
        key_name: 'finance-noise-key',
        transform_params: {
          noise_mode: 'multiplicative',
          scale: 0.05,
          min: 0,
          max: 50000,
          consistent: true,
          preserve_nulls: true,
        },
      });
      return (
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={{
                  schema_name: 'dbo',
                  table_name: 'Invoices',
                  columns: [colRule],
                  rows: [],
                }}
                columnRule={colRule}
                catalogColumns={[
                  { name: 'account_id', dataType: 'Int64' },
                  { name: 'billing_amount', dataType: 'Decimal128(10, 2)' },
                  { name: 'claim_code', dataType: 'Utf8' },
                ]}
                presets={SAMPLE_PRESETS}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={(patch) => {
                  updates.push(patch);
                  setColRule((prev) => ({ ...prev, ...patch }));
                }}
                onClose={() => {}}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>
      );
    }

    render(<NoiseConsistentHarness />);
    const dialog = screen.getByRole('dialog');

    const refSelect = within(dialog).getByLabelText(/^consistent with$/i);
    expect(refSelect).toHaveValue('');
    // Includes hidden catalog column `account_id` with type, excludes self (`billing_amount`).
    expect(
      within(refSelect).getByRole('option', { name: 'Self (this column)' }),
    ).toBeInTheDocument();
    expect(
      within(refSelect).getByRole('option', { name: 'account_id (Int64)' }),
    ).toBeInTheDocument();
    expect(
      within(refSelect).queryByRole('option', { name: /billing_amount/i }),
    ).not.toBeInTheDocument();

    await user.selectOptions(refSelect, 'account_id');
    expect(refSelect).toHaveValue('account_id');
    expect(
      within(dialog).getByText(/hidden columns are projected automatically/i),
    ).toBeInTheDocument();
    expect(updates.at(-1)?.transform_params?.consistent_with).toBe('account_id');

    // Unchecking Consistent hides the selector and clears consistent_with.
    const consistentCheckbox = within(dialog).getByLabelText(/consistent output \(keyed\)/i);
    await user.click(consistentCheckbox);
    expect(within(dialog).queryByLabelText(/^consistent with$/i)).not.toBeInTheDocument();
    expect(updates.at(-1)?.transform_params?.consistent).toBe(false);
    expect(updates.at(-1)?.transform_params?.consistent_with).toBeUndefined();
  });

  it('renders Manage all presets link pointing to /presets and invokes onManagePresets', async () => {
    const user = userEvent.setup();
    const onManagePresets = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const rule: PolicyColumnRule = {
      column: 'mrn',
      action: 'tokenize',
      classification: 'phi.direct',
      key_name: 'patient-token-key',
    };
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={{ ...SAMPLE_TABLE_RULE, columns: [rule] }}
              columnRule={rule}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
              onManagePresets={onManagePresets}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const manageLink = within(dialog).getByRole('link', { name: /manage all presets/i });
    expect(manageLink).toHaveAttribute('href', '/presets');
    await user.click(manageLink);
    expect(onManagePresets).toHaveBeenCalledTimes(1);
  });

  it('restores focus when removing custom_categorical rows and uses an accessible 24px+ high-contrast remove button', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'tier',
        action: 'custom_categorical',
        classification: 'public',
        transform_params: {
          values: [
            { value: 'Gold', weight: 5 },
            { value: 'Silver', weight: 3 },
            { value: 'Bronze', weight: 2 },
          ],
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');

    const removeBtn3 = within(dialog).getByRole('button', { name: 'Remove category 3' });
    expect(removeBtn3).toHaveClass(
      'inline-flex',
      'min-h-6',
      'min-w-6',
      'items-center',
      'justify-center',
      'text-slate-600',
      'hover:text-slate-800',
    );
    expect(removeBtn3).not.toHaveClass('text-slate-400');
    const glyph = removeBtn3.querySelector('span[aria-hidden="true"]');
    expect(glyph).not.toBeNull();
    expect(glyph).toHaveTextContent('×');

    // Removing the last row (3 -> 2) moves focus to the preceding surviving remove button.
    await user.click(removeBtn3);
    const removeBtn2 = within(dialog).getByRole('button', { name: 'Remove category 2' });
    expect(removeBtn2).toHaveFocus();

    // Removing the last removable row (2 -> 1, unmounting all remove buttons) moves focus to the first category value input.
    await user.click(removeBtn2);
    expect(
      within(dialog).queryByRole('button', { name: /remove category/i }),
    ).not.toBeInTheDocument();
    const firstValueInput = within(dialog).getByLabelText('Category value 1');
    expect(firstValueInput).toHaveFocus();
  });

  it('restores focus to the first category value input after clicking Load default categories', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      initialColumnRule: {
        column: 'tier',
        action: 'custom_categorical',
        classification: 'public',
        transform_params: {
          values: [],
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');

    const alert = within(dialog).getByRole('alert');
    expect(alert).toHaveTextContent('At least one category value is required before saving.');
    expect(
      within(alert).queryByRole('button', { name: /load default categories/i }),
    ).not.toBeInTheDocument();

    const loadDefaultsBtn = within(dialog).getByRole('button', {
      name: /load default categories/i,
    });
    await user.click(loadDefaultsBtn);

    expect(
      within(dialog).queryByRole('button', { name: /load default categories/i }),
    ).not.toBeInTheDocument();
    const firstValueInput = within(dialog).getByLabelText('Category value 1');
    expect(firstValueInput).toHaveFocus();
  });

  it('links ConsistentWithSelector helper text to the select via aria-describedby without polluting its accessible name', async () => {
    const user = userEvent.setup();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');

    function ConsistentSelectHarness() {
      const [colRule, setColRule] = useState<PolicyColumnRule>({
        column: 'billing_amount',
        action: 'noise',
        classification: 'public',
        transform_params: {
          noise_mode: 'additive',
          scale: 5,
          consistent: true,
        },
      });
      return (
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={{
                  schema_name: 'dbo',
                  table_name: 'Invoices',
                  columns: [colRule],
                  rows: [],
                }}
                columnRule={colRule}
                catalogColumns={[
                  { name: 'account_id', dataType: 'Int64' },
                  { name: 'billing_amount', dataType: 'Decimal128(10, 2)' },
                ]}
                presets={SAMPLE_PRESETS}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={(patch) => setColRule((prev) => ({ ...prev, ...patch }))}
                onClose={() => {}}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>
      );
    }

    render(<ConsistentSelectHarness />);
    const dialog = screen.getByRole('dialog');

    const refSelect = within(dialog).getByRole('combobox', { name: 'Consistent with' });
    const describedById = refSelect.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    const descriptionEl = document.getElementById(describedById!);
    expect(descriptionEl).not.toBeNull();
    expect(refSelect).toHaveAccessibleDescription(
      /derives deterministic noise from this column's own value/i,
    );

    await user.selectOptions(refSelect, 'account_id');
    expect(refSelect).toHaveAccessibleDescription(
      /derives deterministic noise from account_id instead of this column's own value/i,
    );
  });

  it('links Action select via aria-describedby and restores focus to Action select after quick-fix replacement', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: false,
      environment: 'lower-env',
      initialColumnRule: {
        column: 'mrn',
        action: 'categorical',
        classification: 'phi.direct',
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');
    const actionSelect = within(dialog).getByLabelText<HTMLSelectElement>('Action');
    const alert = within(dialog).getByRole('alert');
    expect(alert).toHaveTextContent(
      /blocked in lower-env: categorical on phi requires differential privacy/i,
    );
    expect(actionSelect).toHaveAttribute('aria-invalid', 'true');
    expect(actionSelect).toHaveAttribute('aria-describedby', alert.id);

    const quickFixBtn = within(dialog).getByRole('button', { name: 'Use tokenize' });
    await user.click(quickFixBtn);

    expect(actionSelect).toHaveValue('tokenize');
    expect(actionSelect).toHaveFocus();
    expect(actionSelect).not.toHaveAttribute('aria-invalid');
    const hint = within(dialog).getByText(
      /blocked in lower-env: keep, generalize, cast, find_and_replace, noise, event_timestamps/i,
    );
    expect(actionSelect).toHaveAttribute('aria-describedby', hint.id);
  });

  it('moves focus to the opposite enabled regex preview pager button when reaching the first or last sample', async () => {
    const user = userEvent.setup();
    renderHarness({
      canPreview: true,
      initialColumnRule: {
        column: 'mrn',
        action: 'regex_mask',
        classification: 'phi.direct',
        transform_params: {
          regex_rules: [
            {
              pattern: '^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$',
              groups: [
                { action: 'redact', transform_params: { mask_char: '*', keep_last: 0 } },
                { action: 'redact', transform_params: { mask_char: '*', keep_last: 0 } },
              ],
            },
          ],
          on_no_match: 'redact',
        },
      },
    });

    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const dialog = screen.getByRole('dialog');
    await waitFor(() => {
      expect(within(dialog).getByTestId('regex-preview-pager')).toHaveTextContent('Sample 1 of 5');
    });

    const prevBtn = within(dialog).getByRole('button', { name: 'Previous sample' });
    const nextBtn = within(dialog).getByRole('button', { name: 'Next sample' });

    // Advance to the last sample (5 of 5): Next becomes disabled and focus moves to Previous.
    for (let step = 0; step < 4; step += 1) {
      await user.click(nextBtn);
    }
    expect(within(dialog).getByTestId('regex-preview-pager')).toHaveTextContent('Sample 5 of 5');
    expect(nextBtn).toBeDisabled();
    expect(prevBtn).toBeEnabled();
    expect(prevBtn).toHaveFocus();

    // Step back to the first sample (1 of 5): Previous becomes disabled and focus moves to Next.
    for (let step = 0; step < 4; step += 1) {
      await user.click(prevBtn);
    }
    expect(within(dialog).getByTestId('regex-preview-pager')).toHaveTextContent('Sample 1 of 5');
    expect(prevBtn).toBeDisabled();
    expect(nextBtn).toBeEnabled();
    expect(nextBtn).toHaveFocus();
  });

  it('disables noise leaf actions in json_mask, xml_mask, and regex_mask on sensitive lower-env columns', () => {
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');

    for (const action of ['json_mask', 'xml_mask'] as const) {
      const rule: PolicyColumnRule = {
        column: 'patient_payload',
        action,
        classification: 'phi.direct',
      };
      const { unmount } = render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={{ ...SAMPLE_TABLE_RULE, columns: [rule] }}
                columnRule={rule}
                presets={SAMPLE_PRESETS}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={vi.fn()}
                onClose={vi.fn()}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      const dialog = screen.getByRole('dialog');
      const leafSelect = within(dialog).getByLabelText(/leaf action/i);
      const noiseOpt = within(leafSelect).getByRole('option', {
        name: 'noise (blocked in lower-env)',
      });
      expect(noiseOpt).toBeDisabled();
      expect(within(leafSelect).getByRole('option', { name: 'tokenize' })).toBeEnabled();
      unmount();
    }

    const regexRule: PolicyColumnRule = {
      column: 'clinical_notes',
      action: 'regex_mask',
      classification: 'free_text_possible_phi',
    };
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={{ ...SAMPLE_TABLE_RULE, columns: [regexRule] }}
              columnRule={regexRule}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const groupSelect = within(dialog).getByLabelText(/rule 1 group 1 action/i);
    expect(
      within(groupSelect).getByRole('option', { name: 'noise (blocked in lower-env)' }),
    ).toBeDisabled();
    expect(within(groupSelect).getByRole('option', { name: 'tokenize' })).toBeEnabled();
  });

  it('disables forbidden lower-env presets, blocks handlePresetChange, and offers a one-click safe action for active blocked presets', async () => {
    const user = userEvent.setup();
    const onUpdateColumn = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');

    const noisePreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000901',
      name: 'Add Gaussian Noise',
      description: 'Perturb numeric values',
      action: 'noise',
      key_name: null,
      transform_params: { noise_mode: 'additive', scale: 2 },
      built_in: true,
      created_by: null,
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };
    const jsonNoisePreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000902',
      name: 'JSON Noise Leaf',
      description: 'Adds noise to JSON leaf',
      action: 'json_mask',
      key_name: null,
      transform_params: {
        path_rules: [{ path: '$.patient.ssn', action: 'noise' }],
        on_parse_error: 'null',
      },
      built_in: false,
      created_by: 'alex.steward',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };
    const presets = [...SAMPLE_PRESETS, noisePreset, jsonNoisePreset];

    const activeBlockedRule: PolicyColumnRule = {
      column: 'patient_ssn',
      action: 'json_mask',
      classification: 'phi.direct',
      key_name: null,
      preset_id: jsonNoisePreset.id,
      transform_params: {
        path_rules: [{ path: '$.patient.ssn', action: 'noise' }],
        on_parse_error: 'null',
      },
    };

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={{ ...SAMPLE_TABLE_RULE, columns: [activeBlockedRule] }}
              columnRule={activeBlockedRule}
              presets={presets}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const presetSelect = within(dialog).getByLabelText(/workspace preset/i);

    // Forbidden top-level and nested-leaf presets render disabled with (Blocked in lower-env).
    expect(
      within(presetSelect).getByRole('option', {
        name: 'Add Gaussian Noise (Blocked in lower-env)',
      }),
    ).toBeDisabled();
    expect(
      within(presetSelect).getByRole('option', {
        name: 'JSON Noise Leaf (Blocked in lower-env)',
      }),
    ).toBeDisabled();
    expect(
      within(presetSelect).getByRole('option', { name: 'HIPAA Safe Harbor DOB Shift' }),
    ).toBeEnabled();

    // Even if a change event is dispatched for a blocked preset, handlePresetChange refuses to apply it.
    fireEvent.change(presetSelect, { target: { value: noisePreset.id } });
    expect(onUpdateColumn).not.toHaveBeenCalled();

    // Active blocked preset highlights the picker, shows role="alert", and provides a one-click safe action.
    expect(presetSelect).toHaveAttribute('aria-invalid', 'true');
    const alerts = within(dialog).getAllByRole('alert');
    const presetAlert = alerts.find((el) =>
      /blocked in lower-env: path rule action `noise` is not allowed for phi\.direct/i.test(
        el.textContent ?? '',
      ),
    );
    expect(presetAlert).toBeDefined();

    const safeButton = within(presetAlert!).getByRole('button', { name: 'Use tokenize' });
    await user.click(safeButton);
    expect(onUpdateColumn).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tokenize',
        preset_id: null,
      }),
    );
  });

  it('shows inline consistent_with notice, strips consistent_with on preset save, and keeps column binding', async () => {
    const user = userEvent.setup();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const capturedBodies: Record<string, unknown>[] = [];

    server.use(
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000991',
            name: body.name,
            description: body.description ?? '',
            action: body.action,
            key_name: body.key_name ?? null,
            transform_params: body.transform_params ?? null,
            built_in: false,
            created_by: session.user.id,
            updated_by: session.user.id,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    const patches: Partial<PolicyColumnRule>[] = [];
    let latestRule: PolicyColumnRule = {
      column: 'birth_date',
      action: 'date_shift',
      classification: 'phi.direct',
      transform_params: { max_days: 60, consistent_with: 'account_id' },
    };

    function SaveConsistentHarness() {
      const [colRule, setColRule] = useState<PolicyColumnRule>(latestRule);
      return (
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={{
                  schema_name: 'clinical',
                  table_name: 'patients',
                  columns: [colRule],
                  rows: [],
                }}
                columnRule={colRule}
                catalogColumns={[
                  { name: 'account_id', dataType: 'Utf8' },
                  { name: 'birth_date', dataType: 'Date32' },
                ]}
                presets={SAMPLE_PRESETS}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={(patch) => {
                  patches.push(patch);
                  setColRule((prev) => {
                    const next = { ...prev, ...patch };
                    latestRule = next;
                    return next;
                  });
                }}
                onClose={vi.fn()}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>
      );
    }

    render(<SaveConsistentHarness />);
    const dialog = screen.getByRole('dialog');

    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const form = within(dialog).getByTestId('preset-save-form');
    const notice = within(form).getByTestId('preset-consistent-with-notice');
    expect(notice).toHaveTextContent(/account_id/i);
    expect(notice).toHaveTextContent(/will not be saved in this workspace preset/i);
    expect(notice).toHaveTextContent(/this column rule keeps its binding/i);

    await user.type(within(form).getByLabelText(/preset name/i), 'Clinical DOB Shift 60d');
    await user.click(within(form).getByRole('button', { name: /create preset/i }));

    await waitFor(() => {
      expect(capturedBodies).toHaveLength(1);
    });
    const capturedBody = capturedBodies[0]!;
    expect(capturedBody).toMatchObject({
      name: 'Clinical DOB Shift 60d',
      action: 'date_shift',
      transform_params: { max_days: 60 },
    });
    expect(
      (capturedBody.transform_params as Record<string, unknown> | undefined)?.consistent_with,
    ).toBeUndefined();
    // Active column rule retains its consistent_with binding.
    expect(latestRule.transform_params?.consistent_with).toBe('account_id');
    expect(patches.at(-1)?.preset_id).toBe('00000000-0000-0000-0000-000000000991');
  });

  it('never copies legacy consistent_with when applying a preset and preserves compatible target bindings', async () => {
    const user = userEvent.setup();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const legacyPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000992',
      name: 'Legacy DOB Shift',
      description: 'Pre-fix preset with stale binding',
      action: 'date_shift',
      key_name: null,
      transform_params: { max_days: 45, consistent_with: 'foreign_account_id' },
      built_in: false,
      created_by: session.user.id,
      updated_by: session.user.id,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    const redactPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000993',
      name: 'Last 4 Redact',
      description: 'Keep last 4',
      action: 'redact',
      key_name: null,
      transform_params: { mask_char: '*', keep_last: 4 },
      built_in: false,
      created_by: session.user.id,
      updated_by: session.user.id,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    const updates: Partial<PolicyColumnRule>[] = [];
    function ApplyLegacyHarness() {
      const [colRule, setColRule] = useState<PolicyColumnRule>({
        column: 'birth_date',
        action: 'date_shift',
        classification: 'phi.direct',
        transform_params: { max_days: 90, consistent_with: 'member_id' },
      });
      return (
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={{
                  schema_name: 'clinical',
                  table_name: 'members',
                  columns: [colRule],
                  rows: [],
                }}
                columnRule={colRule}
                catalogColumns={[
                  { name: 'member_id', dataType: 'Utf8' },
                  { name: 'birth_date', dataType: 'Date32' },
                ]}
                presets={[legacyPreset, redactPreset]}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={(patch) => {
                  updates.push(patch);
                  setColRule((prev) => ({ ...prev, ...patch }));
                }}
                onClose={vi.fn()}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>
      );
    }

    render(<ApplyLegacyHarness />);
    const dialog = screen.getByRole('dialog');
    const presetSelect = within(dialog).getByLabelText(/workspace preset/i);

    // Applying legacy date_shift preset preserves target column's `member_id` and ignores `foreign_account_id`.
    await user.selectOptions(presetSelect, legacyPreset.id);
    expect(updates.at(-1)?.transform_params).toEqual({
      max_days: 45,
      consistent_with: 'member_id',
    });

    // Applying incompatible redact preset clears `consistent_with`.
    await user.selectOptions(presetSelect, redactPreset.id);
    expect(updates.at(-1)?.transform_params).toEqual({
      mask_char: '*',
      keep_last: 4,
    });
  });

  it('preserves focus with aria-disabled and aria-busy while saving a preset and ignores duplicate submits', async () => {
    const user = userEvent.setup();
    let resolveCreate!: () => void;
    let createCalls = 0;

    server.use(
      http.post(`${API_BASE}/transform-presets`, async () => {
        createCalls += 1;
        await new Promise<void>((resolve) => {
          resolveCreate = resolve;
        });
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000994',
            name: 'Drawer Pending Focus Preset',
            description: '',
            action: 'tokenize',
            key_name: 'patient-token-key',
            transform_params: null,
            built_in: false,
            created_by: 'alex.steward',
            updated_by: 'alex.steward',
            created_at: '2026-04-01T00:00:00Z',
            updated_at: '2026-04-01T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderHarness({ canPreview: false });
    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));

    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const form = within(dialog).getByTestId('preset-save-form');
    const nameInput = within(form).getByLabelText(/preset name/i);
    await user.click(nameInput);
    await user.paste('Drawer Pending Focus Preset');

    const submitBtn = within(form).getByRole('button', { name: /create preset/i });
    submitBtn.focus();
    await user.click(submitBtn);

    await waitFor(() => {
      expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
      expect(submitBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(submitBtn).not.toBeDisabled();
    expect(submitBtn).toHaveTextContent(/saving…/i);
    expect(document.activeElement).toBe(submitBtn);

    // Duplicate click or Enter-driven form submit while pending must be ignored.
    await user.click(submitBtn);
    fireEvent.submit(form);
    expect(createCalls).toBe(1);

    resolveCreate();
    await waitFor(() => {
      expect(within(dialog).queryByTestId('preset-save-form')).not.toBeInTheDocument();
    });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('restores focus to presetSelectRef after activating Use safeReplacementAction on a blocked preset alert', async () => {
    const user = userEvent.setup();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');

    const jsonNoisePreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000908',
      name: 'JSON Noise Leaf Focus Test',
      description: 'Adds noise to JSON leaf',
      action: 'json_mask',
      key_name: null,
      transform_params: {
        path_rules: [{ path: '$.patient.ssn', action: 'noise' }],
        on_parse_error: 'null',
      },
      built_in: false,
      created_by: 'alex.steward',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    const initialBlockedRule: PolicyColumnRule = {
      column: 'patient_ssn',
      action: 'json_mask',
      classification: 'phi.direct',
      key_name: null,
      preset_id: jsonNoisePreset.id,
      transform_params: {
        path_rules: [{ path: '$.patient.ssn', action: 'noise' }],
        on_parse_error: 'null',
      },
    };

    function BlockedPresetFocusHarness() {
      const [columnRule, setColumnRule] = useState<PolicyColumnRule>(initialBlockedRule);
      return (
        <main id="main-content" tabIndex={-1}>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={{ ...SAMPLE_TABLE_RULE, columns: [columnRule] }}
            columnRule={columnRule}
            presets={[...SAMPLE_PRESETS, jsonNoisePreset]}
            editable
            canAuthor
            canPreview={false}
            onUpdateColumn={(patch) => setColumnRule((prev) => ({ ...prev, ...patch }))}
            onClose={vi.fn()}
          />
        </main>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <BlockedPresetFocusHarness />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const presetSelect = within(dialog).getByLabelText(/workspace preset/i);
    const alerts = within(dialog).getAllByRole('alert');
    const presetAlert = alerts.find((el) =>
      /blocked in lower-env: path rule action `noise` is not allowed for phi\.direct/i.test(
        el.textContent ?? '',
      ),
    );
    expect(presetAlert).toBeDefined();

    const safeButton = within(presetAlert!).getByRole('button', { name: 'Use tokenize' });
    safeButton.focus();
    expect(safeButton).toHaveFocus();

    await user.click(safeButton);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Use tokenize' })).not.toBeInTheDocument();
    });
    expect(presetSelect).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.getElementById('main-content')).not.toHaveFocus();
  });

  it('moves keyboard focus with the reordered path rule and announces position changes across boundary and mid-list moves', async () => {
    const user = userEvent.setup();
    renderStatefulDrawer({
      initialColumnRule: {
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
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
            {
              path: '$.patient.name',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 2 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');

    // Mid-list move: Move path rule 3 up -> moves $.patient.name to index 1, keeps focus on Move path rule 2 up.
    const moveRule3Up = within(drawer).getByRole('button', { name: 'Move path rule 3 up' });
    moveRule3Up.focus();
    await user.keyboard('{Enter}');
    expect(within(drawer).getByRole('button', { name: 'Move path rule 2 up' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved path rule $.patient.name to position 2 of 3',
    );

    // Top boundary move: Move path rule 2 up -> moves $.patient.name to index 0, focuses Move path rule 1 down (not displaced index 1).
    await user.keyboard(' ');
    expect(within(drawer).getByRole('button', { name: 'Move path rule 1 down' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved path rule $.patient.name to position 1 of 3',
    );
  });

  it('moves keyboard focus with the reordered regex rule and announces position changes across boundary and mid-list moves', async () => {
    const user = userEvent.setup();
    renderStatefulDrawer({
      initialColumnRule: {
        column: 'clinical_notes',
        action: 'regex_mask',
        classification: 'phi.direct',
        transform_params: {
          regex_rules: [
            {
              pattern: '(\\d{3}-\\d{2}-\\d{4})',
              groups: [{ action: 'redact', transform_params: { mask_char: '*', keep_last: 4 } }],
            },
            {
              pattern: '(MRN-[0-9]+)',
              groups: [{ action: 'redact', transform_params: { mask_char: '*', keep_last: 2 } }],
            },
            {
              pattern: '([A-Z]{2}[0-9]{4})',
              groups: [{ action: 'redact', transform_params: { mask_char: '*', keep_last: 2 } }],
            },
          ],
          replace_all: true,
          on_no_match: 'null',
        },
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');

    // Mid-list move: Move regex rule 3 up -> moves to index 1, keeps focus on Move regex rule 2 up.
    const moveRegex3Up = within(drawer).getByRole('button', { name: 'Move regex rule 3 up' });
    moveRegex3Up.focus();
    await user.keyboard('{Enter}');
    expect(within(drawer).getByRole('button', { name: 'Move regex rule 2 up' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved regex rule ([A-Z]{2}[0-9]{4}) to position 2 of 3',
    );

    // Top boundary move: Move regex rule 2 up -> moves to index 0, focuses Move regex rule 1 down.
    await user.keyboard(' ');
    expect(within(drawer).getByRole('button', { name: 'Move regex rule 1 down' })).toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      'Moved regex rule ([A-Z]{2}[0-9]{4}) to position 1 of 3',
    );
  });

  describe('conditional row override template editor', () => {
    function makeTemplateOverrideTableRule(): PolicyTableRule {
      return {
        schema_name: 'public',
        table_name: 'patients',
        entity_type: 'patient',
        entity_key_column: 'id',
        columns: [
          { column: 'first_name', action: 'fake', classification: 'phi.direct' },
          { column: 'last_name', action: 'fake', classification: 'phi.direct' },
          { column: 'ssn', action: 'keep', classification: 'phi.direct' },
          { column: 'account_type', action: 'keep', classification: 'public' },
          { column: 'email', action: 'fake', classification: 'phi.direct' },
        ],
        rows: [
          {
            when: "account_type = 'internal'",
            column_overrides: {
              email: {
                action: 'template',
                transform_params: {
                  template: '{{ first_name | downcase }}.{{ last_name | downcase }}@internal.test',
                  preserve_nulls: true,
                  on_null_reference: 'empty',
                },
              },
            },
          },
        ],
      };
    }

    function renderTemplateOverrideDrawer(options?: {
      tableRule?: PolicyTableRule;
      initialOverride?: {
        action: PolicyColumnRule['action'];
        transform_params?: PolicyColumnRule['transform_params'];
      };
      predicate?: string;
      canPreview?: boolean;
      onApply?: (nextPredicate: string, nextOverride: unknown) => void;
      onClose?: () => void;
    }) {
      const tableRule = options?.tableRule ?? makeTemplateOverrideTableRule();
      const emailColumn = tableRule.columns.find((c) => c.column === 'email')!;
      const initialOverride = options?.initialOverride ?? {
        action: 'template',
        transform_params: {
          template: '{{ first_name | downcase }}.{{ last_name | downcase }}@internal.test',
          preserve_nulls: true,
          on_null_reference: 'empty',
        },
      };
      const onApply = options?.onApply ?? vi.fn();
      const onClose = options?.onClose ?? vi.fn();
      const queryClient = createQueryClient();
      const session = issueMockSession('alex.steward');

      render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={tableRule}
                columnRule={emailColumn}
                presets={SAMPLE_PRESETS}
                editable
                canAuthor
                canPreview={options?.canPreview ?? true}
                onUpdateColumn={vi.fn()}
                onClose={onClose}
                conditionalOverride={{
                  rowRuleIndex: 0,
                  predicate: options?.predicate ?? "account_type = 'internal'",
                  override: initialOverride,
                  onApply,
                }}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      return { onApply, onClose };
    }

    it('renders the full template editor, autocomplete, 19-filter picker, DAG chips, null controls, and live preview patched with draft WHEN predicate', async () => {
      const user = userEvent.setup();
      let capturedPreviewBody: {
        row_rule_index?: number | null;
        column?: string | null;
        table_rule?: PolicyTableRule;
      } | null = null;

      server.use(
        http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
          capturedPreviewBody = (await request.json()) as typeof capturedPreviewBody;
          return HttpResponse.json({
            policy_id: POLICY_CLINICAL,
            snapshot_id: SNAP_CLINICAL_FULL,
            schema_name: 'public',
            table_name: 'patients',
            sample_source: 'synthetic',
            total_cached_rows: 2,
            matched_rows: 2,
            audit_entry_id: null,
            columns: [],
            rows: [
              {
                row_index: 0,
                excluded: false,
                cells: {
                  first_name: { input: 'Jane', output: 'maya', dropped: false, overridden: false },
                  last_name: { input: 'Doe', output: 'chen', dropped: false, overridden: false },
                  email: {
                    input: 'jane@corp.org',
                    output: 'maya.chen@internal.test',
                    dropped: false,
                    overridden: true,
                  },
                },
              },
            ],
          });
        }),
      );

      const onApply = vi.fn();
      renderTemplateOverrideDrawer({ onApply });

      const drawer = screen.getByTestId('transform-preset-drawer');
      expect(drawer).toHaveClass('max-w-[560px]');
      expect(await within(drawer).findByTestId('template-editor-section')).toBeInTheDocument();
      // Generic bottom preview card is hidden so there is no duplicate preview
      expect(within(drawer).queryByTestId('transform-preset-live-preview')).not.toBeInTheDocument();

      // WHEN predicate editor and action selector remain visible above the template editor
      expect(within(drawer).getByLabelText(/when condition/i)).toHaveValue(
        "account_type = 'internal'",
      );
      expect(within(drawer).getByLabelText(/^action$/i)).toHaveValue('template');

      // Expression textarea, DAG badge, and null controls are present
      const exprInput = within(drawer).getByRole('combobox', { name: /template expression/i });
      expect(exprInput).toHaveValue(
        '{{ first_name | downcase }}.{{ last_name | downcase }}@internal.test',
      );
      expect(within(drawer).getByText('Dependencies valid')).toBeInTheDocument();
      expect(within(drawer).getByRole('combobox', { name: /on null reference/i })).toHaveValue(
        'empty',
      );
      expect(
        within(drawer).getByRole('checkbox', { name: /preserve source nulls/i }),
      ).toBeChecked();

      // Debounced live preview evaluates with draft WHEN predicate and template override patched into table_rule.rows
      await waitFor(() => {
        expect(within(drawer).getByText('maya.chen@internal.test')).toBeInTheDocument();
      });
      expect(capturedPreviewBody).not.toBeNull();
      expect(capturedPreviewBody!.row_rule_index).toBe(0);
      expect(capturedPreviewBody!.column).toBe('email');
      expect(capturedPreviewBody!.table_rule?.rows?.[0]).toEqual({
        when: "account_type = 'internal'",
        column_overrides: {
          email: {
            action: 'template',
            transform_params: {
              template: '{{ first_name | downcase }}.{{ last_name | downcase }}@internal.test',
              preserve_nulls: true,
              on_null_reference: 'empty',
            },
          },
        },
      });

      // Lower-env blocked sibling (`ssn` with action `keep`) is marked disabled in Insert column autocomplete
      await user.click(within(drawer).getByRole('button', { name: /insert column/i }));
      const ssnOption = within(drawer).getByRole('option', { name: /ssn/i });
      expect(ssnOption).toBeDisabled();
      expect(ssnOption).toHaveTextContent(/blocked in lower-env/i);

      // Filters (19) picker opens and lists filters
      await user.click(within(drawer).getByRole('button', { name: /filters \(19\)/i }));
      expect(
        within(drawer).getByRole('region', { name: /liquid filter picker/i }),
      ).toBeInTheDocument();
      await user.click(within(drawer).getByRole('button', { name: /close filter picker/i }));

      // Editing null handling and applying persists exact custom expression (never REDACTED)
      await user.selectOptions(
        within(drawer).getByRole('combobox', { name: /on null reference/i }),
        'propagate_null',
      );
      await user.click(within(drawer).getByTestId('apply-override-button'));
      expect(onApply).toHaveBeenCalledWith("account_type = 'internal'", {
        action: 'template',
        transform_params: {
          template: '{{ first_name | downcase }}.{{ last_name | downcase }}@internal.test',
          preserve_nulls: true,
          on_null_reference: 'propagate_null',
        },
      });
    });

    it('blocks Apply Override with inline error when template is empty, references a blocked lower-env sibling, or forms a cycle', async () => {
      const user = userEvent.setup();
      const cyclicTableRule = makeTemplateOverrideTableRule();
      cyclicTableRule.rows = [
        {
          when: "account_type = 'internal'",
          column_overrides: {
            first_name: {
              action: 'template',
              transform_params: {
                template: '{{ email }}',
                preserve_nulls: true,
                on_null_reference: 'empty',
              },
            },
            email: {
              action: 'template',
              transform_params: {
                template: '{{ last_name }}@internal.test',
                preserve_nulls: true,
                on_null_reference: 'empty',
              },
            },
          },
        },
      ];

      renderTemplateOverrideDrawer({
        tableRule: cyclicTableRule,
        initialOverride: {
          action: 'template',
          transform_params: {
            template: '{{ last_name }}@internal.test',
            preserve_nulls: true,
            on_null_reference: 'empty',
          },
        },
        canPreview: false,
      });

      const drawer = screen.getByTestId('transform-preset-drawer');
      const exprInput = await within(drawer).findByRole('combobox', {
        name: /template expression/i,
      });
      const applyBtn = within(drawer).getByTestId('apply-override-button');
      expect(applyBtn).toBeEnabled();

      const validationRegion = drawer.querySelector<HTMLElement>(
        '[id$="-validation-error"][aria-live="polite"][aria-atomic="true"]',
      );
      expect(validationRegion).toBeInTheDocument();

      // Clearing the expression disables Apply Override and does NOT substitute REDACTED
      await user.clear(exprInput);
      expect(exprInput).toHaveValue('');
      expect(validationRegion).toHaveTextContent(/template expression cannot be empty/i);
      expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument();
      expect(applyBtn).toBeDisabled();

      // Referencing a lower-env blocked sibling disables Apply Override
      await user.type(exprInput, '{{{{ ssn }}@internal.test');
      expect(validationRegion).toHaveTextContent(/lower-env guardrail/i);
      expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument();
      expect(applyBtn).toBeDisabled();

      // Referencing first_name (which overrides with {{ email }}) triggers cyclic dependency error
      await user.clear(exprInput);
      await user.type(exprInput, '{{{{ first_name }}@internal.test');
      expect(validationRegion).toHaveTextContent(/cyclic template dependency/i);
      expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument();
      expect(applyBtn).toBeDisabled();
    });

    it('preserves WHEN predicate when switching away from template and back without seeding REDACTED, and preserves Escape/discard behavior', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      renderTemplateOverrideDrawer({ canPreview: false, onClose });

      const drawer = screen.getByTestId('transform-preset-drawer');
      const predicateInput = within(drawer).getByLabelText(/when condition/i);
      const actionSelect = within(drawer).getByLabelText(/^action$/i);

      await user.clear(predicateInput);
      await user.type(predicateInput, "account_type = 'staff'");

      // Switch away from template to redact and back to template
      await user.selectOptions(actionSelect, 'redact');
      expect(within(drawer).queryByTestId('template-editor-section')).not.toBeInTheDocument();
      expect(predicateInput).toHaveValue("account_type = 'staff'");

      await user.selectOptions(actionSelect, 'template');
      expect(await within(drawer).findByTestId('template-editor-section')).toBeInTheDocument();
      expect(predicateInput).toHaveValue("account_type = 'staff'");

      // Must start empty rather than silently seeding REDACTED
      const exprInput = within(drawer).getByRole('combobox', { name: /template expression/i });
      expect(exprInput).toHaveValue('');
      expect(within(drawer).getByTestId('apply-override-button')).toBeDisabled();

      // Opening Filters (19) and pressing Escape closes only the filter picker, not the drawer or discard confirm
      const filtersBtn = within(drawer).getByRole('button', { name: /filters \(19\)/i });
      await user.click(filtersBtn);
      expect(
        within(drawer).getByRole('region', { name: /liquid filter picker/i }),
      ).toBeInTheDocument();
      await user.keyboard('{Escape}');
      expect(
        within(drawer).queryByRole('region', { name: /liquid filter picker/i }),
      ).not.toBeInTheDocument();
      expect(within(drawer).queryByTestId('override-discard-confirm-bar')).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();

      // Pressing Escape again with dirty override changes shows the unsaved discard confirmation bar
      await user.keyboard('{Escape}');
      expect(within(drawer).getByTestId('override-discard-confirm-bar')).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  it('links blocked workspace preset alert to QueryBackedSelect via aria-describedby and merges query error descriptions', async () => {
    const user = userEvent.setup();
    const blockedPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000399',
      name: 'Keep Raw Values',
      description: 'Retains values unmodified',
      action: 'keep',
      key_name: null,
      transform_params: null,
      built_in: false,
      created_by: 'alex.steward',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    const { unmount } = renderStatefulDrawer({
      initialPresets: [...SAMPLE_PRESETS, blockedPreset],
      initialColumnRule: {
        ...SAMPLE_COLUMN_RULE,
        action: 'keep',
        preset_id: blockedPreset.id,
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');
    const presetSelect = within(drawer).getByLabelText('Workspace preset');
    const describedById = presetSelect.getAttribute('aria-describedby');
    expect(presetSelect).toHaveAttribute('aria-invalid', 'true');
    expect(describedById).toBeTruthy();

    const alertEl = describedById ? document.getElementById(describedById) : null;
    expect(alertEl).not.toBeNull();
    expect(alertEl).toHaveAttribute('role', 'alert');
    expect(alertEl).toHaveTextContent(/blocked/i);

    await user.click(within(alertEl as HTMLElement).getByRole('button', { name: /use tokenize/i }));
    expect(presetSelect).not.toHaveAttribute('aria-invalid');
    expect(presetSelect).not.toHaveAttribute('aria-describedby');

    unmount();

    // Verify QueryBackedSelect still wires its query error banner description when no preset is selected.
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={SAMPLE_TABLE_RULE}
              columnRule={{
                ...SAMPLE_COLUMN_RULE,
                preset_id: null,
              }}
              presets={SAMPLE_PRESETS}
              presetsQueryStatus={{
                isLoading: false,
                isFetching: false,
                error: new Error('Preset catalog offline'),
                onRetry: vi.fn(),
              }}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const erroredSelect = screen.getByLabelText('Workspace preset');
    const errorBannerId = erroredSelect.getAttribute('aria-describedby');
    expect(errorBannerId).toBeTruthy();
    const errorBanner = errorBannerId ? document.getElementById(errorBannerId) : null;
    expect(errorBanner).not.toBeNull();
    expect(errorBanner).toHaveTextContent(/could not load transform presets/i);
  });

  it('sets aria-invalid and aria-describedby on blocked semi-structured leaf action selects', async () => {
    const user = userEvent.setup();
    renderStatefulDrawer({
      initialColumnRule: {
        column: 'clinical_payload',
        action: 'json_mask',
        classification: 'phi.direct',
        transform_params: {
          path_rules: [
            { path: '$.patient.ssn', action: 'keep' },
            {
              path: '$.patient.name',
              action: 'redact',
              transform_params: { mask_char: '*', keep_last: 4 },
            },
          ],
          on_parse_error: 'null',
        },
      },
    });

    const blockedCard = screen.getByTestId('path-rule-0');
    const blockedSelect = within(blockedCard).getByRole('combobox', { name: 'Leaf action' });
    const warning = within(blockedCard).getByTestId('path-rule-0-blocked-action-warning');
    expect(warning).toHaveAttribute('role', 'alert');
    expect(warning.id).toBeTruthy();
    expect(blockedSelect).toHaveAttribute('aria-invalid', 'true');
    expect(blockedSelect).toHaveAttribute('aria-describedby', warning.id);

    const allowedCard = screen.getByTestId('path-rule-1');
    const allowedSelect = within(allowedCard).getByRole('combobox', { name: 'Leaf action' });
    expect(allowedSelect).not.toHaveAttribute('aria-invalid');
    expect(allowedSelect).not.toHaveAttribute('aria-describedby');
    expect(
      within(allowedCard).queryByTestId('path-rule-1-blocked-action-warning'),
    ).not.toBeInTheDocument();

    await user.selectOptions(blockedSelect, 'tokenize');
    expect(blockedSelect).not.toHaveAttribute('aria-invalid');
    expect(blockedSelect).not.toHaveAttribute('aria-describedby');
    expect(
      within(blockedCard).queryByTestId('path-rule-0-blocked-action-warning'),
    ).not.toBeInTheDocument();
  });

  it('wires conditional aria-controls on the Live payload preview toggle without dangling references', async () => {
    const user = userEvent.setup();
    const { unmount } = renderStatefulDrawer({
      canPreview: true,
      initialColumnRule: {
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
          ],
          on_parse_error: 'null',
        },
      },
    });

    const toggle = screen.getByRole('button', { name: /live payload preview/i });
    const panel = await screen.findByTestId('semi-structured-payload-preview');
    expect(panel.id).toBeTruthy();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', panel.id);

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveAttribute('aria-controls');
    expect(screen.queryByTestId('semi-structured-payload-preview')).not.toBeInTheDocument();

    await user.click(toggle);
    const reopenedPanel = screen.getByTestId('semi-structured-payload-preview');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveAttribute('aria-controls', reopenedPanel.id);

    unmount();

    // When preview fails, the payload panel is not mounted, so aria-controls must be omitted.
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'preview engine unavailable' } },
          { status: 500 },
        ),
      ),
    );
    renderStatefulDrawer({
      canPreview: true,
      initialColumnRule: {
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
          ],
          on_parse_error: 'null',
        },
      },
    });

    await screen.findByText(/preview engine unavailable/i);
    const erroredToggle = screen.getByRole('button', { name: /live payload preview/i });
    expect(erroredToggle).toHaveAttribute('aria-expanded', 'true');
    expect(erroredToggle).not.toHaveAttribute('aria-controls');
  });

  it('exposes disclosure attributes on Save as preset and Edit triggers and moves focus to Preset name on open and mode switch', async () => {
    const user = userEvent.setup();
    const customPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000355',
      name: 'Clinical MRN Tokenize',
      description: 'Deterministic patient MRN tokenization',
      action: 'tokenize',
      key_name: 'patient-token-key',
      transform_params: null,
      built_in: false,
      created_by: 'alex.steward',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };

    renderStatefulDrawer({
      initialPresets: [...SAMPLE_PRESETS, customPreset],
      initialColumnRule: {
        ...SAMPLE_COLUMN_RULE,
        preset_id: customPreset.id,
      },
    });

    const drawer = screen.getByTestId('transform-preset-drawer');
    const saveTrigger = within(drawer).getByRole('button', { name: /save as preset/i });
    const editTrigger = within(drawer).getByRole('button', {
      name: `Edit preset ${customPreset.name}`,
    });

    // Collapsed state: both triggers advertise aria-expanded="false" and omit aria-controls.
    expect(saveTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(saveTrigger).not.toHaveAttribute('aria-controls');
    expect(editTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(editTrigger).not.toHaveAttribute('aria-controls');

    // Open create form -> aria-expanded/aria-controls update and focus moves to Preset name.
    await user.click(saveTrigger);
    const saveForm = within(drawer).getByTestId('preset-save-form');
    expect(saveForm.id).toBeTruthy();
    expect(saveTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(saveTrigger).toHaveAttribute('aria-controls', saveForm.id);
    expect(editTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(editTrigger).not.toHaveAttribute('aria-controls');
    const presetNameInput = within(saveForm).getByLabelText('Preset name');
    expect(presetNameInput).toHaveFocus();
    expect(presetNameInput).toHaveValue('');

    // Switch directly to edit mode without closing -> disclosure attributes swap and focus moves to Preset name.
    await user.click(editTrigger);
    expect(editTrigger).toHaveAttribute('aria-expanded', 'true');
    expect(editTrigger).toHaveAttribute('aria-controls', saveForm.id);
    expect(saveTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(saveTrigger).not.toHaveAttribute('aria-controls');
    expect(within(saveForm).getByLabelText('Preset name')).toHaveFocus();
    expect(within(saveForm).getByLabelText('Preset name')).toHaveValue(customPreset.name);

    // Close via Cancel -> form unmounts, triggers reset, and focus returns to Edit trigger.
    await user.click(within(saveForm).getByRole('button', { name: 'Cancel' }));
    expect(within(drawer).queryByTestId('preset-save-form')).not.toBeInTheDocument();
    expect(saveTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(saveTrigger).not.toHaveAttribute('aria-controls');
    expect(editTrigger).toHaveAttribute('aria-expanded', 'false');
    expect(editTrigger).not.toHaveAttribute('aria-controls');
    expect(editTrigger).toHaveFocus();
  });

  describe('conditional row override algebraic editor', () => {
    const numericTableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Invoices',
      entity_type: 'patient',
      entity_key_column: 'invoice_id',
      columns: [
        { column: 'invoice_id', action: 'keep', classification: 'public' },
        { column: 'subtotal', action: 'noise', classification: 'pii' },
        { column: 'tax', action: 'noise', classification: 'pii' },
        { column: 'total', action: 'noise', classification: 'pii' },
      ],
      rows: [
        {
          when: "region == 'US'",
          column_overrides: {
            total: { action: 'null' },
          },
        },
      ],
    };

    const numericCatalogColumns = [
      { name: 'invoice_id', dataType: 'Int64' },
      { name: 'subtotal', dataType: 'Decimal(12,2)' },
      { name: 'tax', dataType: 'Decimal(12,2)' },
      { name: 'total', dataType: 'Decimal(12,2)' },
    ];

    it('renders algebraic formula controls, sibling chips, null/div0 policies, sends override preview payload, and applies edited expression', async () => {
      const user = userEvent.setup();
      const onApply = vi.fn();
      const onClose = vi.fn();
      const previewBodies: Array<{
        row_rule_index?: number | null;
        column?: string | null;
        table_rule: PolicyTableRule;
      }> = [];

      server.use(
        http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
          const body = (await request.json()) as {
            row_rule_index?: number | null;
            column?: string | null;
            table_rule: PolicyTableRule;
          };
          previewBodies.push(body);
          return HttpResponse.json({
            policy_id: 'pol-1',
            snapshot_id: null,
            schema_name: 'dbo',
            table_name: 'Invoices',
            sample_source: 'catalog_masked',
            total_cached_rows: 1,
            matched_rows: 1,
            audit_entry_id: null,
            columns: [],
            rows: [
              {
                row_index: 0,
                excluded: false,
                cells: {
                  total: { input: '100.00', output: '115.00', dropped: false, overridden: true },
                },
              },
            ],
          });
        }),
      );

      const queryClient = createQueryClient();
      const session = issueMockSession('alex.steward');
      render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId="pol-1"
                snapshotId={null}
                environment="lower-env"
                tableRule={numericTableRule}
                columnRule={numericTableRule.columns[3]!}
                catalogColumns={numericCatalogColumns}
                presets={[]}
                editable
                canAuthor
                canPreview
                onUpdateColumn={vi.fn()}
                onClose={onClose}
                conditionalOverride={{
                  rowRuleIndex: 0,
                  predicate: "region == 'US'",
                  override: { action: 'null' },
                  onApply,
                }}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      const dialog = screen.getByRole('dialog');
      const actionSelect = within(dialog).getByLabelText<HTMLSelectElement>(/^action$/i);
      // cross_table_sum stays excluded from row overrides
      expect(
        within(actionSelect).queryByRole('option', { name: /^cross_table_sum$/i }),
      ).not.toBeInTheDocument();

      await user.selectOptions(actionSelect, 'algebraic');

      const exprInput = await within(dialog).findByLabelText('Arithmetic formula');
      expect(exprInput).toHaveValue('0');
      expect(within(dialog).getByLabelText('On NULL sibling')).toBeInTheDocument();
      expect(within(dialog).getByLabelText('On divide by zero')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: /subtotal/i })).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: /tax/i })).toBeInTheDocument();
      expect(within(dialog).queryByLabelText('Child table')).not.toBeInTheDocument();

      await user.clear(exprInput);
      await user.click(within(dialog).getByRole('button', { name: /subtotal/i }));
      await user.click(within(dialog).getByRole('button', { name: '+' }));
      await user.click(within(dialog).getByRole('button', { name: /tax/i }));
      expect(exprInput).toHaveValue('subtotal + tax');

      await user.selectOptions(within(dialog).getByLabelText('On NULL sibling'), 'zero');
      await user.selectOptions(within(dialog).getByLabelText('On divide by zero'), 'error');

      await waitFor(() => {
        const matching = previewBodies.find(
          (b) =>
            b.row_rule_index === 0 &&
            b.column === 'total' &&
            typeof b.table_rule.rows?.[0]?.column_overrides?.total === 'object' &&
            b.table_rule.rows[0].column_overrides.total.transform_params?.expression ===
              'subtotal + tax',
        );
        expect(matching).toBeDefined();
      });

      const applyBtn = within(dialog).getByRole('button', { name: /apply override/i });
      expect(applyBtn).toBeEnabled();
      await user.click(applyBtn);

      expect(onApply).toHaveBeenCalledWith("region == 'US'", {
        action: 'algebraic',
        transform_params: {
          expression: 'subtotal + tax',
          algebraic_on_null: 'zero',
          on_divide_by_zero: 'error',
          preserve_nulls: false,
        },
      });
      expect(onClose).toHaveBeenCalled();
    });

    it('blocks Apply Override with polite validation error when algebraic formula is invalid', async () => {
      const user = userEvent.setup();
      const onApply = vi.fn();
      const queryClient = createQueryClient();
      const session = issueMockSession('alex.steward');

      render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId="pol-1"
                snapshotId={null}
                environment="lower-env"
                tableRule={numericTableRule}
                columnRule={numericTableRule.columns[3]!}
                catalogColumns={numericCatalogColumns}
                presets={[]}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={vi.fn()}
                onClose={vi.fn()}
                conditionalOverride={{
                  rowRuleIndex: 0,
                  predicate: "region == 'US'",
                  override: {
                    action: 'algebraic',
                    transform_params: { expression: 'subtotal + tax' },
                  },
                  onApply,
                }}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      const dialog = screen.getByRole('dialog');
      const exprInput = await within(dialog).findByLabelText('Arithmetic formula');
      await user.clear(exprInput);
      await user.type(exprInput, 'total + 1');

      const errorId = exprInput
        .getAttribute('aria-describedby')
        ?.split(' ')
        .find((id) => id.endsWith('-errors'));
      expect(errorId).toBeTruthy();
      const errorRegion = document.getElementById(errorId!);
      expect(errorRegion).toHaveAttribute('aria-live', 'polite');
      expect(errorRegion).toHaveAttribute('aria-atomic', 'true');
      expect(errorRegion).toHaveTextContent(/self-cycle/i);
      const applyBtn = within(dialog).getByRole('button', { name: /apply override/i });
      expect(applyBtn).toBeDisabled();
      expect(onApply).not.toHaveBeenCalled();
    });
  });

  it('blocks Apply override and preset creation when find_and_replace params are invalid and allows valid Rust regex', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="prod-analytics"
            tableRule={SAMPLE_TABLE_RULE}
            columnRule={{ ...SAMPLE_COLUMN_RULE, classification: 'public' }}
            presets={SAMPLE_PRESETS}
            editable
            canAuthor
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'EU'",
              override: {
                action: 'find_and_replace',
                transform_params: { find: '', replace: '', use_regex: false },
              },
              onApply,
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });
    const applyBtn = within(dialog).getByTestId('apply-override-button');
    const findInput = within(dialog).getByLabelText(/^find$/i);
    const replaceInput = within(dialog).getByLabelText(/^replace$/i);
    const regexCheckbox = within(dialog).getByLabelText(/use regular expression/i);

    // Empty find blocks Apply override immediately.
    expect(applyBtn).toBeDisabled();

    // Open Save as preset form -> Create preset button is also disabled while find is empty.
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(dialog).getByTestId('preset-save-form');
    const createPresetBtn = within(saveForm).getByRole('button', { name: /create preset/i });
    expect(createPresetBtn).toBeDisabled();

    // Enter a Rust-unsupported lookahead regex -> still disabled.
    await user.click(regexCheckbox);
    fireEvent.change(findInput, { target: { value: '(?=prod)prod' } });
    expect(within(dialog).getByText(/lookahead/i)).toBeInTheDocument();
    expect(applyBtn).toBeDisabled();
    expect(createPresetBtn).toBeDisabled();

    // Enter a valid Rust inline-flag regex -> both buttons enable.
    fireEvent.change(findInput, { target: { value: '(?i)prod\\.example' } });
    expect(applyBtn).toBeEnabled();
    expect(createPresetBtn).toBeEnabled();

    // Oversized replacement (> 4096 UTF-8 bytes) disables both buttons again.
    fireEvent.change(replaceInput, { target: { value: 'é'.repeat(2049) } });
    expect(applyBtn).toBeDisabled();
    expect(createPresetBtn).toBeDisabled();

    // Valid replacement re-enables and applies cleanly.
    fireEvent.change(replaceInput, { target: { value: 'staging.example' } });
    expect(applyBtn).toBeEnabled();
    await user.click(applyBtn);
    expect(onApply).toHaveBeenCalledWith("region = 'EU'", {
      action: 'find_and_replace',
      transform_params: {
        find: '(?i)prod\\.example',
        replace: 'staging.example',
        use_regex: true,
      },
    });
  });

  it('blocks Apply override and preset creation when continuous DP params violate general or lower-env PHI limits', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('casey.admin');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            environment="lower-env"
            tableRule={SAMPLE_TABLE_RULE}
            columnRule={{
              ...SAMPLE_COLUMN_RULE,
              column: 'annual_income',
              classification: 'phi.direct',
            }}
            presets={SAMPLE_PRESETS}
            editable
            canAuthor
            canPreview={false}
            onUpdateColumn={vi.fn()}
            onClose={onClose}
            conditionalOverride={{
              rowRuleIndex: 0,
              predicate: "region = 'US'",
              override: {
                action: 'continuous',
                transform_params: {
                  differential_privacy: true,
                  epsilon: 5,
                  min_partition_size: 10,
                },
              },
              onApply,
            }}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });
    const applyBtn = within(dialog).getByTestId('apply-override-button');
    const epsilonInput = within(dialog).getByLabelText(/^epsilon$/i);
    const minPartInput = within(dialog).getByLabelText(/^min partition size$/i);
    const minClipInput = within(dialog).getByLabelText(/^min clip$/i);
    const maxClipInput = within(dialog).getByLabelText(/^max clip$/i);

    // Lower-env PHI guardrail notice + inline errors block Apply override immediately.
    expect(within(dialog).getByText(/lower-env phi guardrail/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/lower-env phi requires epsilon <= 2\./i)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/lower-env phi requires min partition size >= 25\./i),
    ).toBeInTheDocument();
    expect(applyBtn).toBeDisabled();

    // Open Save as preset form -> Create preset button is also disabled.
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(dialog).getByTestId('preset-save-form');
    const createPresetBtn = within(saveForm).getByRole('button', { name: /create preset/i });
    expect(createPresetBtn).toBeDisabled();

    // Fix epsilon and min_partition_size, but enter inverted min >= max -> still disabled.
    fireEvent.change(epsilonInput, { target: { value: '2' } });
    fireEvent.change(minPartInput, { target: { value: '25' } });
    fireEvent.change(minClipInput, { target: { value: '50000' } });
    fireEvent.change(maxClipInput, { target: { value: '50000' } });
    expect(applyBtn).toBeDisabled();
    expect(createPresetBtn).toBeDisabled();

    // Fix max clip > min clip -> both buttons enable and Apply override succeeds.
    fireEvent.change(maxClipInput, { target: { value: '400000' } });
    expect(applyBtn).toBeEnabled();
    expect(createPresetBtn).toBeEnabled();

    await user.click(applyBtn);
    expect(onApply).toHaveBeenCalledWith("region = 'US'", {
      action: 'continuous',
      transform_params: {
        differential_privacy: true,
        epsilon: 2,
        min_partition_size: 25,
        min: 50000,
        max: 400000,
      },
    });
  });

  it('passes sibling classifications and policy environment to event_timestamps partition_by picker and flags invalid chips in lower-env', () => {
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const colRule: PolicyColumnRule = {
      column: 'admitted_at',
      action: 'event_timestamps',
      classification: 'public',
      transform_params: {
        partition_by: ['department', 'phi_cat', 'hidden_ward'],
      },
    };
    const tableRule: PolicyTableRule = {
      schema_name: 'clinical',
      table_name: 'encounters',
      columns: [
        colRule,
        { column: 'department', action: 'keep', classification: 'public' },
        {
          column: 'phi_cat',
          action: 'categorical',
          classification: 'phi.direct',
          transform_params: {
            differential_privacy: true,
            dp_epsilon: 1.0,
            dp_min_category_count: 15,
          },
        },
        { column: 'secret_cat', action: 'categorical', classification: 'secret' },
        { column: 'care_unit', action: 'categorical', classification: 'phi.quasi' },
      ],
      rows: [],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={tableRule}
              columnRule={colRule}
              catalogColumns={[
                { name: 'admitted_at', dataType: 'Timestamp' },
                { name: 'department', dataType: 'Utf8', classification: 'public' },
                { name: 'phi_cat', dataType: 'Utf8', classification: 'phi.direct' },
                { name: 'secret_cat', dataType: 'Utf8', classification: 'secret' },
                { name: 'care_unit', dataType: 'Utf8', classification: 'phi.quasi' },
                { name: 'hidden_ward', dataType: 'Utf8', classification: 'public' },
              ]}
              presets={[]}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const select = within(dialog).getByLabelText<HTMLSelectElement>('Partition by');
    const optionValues = Array.from(select.options).map((o) => o.value);
    // Only unselected eligible column (`care_unit`) appears; `secret_cat` and `hidden_ward` are filtered out
    expect(optionValues).toEqual(['', 'care_unit']);

    const alert = within(dialog).getByTestId('event-timestamps-partition-by-error');
    expect(alert).toHaveTextContent(/phi_cat.*phi\.direct/i);
    expect(alert).toHaveTextContent(/hidden_ward.*hidden/i);
  });

  it('buffers invalid custom csv_mask delimiter and quote drafts locally without mutating state or firing failed previews', async () => {
    const user = userEvent.setup();
    const onUpdateColumn = vi.fn();
    let previewRequests = 0;
    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        previewRequests += 1;
        return HttpResponse.json({
          table: 'dbo.patients',
          columns: [
            {
              column: 'billing_csv',
              action: 'csv_mask',
              samples: [{ before: '1,2', after: '1,***' }],
              warnings: [],
            },
          ],
        });
      }),
    );

    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const colRule: PolicyColumnRule = {
      column: 'billing_csv',
      action: 'csv_mask',
      classification: 'public',
      transform_params: {
        delimiter: '^',
        quote_char: '`',
        preserve_quotes: true,
        index_rules: [{ index: 0, action: 'null' }],
        on_parse_error: 'null',
      },
    };
    const tableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'patients',
      columns: [colRule],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={tableRule}
              columnRule={colRule}
              presets={[]}
              editable
              canAuthor
              canPreview
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(previewRequests).toBeGreaterThanOrEqual(1));
    const initialPreviewCount = previewRequests;

    const delimInput = within(dialog).getByTestId('csv-delimiter-input');
    const quoteInput = within(dialog).getByTestId('csv-quote-input');

    // Clearing custom delimiter shows inline error with aria-describedby without mutating policy state or firing preview.
    await user.clear(delimInput);
    expect(delimInput).toHaveValue('');
    expect(delimInput).toHaveAttribute('aria-describedby');
    expect(
      within(dialog).getByText(/must be a single non-control character \(or tab\)/i),
    ).toBeInTheDocument();
    expect(onUpdateColumn).not.toHaveBeenCalled();

    // Multi-character custom delimiter (typing into '^' or pasting 'ab') stays buffered locally.
    fireEvent.change(delimInput, { target: { value: 'ab' } });
    expect(delimInput).toHaveValue('ab');
    expect(onUpdateColumn).not.toHaveBeenCalled();

    // Clearing custom quote shows inline error without mutating policy state or disabling quoting.
    await user.clear(quoteInput);
    expect(quoteInput).toHaveValue('');
    expect(quoteInput).toHaveAttribute('aria-describedby');
    expect(
      within(dialog).getByText(/^must be a single non-control character\.$/i),
    ).toBeInTheDocument();
    expect(within(dialog).queryByTestId('csv-quote-disabled-note')).not.toBeInTheDocument();
    expect(onUpdateColumn).not.toHaveBeenCalled();

    // Multi-character custom quote stays buffered locally.
    fireEvent.change(quoteInput, { target: { value: '``' } });
    expect(quoteInput).toHaveValue('``');
    expect(onUpdateColumn).not.toHaveBeenCalled();
    expect(previewRequests).toBe(initialPreviewCount);

    // Fixing custom delimiter to a valid character while quote is still invalid commits only the valid delimiter.
    await user.clear(delimInput);
    await user.type(delimInput, '~');
    expect(onUpdateColumn).toHaveBeenCalledTimes(1);
    const firstPatch = onUpdateColumn.mock.calls[0]?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(firstPatch?.transform_params?.delimiter).toBe('~');
    expect(firstPatch?.transform_params?.quote_char).toBe('`');

    // Fixing custom quote commits the valid quote character.
    await user.clear(quoteInput);
    await user.type(quoteInput, '!');
    expect(onUpdateColumn).toHaveBeenCalledTimes(2);
    const secondPatch = onUpdateColumn.mock.calls[1]?.[0] as Partial<PolicyColumnRule> | undefined;
    expect(secondPatch?.transform_params?.quote_char).toBe('!');
  });

  it('disables preset submit and Apply Override on invalid csv_mask rules and focuses the first invalid input on keyboard submit', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const onClose = vi.fn();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={SAMPLE_TABLE_RULE}
              columnRule={{ ...SAMPLE_COLUMN_RULE, classification: 'public' }}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={onClose}
              conditionalOverride={{
                rowRuleIndex: 0,
                predicate: "region = 'EU'",
                override: {
                  action: 'csv_mask',
                  transform_params: {
                    delimiter: '^',
                    quote_char: '`',
                    preserve_quotes: true,
                    index_rules: [
                      { index: 0, action: 'null' },
                      { index: 1, action: 'redact', transform_params: { keep_last: 2 } },
                    ],
                    on_parse_error: 'null',
                  },
                },
                onApply,
              }}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /configure conditional override/i });
    const applyBtn = within(dialog).getByTestId('apply-override-button');
    expect(applyBtn).toBeEnabled();

    // Open Save as preset form.
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(dialog).getByTestId('preset-save-form');
    const createPresetBtn = within(saveForm).getByRole('button', { name: /create preset/i });
    expect(createPresetBtn).toBeEnabled();

    // Duplicate field index disables both Apply Override (even with canPreview=false) and Create preset.
    const secondIndexInput = within(within(dialog).getByTestId('csv-index-rule-1')).getByLabelText(
      /field index/i,
    );
    fireEvent.change(secondIndexInput, { target: { value: '0' } });
    expect(applyBtn).toBeDisabled();
    expect(createPresetBtn).toBeDisabled();

    // Keyboard submit on the preset form blocks submission, shows error, and focuses first invalid index input.
    fireEvent.submit(saveForm);
    const firstIndexInput = within(within(dialog).getByTestId('csv-index-rule-0')).getByLabelText(
      /field index/i,
    );
    expect(firstIndexInput).toHaveFocus();
    expect(within(saveForm).getByRole('alert')).toHaveTextContent(/duplicate field index 0/i);

    // Out-of-range index (> 1023) keeps buttons disabled and focuses that index input on submit.
    fireEvent.change(secondIndexInput, { target: { value: '1024' } });
    expect(applyBtn).toBeDisabled();
    expect(createPresetBtn).toBeDisabled();
    fireEvent.submit(saveForm);
    expect(secondIndexInput).toHaveFocus();

    // Restore valid index -> buttons re-enable.
    fireEvent.change(secondIndexInput, { target: { value: '2' } });
    expect(applyBtn).toBeEnabled();
    expect(createPresetBtn).toBeEnabled();

    // Invalid custom quote equal to delimiter disables buttons and focuses custom quote input on submit.
    const quoteInput = within(dialog).getByTestId('csv-quote-input');
    await user.clear(quoteInput);
    await user.type(quoteInput, '^');
    expect(applyBtn).toBeDisabled();
    expect(createPresetBtn).toBeDisabled();
    fireEvent.submit(saveForm);
    expect(quoteInput).toHaveFocus();

    // Invalid custom delimiter disables buttons and focuses custom delimiter input first on submit.
    const delimInput = within(dialog).getByTestId('csv-delimiter-input');
    await user.clear(delimInput);
    expect(applyBtn).toBeDisabled();
    expect(createPresetBtn).toBeDisabled();
    fireEvent.submit(saveForm);
    expect(delimInput).toHaveFocus();

    // Pick a preset delimiter -> clears invalid delimiter draft and commits buffered '^' quote (now valid against '|').
    await user.selectOptions(within(dialog).getByTestId('csv-delimiter-select'), '|');
    expect(applyBtn).toBeEnabled();
    expect(createPresetBtn).toBeEnabled();

    await user.click(applyBtn);
    expect(onApply).toHaveBeenCalledTimes(1);
    const [appliedPredicate, appliedSpec] = onApply.mock.calls[0] as [
      string,
      { action: string; transform_params?: { delimiter?: string; quote_char?: string } },
    ];
    expect(appliedPredicate).toBe("region = 'EU'");
    expect(appliedSpec.action).toBe('csv_mask');
    expect(appliedSpec.transform_params?.delimiter).toBe('|');
    expect(appliedSpec.transform_params?.quote_char).toBe('^');
  });

  it('clears local invalid csv_mask custom character drafts when switching columns or entering override mode', async () => {
    const user = userEvent.setup();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const colA: PolicyColumnRule = {
      column: 'csv_a',
      action: 'csv_mask',
      classification: 'public',
      transform_params: {
        delimiter: '^',
        quote_char: '`',
        preserve_quotes: true,
        index_rules: [{ index: 0, action: 'null' }],
        on_parse_error: 'null',
      },
    };
    const colB: PolicyColumnRule = {
      column: 'csv_b',
      action: 'csv_mask',
      classification: 'public',
      transform_params: {
        delimiter: '~',
        quote_char: '!',
        preserve_quotes: true,
        index_rules: [{ index: 0, action: 'null' }],
        on_parse_error: 'null',
      },
    };
    const tableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'patients',
      columns: [colA, colB],
    };

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={tableRule}
              columnRule={colA}
              presets={[]}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const delimInputA = screen.getByTestId('csv-delimiter-input');
    await user.type(delimInputA, '!');
    expect(delimInputA).toHaveValue('^!');
    expect(
      screen.getByText(/must be a single non-control character \(or tab\)/i),
    ).toBeInTheDocument();

    // Switching columns clears the local invalid draft.
    rerender(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={tableRule}
              columnRule={colB}
              presets={[]}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('csv-delimiter-input')).toHaveValue('~');
    expect(
      screen.queryByText(/must be a single non-control character \(or tab\)/i),
    ).not.toBeInTheDocument();

    // Type an invalid draft on colB, then switch into override mode -> clears local invalid draft.
    await user.type(screen.getByTestId('csv-delimiter-input'), '?');
    expect(screen.getByTestId('csv-delimiter-input')).toHaveValue('~?');
    expect(
      screen.getByText(/must be a single non-control character \(or tab\)/i),
    ).toBeInTheDocument();

    rerender(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={tableRule}
              columnRule={colB}
              presets={[]}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
              conditionalOverride={{
                rowRuleIndex: 0,
                predicate: "region = 'US'",
                override: {
                  action: 'csv_mask',
                  transform_params: {
                    delimiter: '^',
                    quote_char: '`',
                    preserve_quotes: true,
                    index_rules: [{ index: 0, action: 'null' }],
                    on_parse_error: 'null',
                  },
                },
                onApply: vi.fn(),
              }}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('csv-delimiter-input')).not.toHaveValue('~?');
    expect(
      screen.queryByText(/must be a single non-control character \(or tab\)/i),
    ).not.toBeInTheDocument();
  });

  it('flags cross-action fake/continuous link_group collisions inline and blocks preset and override submission', async () => {
    const user = userEvent.setup();
    const initialColumns: PolicyColumnRule[] = [
      {
        column: 'first_name',
        action: 'fake',
        classification: 'phi.direct',
        key_name: null,
        preset_id: null,
        transform_params: { kind: 'first_name', link_group: 'patient_identity' },
      },
      {
        column: 'salary',
        action: 'continuous',
        classification: 'phi.quasi',
        key_name: null,
        preset_id: null,
        transform_params: { max_partitions: 100 },
      },
    ];

    function CollisionHarness() {
      const [columns, setColumns] = useState<PolicyColumnRule[]>(initialColumns);
      const tableRule: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: 'employees',
        mode: 'de_identify',
        columns,
      };
      const salaryRule = columns.find((c) => c.column === 'salary')!;
      return (
        <TransformPresetDrawer
          policyId={POLICY_CLINICAL}
          snapshotId={SNAP_CLINICAL_FULL}
          environment="prod-analytics"
          tableRule={tableRule}
          columnRule={salaryRule}
          presets={SAMPLE_PRESETS}
          editable
          canAuthor
          canPreview={false}
          onUpdateColumn={(patch) =>
            setColumns((prev) =>
              prev.map((col) => (col.column === 'salary' ? { ...col, ...patch } : col)),
            )
          }
          onClose={vi.fn()}
        />
      );
    }

    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <CollisionHarness />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');

    // Typing a fake column's link_group on a continuous column triggers an inline collision error naming first_name.
    await user.type(linkGroupInput, 'patient_identity');
    expect(linkGroupInput).toHaveAttribute('aria-invalid', 'true');
    expect(
      within(dialog).getByText(
        /link group "patient_identity" cannot mix fake \(first_name\) and continuous \(salary\) columns/i,
      ),
    ).toBeInTheDocument();

    // Preset creation is blocked while the cross-action collision is active.
    await user.click(within(dialog).getByRole('button', { name: /save as preset/i }));
    const createBtn = within(dialog).getByRole('button', { name: /create preset/i });
    expect(createBtn).toBeDisabled();

    // Clearing the colliding link_group clears the error, re-enables Create preset, and restores focus.
    await user.click(within(dialog).getByRole('button', { name: /clear link group/i }));
    expect(linkGroupInput).toHaveValue('');
    expect(linkGroupInput).toHaveFocus();
    expect(linkGroupInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(createBtn).toBeEnabled();
  });

  it('blocks conditional override Apply when assigning a continuous link_group onto a fake column', async () => {
    const user = userEvent.setup();
    const onApply = vi.fn();
    const tableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'employees',
      mode: 'de_identify',
      columns: [
        {
          column: 'salary',
          action: 'continuous',
          classification: 'phi.quasi',
          key_name: null,
          preset_id: null,
          transform_params: { link_group: 'comp_pair', max_partitions: 100 },
        },
        {
          column: 'first_name',
          action: 'fake',
          classification: 'phi.direct',
          key_name: null,
          preset_id: null,
          transform_params: { kind: 'first_name' },
        },
      ],
    };

    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={tableRule}
              columnRule={tableRule.columns[1]!}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              conditionalOverride={{
                rowRuleIndex: 0,
                predicate: "region = 'US'",
                override: { action: 'fake', transform_params: { kind: 'first_name' } },
                siblingColumns: ['salary'],
                onApply,
              }}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    await user.type(linkGroupInput, 'comp_pair');

    expect(linkGroupInput).toHaveAttribute('aria-invalid', 'true');
    expect(
      within(dialog).getByText(
        /link group "comp_pair" cannot mix fake \(first_name\) and continuous \(salary\) columns/i,
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByTestId('apply-override-button')).toBeDisabled();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('displays warning sibling badges naming mismatched continuous settings and neutral indigo badges when aligned', () => {
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const tableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'compensation',
      mode: 'de_identify',
      columns: [
        {
          column: 'salary',
          action: 'continuous',
          classification: 'phi.quasi',
          key_name: 'comp_key',
          preset_id: null,
          transform_params: {
            link_group: 'comp_pair',
            partition_by: ['dept'],
            differential_privacy: true,
            epsilon: 1.0,
            min_partition_size: 25,
            consistent: true,
            consistent_with: 'emp_id',
          },
        },
        {
          column: 'bonus',
          action: 'continuous',
          classification: 'phi.quasi',
          key_name: 'comp_key',
          preset_id: null,
          transform_params: {
            link_group: 'comp_pair',
            partition_by: ['dept'],
            differential_privacy: true,
            epsilon: 1.0,
            min_partition_size: 25,
            consistent: true,
            consistent_with: 'emp_id',
          },
        },
        {
          column: 'equity',
          action: 'continuous',
          classification: 'phi.quasi',
          key_name: 'other_key',
          preset_id: null,
          transform_params: {
            link_group: 'comp_pair',
            partition_by: ['region'],
            differential_privacy: false,
            consistent: false,
          },
        },
      ],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={tableRule}
              columnRule={tableRule.columns[0]!}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={vi.fn()}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const linkGroupInput = within(dialog).getByLabelText('Link group');
    // Continuous mismatch is a warning, not a hard error on the input (allows intermediate edits).
    expect(linkGroupInput).not.toHaveAttribute('aria-invalid', 'true');

    const siblings = within(dialog).getByTestId('link-group-siblings');
    const bonusBadge = within(siblings).getByText('bonus');
    expect(bonusBadge.className).toContain('bg-indigo-50');
    expect(bonusBadge.className).toContain('border-indigo-200');

    const equityLabel = within(siblings).getByText('equity');
    const equityBadge = equityLabel.parentElement!;
    expect(equityBadge.className).toContain('bg-amber-50');
    expect(equityBadge.className).toContain('border-amber-300');
    expect(equityBadge).toHaveTextContent(/partition_by/i);
    expect(equityBadge).toHaveTextContent(/differential_privacy/i);
    expect(equityBadge).toHaveTextContent(/consistent/i);
    expect(equityBadge).toHaveTextContent(/key_name/i);
    expect(equityBadge).toHaveTextContent(/consistent_with/i);
  });

  it('hides geo when pair editing is unavailable and invokes onRequestGeoEditor when supported', async () => {
    const user = userEvent.setup();
    const queryClient = createQueryClient();
    const session = issueMockSession('alex.steward');
    const onUpdateColumn = vi.fn();

    // 1. Without onRequestGeoEditor, geo is omitted from the Action dropdown.
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={SAMPLE_TABLE_RULE}
              columnRule={SAMPLE_COLUMN_RULE}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const noHandoffDialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const noHandoffSelect = within(noHandoffDialog).getByLabelText(/^Action$/i);
    expect(within(noHandoffSelect).queryByRole('option', { name: /^Geo$/i })).toBeNull();
    unmount();

    // 2. In conditional row-override mode, geo is omitted even when onRequestGeoEditor is provided.
    const onRequestGeoInOverride = vi.fn();
    const { unmount: unmountOverride } = render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={SAMPLE_TABLE_RULE}
              columnRule={SAMPLE_COLUMN_RULE}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onRequestGeoEditor={onRequestGeoInOverride}
              onClose={vi.fn()}
              conditionalOverride={{
                rowRuleIndex: 0,
                predicate: "state = 'CA'",
                override: { action: 'redact', transform_params: null },
                onApply: vi.fn(),
              }}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const overrideDialog = screen.getByRole('dialog', { name: /conditional override/i });
    const overrideSelect = within(overrideDialog).getByLabelText(/^Action$/i);
    expect(within(overrideSelect).queryByRole('option', { name: /^Geo$/i })).toBeNull();
    unmountOverride();

    // 3. When onRequestGeoEditor is provided in normal column mode, selecting geo invokes the handoff callback without mutating the column.
    const onRequestGeoEditor = vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="prod-analytics"
              tableRule={SAMPLE_TABLE_RULE}
              columnRule={SAMPLE_COLUMN_RULE}
              presets={SAMPLE_PRESETS}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onRequestGeoEditor={onRequestGeoEditor}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const handoffDialog = screen.getByRole('dialog', { name: /transform & preset/i });
    const handoffSelect = within(handoffDialog).getByLabelText(/^Action$/i);
    expect(within(handoffSelect).getByRole('option', { name: /^Geo$/i })).toBeInTheDocument();

    await user.selectOptions(handoffSelect, 'geo');
    expect(onRequestGeoEditor).toHaveBeenCalledTimes(1);
    expect(onUpdateColumn).not.toHaveBeenCalled();
  });

  it('launches Document View for json_mask columns and seeds new path rules from discovered JSON schema', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const session = issueMockSession('casey.admin');
    const onUpdateColumn = vi.fn();
    const tableRule: PolicyTableRule = {
      schema_name: 'dbo',
      table_name: 'Patients',
      mode: 'de_identify',
      columns: [
        {
          column: 'intake_notes',
          action: 'json_mask',
          classification: 'phi.direct',
          key_name: null,
          preset_id: null,
          transform_params: {
            path_rules: [
              {
                path: '$.member.email',
                action: 'redact',
                transform_params: { mask_char: '*', keep_last: 4 },
              },
            ],
            on_parse_error: 'null',
          },
        },
      ],
    };

    const jsonSchema = {
      table_ref: 'dbo.Patients',
      column_name: 'intake_notes',
      sampled_rows: 10,
      parse_error_rows: 0,
      truncated: false,
      nodes: [
        {
          path: '$',
          parent_path: null,
          key: '$',
          depth: 0,
          value_types: ['object' as const],
          present_count: 10,
          frequency: 1,
          is_leaf: false,
          masked_samples: [],
          sensitivity_hint: null,
        },
        {
          path: '$.member.email',
          parent_path: '$',
          key: 'email',
          depth: 2,
          value_types: ['string' as const],
          present_count: 10,
          frequency: 1,
          is_leaf: true,
          masked_samples: ['a***@e***.org'],
          sensitivity_hint: 'phi.direct',
        },
        {
          path: '$.member.phone',
          parent_path: '$',
          key: 'phone',
          depth: 2,
          value_types: ['string' as const],
          present_count: 9,
          frequency: 0.9,
          is_leaf: true,
          masked_samples: ['(***) ***-****'],
          sensitivity_hint: 'phi.direct',
        },
      ],
      sample_documents: [{ member: { email: 'a***@e***.org', phone: '(***) ***-****' } }],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider initialSession={session}>
            <TransformPresetDrawer
              policyId={POLICY_CLINICAL}
              snapshotId={SNAP_CLINICAL_FULL}
              environment="lower-env"
              tableRule={tableRule}
              columnRule={tableRule.columns[0]!}
              presets={SAMPLE_PRESETS}
              jsonColumnSchema={jsonSchema}
              editable
              canAuthor
              canPreview={false}
              onUpdateColumn={onUpdateColumn}
              onClose={vi.fn()}
            />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    const drawer = screen.getByRole('dialog', { name: /transform & preset/i });
    fireEvent.click(within(drawer).getByTestId('add-path-rule-button'));
    expect(onUpdateColumn).toHaveBeenCalledTimes(1);
    const firstPatch = onUpdateColumn.mock.calls[0]![0] as Partial<PolicyColumnRule>;
    const addedParams = firstPatch.transform_params as {
      path_rules: Array<{ path: string }>;
    };
    expect(addedParams.path_rules.map((r) => r.path)).toEqual(['$.member.email', '$.member.phone']);

    // Launch Document View modal
    fireEvent.click(within(drawer).getByTestId('open-document-view-button'));
    expect(await screen.findByTestId('doc-view-tree')).toBeInTheDocument();
  });

  describe('integer_key bounds validation and native column bounds', () => {
    it('displays inline alert, disables Apply override and Save preset on inverted bounds (min=50, max=10), and never submits stale bounds', async () => {
      const user = userEvent.setup();
      const onApply = vi.fn();
      const queryClient = createQueryClient();
      const session = issueMockSession('casey.admin');
      const columnRule: PolicyColumnRule = {
        column: 'patient_id',
        action: 'integer_key',
        classification: 'public',
        key_name: 'patient-key',
        transform_params: { min_int: 1, max_int: 100 },
      };
      const tableRule: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: 'Patients',
        entity_type: 'patient',
        entity_key_column: 'patient_id',
        columns: [columnRule],
        rows: [],
      };

      render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={tableRule}
                columnRule={columnRule}
                presets={[]}
                catalogColumns={[{ name: 'patient_id', dataType: 'Int64' }]}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={vi.fn()}
                onClose={vi.fn()}
                conditionalOverride={{
                  rowRuleIndex: 0,
                  predicate: 'status = "active"',
                  override: {
                    action: 'integer_key',
                    key_name: 'patient-key',
                    transform_params: { min_int: 1, max_int: 100 },
                  },
                  onApply,
                }}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      const drawer = screen.getByRole('dialog', { name: /conditional override/i });
      const minInput = within(drawer).getByLabelText(/minimum value/i);
      const maxInput = within(drawer).getByLabelText(/maximum value/i);
      expect(minInput).toHaveAttribute('placeholder', 'Default: 1');

      await user.clear(minInput);
      await user.type(minInput, '50');
      await user.clear(maxInput);
      await user.type(maxInput, '10');

      const alert = within(drawer).getByRole('alert');
      expect(alert).toHaveTextContent(/minimum value must be less than or equal to maximum value/i);

      const applyBtn = within(drawer).getByRole('button', { name: /apply override/i });
      expect(applyBtn).toBeDisabled();
      expect(onApply).not.toHaveBeenCalled();

      // Open "Save as preset" form and verify Create preset button is also disabled.
      await user.click(within(drawer).getByRole('button', { name: /save as preset/i }));
      const createPresetBtn = within(drawer).getByRole('button', { name: /create preset/i });
      expect(createPresetBtn).toBeDisabled();

      // Draft text stays preserved in the inputs.
      expect(minInput).toHaveValue(50);
      expect(maxInput).toHaveValue(10);
    });

    it('shows native UInt8 range error when max=300 and blocks Apply override', async () => {
      const user = userEvent.setup();
      const onApply = vi.fn();
      const queryClient = createQueryClient();
      const session = issueMockSession('casey.admin');
      const columnRule: PolicyColumnRule = {
        column: 'age_bucket',
        action: 'integer_key',
        classification: 'public',
        key_name: 'age-key',
        transform_params: null,
      };
      const tableRule: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: 'Patients',
        entity_type: 'patient',
        entity_key_column: 'patient_id',
        columns: [columnRule],
        rows: [],
      };

      render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={tableRule}
                columnRule={columnRule}
                presets={[]}
                catalogColumns={[{ name: 'age_bucket', dataType: 'UInt8' }]}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={vi.fn()}
                onClose={vi.fn()}
                conditionalOverride={{
                  rowRuleIndex: 0,
                  predicate: 'active = true',
                  override: {
                    action: 'integer_key',
                    key_name: 'age-key',
                  },
                  onApply,
                }}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      const drawer = screen.getByRole('dialog', { name: /conditional override/i });
      expect(within(drawer).getByText(/\[0, 255\]/)).toBeInTheDocument();

      const maxInput = within(drawer).getByLabelText(/maximum value/i);
      await user.type(maxInput, '300');

      const alert = within(drawer).getByRole('alert');
      expect(alert).toHaveTextContent(
        /maximum value \(300\) is outside native uint8 range \[0, 255\]/i,
      );
      expect(within(drawer).getByRole('button', { name: /apply override/i })).toBeDisabled();
      expect(onApply).not.toHaveBeenCalled();
    });

    it('shows a clear column-type warning when integer_key is selected on a non-integer column', () => {
      const queryClient = createQueryClient();
      const session = issueMockSession('casey.admin');
      const columnRule: PolicyColumnRule = {
        column: 'patient_name',
        action: 'integer_key',
        classification: 'public',
        key_name: 'name-key',
        transform_params: null,
      };
      const tableRule: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: 'Patients',
        entity_type: 'patient',
        entity_key_column: 'patient_id',
        columns: [columnRule],
        rows: [],
      };

      render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={tableRule}
                columnRule={columnRule}
                presets={[]}
                catalogColumns={[{ name: 'patient_name', dataType: 'Utf8' }]}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={vi.fn()}
                onClose={vi.fn()}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      const warning = screen.getByTestId('integer-key-column-type-warning');
      expect(warning).toHaveAttribute('role', 'alert');
      expect(warning).toHaveTextContent(/column type utf8 is not supported by integer_key/i);
    });

    it('blocks Apply Override and Create Preset when character_substitution or integer_key has a blank key_name and unblocks once selected', async () => {
      const user = userEvent.setup();
      const onApply = vi.fn();
      const queryClient = createQueryClient();
      const session = issueMockSession('casey.admin');
      const columnRule: PolicyColumnRule = {
        column: 'mrn',
        action: 'character_substitution',
        classification: 'phi.direct',
        key_name: null,
        transform_params: null,
      };
      const tableRule: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: 'Patients',
        entity_type: 'patient',
        entity_key_column: 'patient_id',
        columns: [columnRule],
        rows: [],
      };

      render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="lower-env"
                tableRule={tableRule}
                columnRule={columnRule}
                presets={[]}
                catalogColumns={[{ name: 'mrn', dataType: 'Utf8' }]}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={vi.fn()}
                onClose={vi.fn()}
                conditionalOverride={{
                  rowRuleIndex: 0,
                  predicate: 'status = 1',
                  override: {
                    action: 'character_substitution',
                  },
                  onApply,
                }}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      const drawer = screen.getByRole('dialog', { name: /conditional override/i });
      const keySelect = await within(drawer).findByLabelText(/Key name\*\s*\(required\)/i);
      expect(keySelect).toHaveAttribute('aria-invalid', 'true');
      expect(
        within(drawer).getByText(/Select a tokenization key for Character Substitution\./i),
      ).toBeInTheDocument();

      const applyBtn = within(drawer).getByTestId('apply-override-button');
      expect(applyBtn).toHaveAttribute('aria-disabled', 'true');

      // Preset creation is also blocked while key_name is blank.
      await user.click(within(drawer).getByRole('button', { name: /save as preset/i }));
      const saveForm = within(drawer).getByTestId('preset-save-form');
      expect(within(saveForm).getByRole('button', { name: /create preset/i })).toHaveAttribute(
        'aria-disabled',
        'true',
      );

      // Selecting a key clears the inline error and unblocks both Apply Override and Create Preset.
      await waitFor(() => {
        expect(within(keySelect).getAllByRole('option').length).toBeGreaterThan(1);
      });
      const firstKeyOption = within(keySelect)
        .getAllByRole('option')
        .find((opt) => (opt as HTMLOptionElement).value !== '') as HTMLOptionElement;
      await user.selectOptions(keySelect, firstKeyOption.value);

      expect(keySelect).not.toHaveAttribute('aria-invalid');
      expect(within(saveForm).getByRole('button', { name: /create preset/i })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(applyBtn).not.toHaveAttribute('aria-disabled', 'true');

      await user.click(applyBtn);
      expect(onApply).toHaveBeenCalledWith(
        'status = 1',
        expect.objectContaining({
          action: 'character_substitution',
          key_name: firstKeyOption.value,
        }),
      );
    });

    it('blocks Apply Override and Create Preset when array_map element_rule has a blank required key and unblocks once selected', async () => {
      const user = userEvent.setup();
      const onApply = vi.fn<
        (
          predicate: string,
          spec: {
            action: string;
            transform_params?: {
              element_rule?: { action: string; key_name?: string | null } | null;
            } | null;
          },
        ) => void
      >();
      const queryClient = createQueryClient();
      const session = issueMockSession('casey.admin');
      const arrayCol: PolicyColumnRule = {
        column: 'tags',
        action: 'array_map',
        classification: 'phi.direct',
        key_name: null,
        transform_params: {
          preserve_null_elements: true,
          on_element_error: 'null',
          element_rule: {
            action: 'integer_key',
          },
        },
      };
      const table: PolicyTableRule = {
        schema_name: 'dbo',
        table_name: 'Patients',
        mode: 'de_identify',
        columns: [arrayCol],
        rows: [],
      };

      render(
        <QueryClientProvider client={queryClient}>
          <LiveAnnouncerProvider>
            <SessionProvider initialSession={session}>
              <TransformPresetDrawer
                policyId={POLICY_CLINICAL}
                snapshotId={SNAP_CLINICAL_FULL}
                environment="prod-analytics"
                tableRule={table}
                columnRule={arrayCol}
                presets={[]}
                catalogColumns={[{ name: 'tags', dataType: 'List<Int64>' }]}
                editable
                canAuthor
                canPreview={false}
                onUpdateColumn={vi.fn()}
                onClose={vi.fn()}
                conditionalOverride={{
                  rowRuleIndex: 0,
                  predicate: 'status = 1',
                  override: {
                    action: 'array_map',
                    transform_params: {
                      preserve_null_elements: true,
                      on_element_error: 'null',
                      element_rule: {
                        action: 'integer_key',
                      },
                    },
                  },
                  onApply,
                }}
              />
            </SessionProvider>
          </LiveAnnouncerProvider>
        </QueryClientProvider>,
      );

      const drawer = screen.getByRole('dialog', { name: /conditional override/i });
      const elemKeySelect = await within(drawer).findByTestId('array-map-element-key-name');
      expect(elemKeySelect).toHaveAttribute('aria-invalid', 'true');
      expect(
        within(drawer).getByText(/Select a tokenization key for Integer Key\./i),
      ).toBeInTheDocument();

      const applyBtn = within(drawer).getByTestId('apply-override-button');
      expect(applyBtn).toHaveAttribute('aria-disabled', 'true');

      await user.click(within(drawer).getByRole('button', { name: /save as preset/i }));
      const saveForm = within(drawer).getByTestId('preset-save-form');
      expect(within(saveForm).getByRole('button', { name: /create preset/i })).toHaveAttribute(
        'aria-disabled',
        'true',
      );

      await waitFor(() => {
        expect(within(elemKeySelect).getAllByRole('option').length).toBeGreaterThan(1);
      });
      const firstKeyOption = within(elemKeySelect)
        .getAllByRole('option')
        .find((opt) => (opt as HTMLOptionElement).value !== '') as HTMLOptionElement;
      await user.selectOptions(elemKeySelect, firstKeyOption.value);

      expect(elemKeySelect).not.toHaveAttribute('aria-invalid');
      expect(within(saveForm).getByRole('button', { name: /create preset/i })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(applyBtn).not.toHaveAttribute('aria-disabled', 'true');

      await user.click(applyBtn);
      expect(onApply).toHaveBeenCalledTimes(1);
      const firstCall = onApply.mock.calls[0];
      expect(firstCall?.[0]).toBe('status = 1');
      expect(firstCall?.[1].action).toBe('array_map');
      expect(firstCall?.[1].transform_params?.element_rule).toMatchObject({
        action: 'integer_key',
        key_name: firstKeyOption.value,
      });
    });
  });
});
