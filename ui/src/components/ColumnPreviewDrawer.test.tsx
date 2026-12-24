import { useState } from 'react';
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

function DrawerHostHarness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Preview mrn
      </button>
      <button type="button">Background action</button>
      {open && (
        <ColumnPreviewDrawer
          policyId={POLICY_CLINICAL}
          snapshotId="snap-clinical-2026-04-01"
          tableRule={SAMPLE_TABLE_RULE}
          columnRule={SAMPLE_COLUMN_RULE}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

describe('ColumnPreviewDrawer', () => {
  it('uses semantic scrim backdrop classes in light and dark mode and preserves 400px width', () => {
    renderDrawer();

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('justify-end', 'bg-scrim/40', 'dark:bg-scrim/60');
    expect(backdrop).not.toHaveClass('bg-slate-900/25');

    const dialog = screen.getByTestId('column-preview-drawer');
    expect(dialog).toHaveClass('max-w-[400px]', 'border-l', 'border-outline');
  });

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

  it('renders as an accessible modal dialog, traps Tab and Shift+Tab focus, handles two-stage Escape, and restores trigger focus', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 0 },
        mutations: { retry: false },
      },
    });
    const session = issueMockSession('morgan.approver');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <DrawerHostHarness />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const trigger = screen.getByRole('button', { name: /^preview mrn$/i });
    const backgroundBtn = screen.getByRole('button', { name: /background action/i });
    await user.click(trigger);

    const dialog = screen.getByRole('dialog', { name: /column preview/i });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    const closeButton = within(dialog).getByRole('button', { name: /close column preview/i });
    const bodyRegion = within(dialog).getByRole('region', { name: /column preview/i });
    const unmaskToggle = within(dialog).getByRole('button', { name: /preview unmasked/i });

    // Initial focus moves to the Close button.
    expect(closeButton).toHaveFocus();
    expect(bodyRegion).toHaveAttribute('tabindex', '0');

    // Tab cycles through the focusable ScrollableRegion body and unmask toggle, wrapping back to Close button.
    await user.tab();
    expect(bodyRegion).toHaveFocus();
    await user.tab();
    expect(unmaskToggle).toHaveFocus();
    await user.tab();
    expect(closeButton).toHaveFocus();
    expect(backgroundBtn).not.toHaveFocus();

    // Shift+Tab wraps from the first control back to the last control inside the drawer.
    await user.tab({ shift: true });
    expect(unmaskToggle).toHaveFocus();

    // Open unmask form: first Escape closes only the form and returns focus to the unmask toggle.
    await user.click(unmaskToggle);
    const reasonInput = within(dialog).getByRole('textbox', { name: 'Business reason' });
    await user.click(reasonInput);
    expect(reasonInput).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(
      within(dialog).queryByRole('textbox', { name: 'Business reason' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /column preview/i })).toBeInTheDocument();
    expect(unmaskToggle).toHaveFocus();

    // Second Escape closes the modal dialog and restores focus to the triggering Preview button.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /column preview/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('exposes aria-controls on unmask toggle, restores focus on Cancel and Escape without closing the drawer, and falls back to Close button on submit', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderDrawer(onClose);

    const dialog = screen.getByRole('dialog', { name: /column preview/i });
    const closeButton = within(dialog).getByRole('button', { name: /close column preview/i });
    const unmaskSection = within(dialog).getByRole('region', { name: /audited unmasked preview/i });
    const trigger = within(unmaskSection).getByRole('button', { name: /preview unmasked/i });

    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');

    // Opening focuses the Business reason input inside the controlled panel.
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const panelId = trigger.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const reasonInput = within(unmaskSection).getByRole('textbox', { name: 'Business reason' });
    expect(document.getElementById(panelId!)).toContainElement(reasonInput);
    expect(reasonInput).toHaveFocus();

    // Pressing Escape closes only the unmask form and restores focus to the trigger.
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(within(unmaskSection).queryByRole('textbox', { name: 'Business reason' })).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');
    expect(trigger).toHaveFocus();

    // Re-opening and clicking Cancel restores focus to the trigger.
    await user.click(trigger);
    await user.click(
      within(document.getElementById(panelId!)!).getByRole('button', { name: /^cancel$/i }),
    );
    expect(trigger).toHaveFocus();

    // Submitting unmounts the trigger and moves focus to closeButtonRef instead of document.body.
    await user.click(trigger);
    await user.type(
      within(unmaskSection).getByRole('textbox', { name: 'Business reason' }),
      'Approver verification of MRN tokenization',
    );
    await user.click(within(unmaskSection).getByRole('button', { name: /run audited preview/i }));
    expect(closeButton).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);

    // Pressing Escape when the unmask form is closed dismisses the drawer.
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the scrollable body region keyboard-reachable via Tab when canUnmask is false', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 0 },
        mutations: { retry: false },
      },
    });
    const session = issueMockSession('alex.steward');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <ColumnPreviewDrawer
            policyId={POLICY_CLINICAL}
            snapshotId="snap-clinical-2026-04-01"
            tableRule={SAMPLE_TABLE_RULE}
            columnRule={SAMPLE_COLUMN_RULE}
            onClose={vi.fn()}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByTestId('column-preview-drawer');
    expect(dialog).toHaveRole('dialog');
    const closeButton = within(dialog).getByRole('button', { name: /close column preview/i });
    const bodyRegion = within(dialog).getByRole('region', { name: /column preview/i });

    expect(closeButton).toHaveFocus();
    expect(bodyRegion).toHaveAttribute('tabindex', '0');

    await user.tab();
    expect(bodyRegion).toHaveFocus();

    await user.tab();
    expect(closeButton).toHaveFocus();
  });
});
