import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PolicyColumnRule, PolicyTableRule } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { POLICY_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { TransformPresetDrawer } from './TransformPresetDrawer';

function renderDrawer(columnRule: PolicyColumnRule, onUpdateColumn = vi.fn()) {
  const tableRule: PolicyTableRule = {
    schema_name: 'dbo',
    table_name: 'Patients',
    entity_type: 'patient',
    entity_key_column: 'patient_id',
    columns: [columnRule],
    rows: [],
  };
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  const session = issueMockSession('casey.admin');

  return {
    onUpdateColumn,
    ...render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <TransformPresetDrawer
            policyId={POLICY_CLINICAL}
            snapshotId="snap-clinical-2026-04-01"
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

describe('TransformPresetDrawer', () => {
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
});
