import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PolicyColumnRule, PolicyTableRule } from '../api/types';
import { SessionProvider } from '../context/SessionContext';
import { POLICY_CLINICAL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { ColumnPreviewDrawer } from './ColumnPreviewDrawer';

const SAMPLE_COLUMN_RULE: PolicyColumnRule = {
  column: 'mrn',
  action: 'tokenize',
  classification: 'phi.direct',
  key_name: 'hipaa-token-key',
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

function renderDrawer(onClose = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  const session = issueMockSession('morgan.approver');

  return {
    onClose,
    ...render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <ColumnPreviewDrawer
            policyId={POLICY_CLINICAL}
            snapshotId="snap-clinical-2026-04-01"
            tableRule={SAMPLE_TABLE_RULE}
            columnRule={SAMPLE_COLUMN_RULE}
            onClose={onClose}
          />
        </SessionProvider>
      </QueryClientProvider>,
    ),
  };
}

describe('ColumnPreviewDrawer unmask labeling', () => {
  it('uses the visible Business reason label as the accessible name and links the audit helper via aria-describedby', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const unmaskSection = screen.getByRole('region', { name: /audited unmasked preview/i });
    await user.click(within(unmaskSection).getByRole('button', { name: /preview unmasked/i }));

    const reasonInput = within(unmaskSection).getByRole('textbox', { name: 'Business reason' });
    expect(reasonInput).toHaveAccessibleName('Business reason');
    expect(reasonInput).not.toHaveAttribute('aria-label');
    expect(reasonInput).toHaveAccessibleDescription(
      /requires a business reason and records a tamper-evident sample\.preview_unmasked audit entry\./i,
    );

    const describedById = reasonInput.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById!)).toHaveTextContent(/sample\.preview_unmasked/i);
  });

  it('exposes aria-controls on unmask toggle, restores focus on Cancel and Escape without closing the drawer, and falls back to drawer on submit', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDrawer(onClose);

    const drawer = screen.getByTestId('column-preview-drawer');
    const unmaskSection = screen.getByRole('region', { name: /audited unmasked preview/i });
    const trigger = within(unmaskSection).getByRole('button', { name: /preview unmasked/i });

    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    const panelId = trigger.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();

    // Opening focuses the Business reason input inside the controlled panel.
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const reasonInput = within(unmaskSection).getByRole('textbox', { name: 'Business reason' });
    expect(document.getElementById(panelId!)).toContainElement(reasonInput);
    expect(reasonInput).toHaveFocus();

    // Pressing Escape closes only the unmask form and restores focus to the trigger.
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(within(unmaskSection).queryByRole('textbox', { name: 'Business reason' })).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();

    // Re-opening and clicking Cancel restores focus to the trigger.
    await user.click(trigger);
    await user.click(
      within(document.getElementById(panelId!)!).getByRole('button', { name: /^cancel$/i }),
    );
    expect(trigger).toHaveFocus();

    // Submitting unmounts the trigger and moves focus to drawerRef instead of document.body.
    await user.click(trigger);
    await user.type(
      within(unmaskSection).getByRole('textbox', { name: 'Business reason' }),
      'Approver verification of MRN tokenization',
    );
    await user.click(within(unmaskSection).getByRole('button', { name: /run audited preview/i }));
    expect(document.activeElement).toBe(drawer);
    expect(document.activeElement).not.toBe(document.body);

    // Pressing Escape when the unmask form is closed dismisses the drawer.
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
