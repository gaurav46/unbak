import { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { PolicyColumnRule, PolicyPreviewResponse, PolicyTableRule } from '../api/types';
import { SessionProvider, useSession } from '../context/SessionContext';
import { POLICY_CLINICAL, SNAP_CLINICAL_FULL } from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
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

function renderDrawer(onClose = vi.fn(), snapshotId = SNAP_CLINICAL_FULL) {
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
            snapshotId={snapshotId}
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

  it('restores focus to the replacement Preview unmasked trigger when activating Use masked samples', async () => {
    const user = userEvent.setup();
    renderDrawer();

    const dialog = screen.getByRole('dialog', { name: /column preview/i });
    const unmaskSection = within(dialog).getByRole('region', { name: /audited unmasked preview/i });

    // Switch to audited unmasked preview.
    await user.click(within(unmaskSection).getByRole('button', { name: /preview unmasked/i }));
    const reasonInput = within(unmaskSection).getByRole('textbox', { name: 'Business reason' });
    await user.click(reasonInput);
    await user.paste('Approver verification of MRN tokenization format');
    await user.click(within(unmaskSection).getByRole('button', { name: /run audited preview/i }));

    const returnToMaskedButton = within(unmaskSection).getByRole('button', {
      name: /use masked samples/i,
    });
    expect(await within(dialog).findByText('Unmasked Input')).toBeInTheDocument();

    // Activating Use masked samples unmounts itself and moves focus to Preview unmasked.
    await user.click(returnToMaskedButton);
    const replacementTrigger = within(unmaskSection).getByRole('button', {
      name: /preview unmasked/i,
    });
    expect(replacementTrigger).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);

    // InlineDisclosure still coordinates focus on the replacement trigger after returning.
    await user.click(replacementTrigger);
    expect(within(unmaskSection).getByRole('textbox', { name: 'Business reason' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(replacementTrigger).toHaveFocus();
  });

  it('falls back to closeButtonRef inside the drawer when canUnmask turns false while returning to masked mode', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 0 },
        mutations: { retry: false },
      },
    });
    const approverSession = issueMockSession('morgan.approver');
    const stewardProfile = issueMockSession('alex.steward').user;
    const revokedProfile = {
      ...approverSession.user,
      roles: stewardProfile.roles,
      permissions: stewardProfile.permissions,
    };

    function RevokingDrawerHarness() {
      const { applyLiveProfileUpdate } = useSession();

      useEffect(() => {
        const handleClick = (event: MouseEvent) => {
          if (
            event.target instanceof HTMLElement &&
            event.target.closest('button')?.textContent?.includes('Use masked samples')
          ) {
            applyLiveProfileUpdate(revokedProfile);
          }
        };
        document.addEventListener('click', handleClick);
        return () => document.removeEventListener('click', handleClick);
      }, [applyLiveProfileUpdate]);

      return (
        <>
          <main id="main-content" tabIndex={-1}>
            Background main content
          </main>
          <ColumnPreviewDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            tableRule={SAMPLE_TABLE_RULE}
            columnRule={SAMPLE_COLUMN_RULE}
            onClose={vi.fn()}
          />
        </>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={approverSession}>
          <RevokingDrawerHarness />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /column preview/i });
    const closeButton = within(dialog).getByRole('button', { name: /close column preview/i });
    const unmaskSection = within(dialog).getByRole('region', { name: /audited unmasked preview/i });

    await user.click(within(unmaskSection).getByRole('button', { name: /preview unmasked/i }));
    const reasonInput = within(unmaskSection).getByRole('textbox', { name: 'Business reason' });
    await user.click(reasonInput);
    await user.paste('Approver verification before role update');
    await user.click(within(unmaskSection).getByRole('button', { name: /run audited preview/i }));

    const returnToMaskedButton = within(unmaskSection).getByRole('button', {
      name: /use masked samples/i,
    });
    await user.click(returnToMaskedButton);

    expect(
      within(dialog).queryByRole('region', { name: /audited unmasked preview/i }),
    ).not.toBeInTheDocument();
    expect(closeButton).toHaveFocus();
    expect(document.getElementById('main-content')).not.toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('mounts persistent polite role="status" containers for warnings, info, and dropped banners without stealing focus', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: 0 },
        mutations: { retry: false },
      },
    });
    const session = issueMockSession('morgan.approver');

    const warningColumnRule: PolicyColumnRule = {
      column: 'mrn',
      action: 'keep',
      classification: 'phi.direct',
    };
    const droppedColumnRule: PolicyColumnRule = {
      column: 'mrn',
      action: 'drop',
      classification: 'phi.direct',
    };

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <ColumnPreviewDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            tableRule={{ ...SAMPLE_TABLE_RULE, columns: [warningColumnRule] }}
            columnRule={warningColumnRule}
            onClose={vi.fn()}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog', { name: /column preview/i });
    const closeButton = within(dialog).getByRole('button', { name: /close column preview/i });
    expect(closeButton).toHaveFocus();

    // All three persistent status containers are mounted and empty before the debounced preview resolves.
    const persistentRegions = within(dialog)
      .getAllByRole('status')
      .filter((el) => !el.textContent?.includes('Updating preview'));
    expect(persistentRegions).toHaveLength(3);
    for (const region of persistentRegions) {
      expect(region).toHaveAttribute('aria-live', 'polite');
      expect(region).toHaveAttribute('aria-atomic', 'true');
      expect(region).toBeEmptyDOMElement();
    }
    const [warningsRegion, infoRegion, droppedRegion] = persistentRegions;

    // Wait for warnings + info to populate inside their existing persistent status nodes.
    const warningsBanner = await within(dialog).findByTestId('column-preview-warnings');
    const infoBanner = within(dialog).getByTestId('column-preview-info');
    expect(
      within(dialog).getByRole('table', { name: 'Column preview for dbo.Patients.mrn' }),
    ).toBeInTheDocument();
    expect(warningsRegion).toContainElement(warningsBanner);
    expect(infoRegion).toContainElement(infoBanner);
    expect(droppedRegion).toBeEmptyDOMElement();
    expect(closeButton).toHaveFocus();

    // Switch to a dropped column: dropped notice populates its persistent status node and warnings clear.
    rerender(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <ColumnPreviewDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            tableRule={{ ...SAMPLE_TABLE_RULE, columns: [droppedColumnRule] }}
            columnRule={droppedColumnRule}
            onClose={vi.fn()}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const droppedBanner = await within(dialog).findByTestId('column-preview-dropped');
    expect(droppedRegion).toContainElement(droppedBanner);
    expect(warningsRegion).toBeEmptyDOMElement();
    expect(closeButton).toHaveFocus();

    // Switch to audited unmasked mode and verify audit_entry_id updates inside the same persistent info region.
    const unmaskSection = within(dialog).getByRole('region', { name: /audited unmasked preview/i });
    await user.click(within(unmaskSection).getByRole('button', { name: /preview unmasked/i }));
    const reasonInput = within(unmaskSection).getByRole('textbox', { name: 'Business reason' });
    await user.click(reasonInput);
    await user.paste('Approver audit verification');
    await user.click(within(unmaskSection).getByRole('button', { name: /run audited preview/i }));

    await waitFor(() => {
      expect(within(infoRegion!).getByTestId('column-preview-info')).toHaveTextContent(/audit /i);
    });
    expect(closeButton).toHaveFocus();
  });

  it('surfaces active table where_filter context and marks excluded sample rows with excl badge and strikethrough', async () => {
    const filteredTableRule: PolicyTableRule = {
      ...SAMPLE_TABLE_RULE,
      where_filter: "status = 'active'",
    };
    const seenWhereFilters: Array<string | null | undefined> = [];

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async ({ request }) => {
        const body = (await request.json()) as { table_rule: PolicyTableRule };
        seenWhereFilters.push(body.table_rule.where_filter);
        const resp: PolicyPreviewResponse = {
          policy_id: POLICY_CLINICAL,
          snapshot_id: SNAP_CLINICAL_FULL,
          schema_name: 'dbo',
          table_name: 'Patients',
          sample_source: 'catalog_masked',
          total_cached_rows: 2,
          matched_rows: 2,
          audit_entry_id: null,
          columns: [
            {
              column: 'mrn',
              logical_type: 'utf8',
              classification: 'phi.direct',
              action: 'tokenize',
              key_name: 'hipaa-token-key',
              sample_source: 'catalog_masked',
              dropped: false,
              warnings: [],
              samples: [
                { input: 'MRN-****-4821', output: 'tok_active_1' },
                { input: 'MRN-****-1094', output: 'tok_excluded_2' },
              ],
            },
          ],
          rows: [
            {
              row_index: 0,
              excluded: false,
              cells: {
                mrn: {
                  input: 'MRN-****-4821',
                  output: 'tok_active_1',
                  dropped: false,
                  overridden: false,
                },
              },
            },
            {
              row_index: 1,
              excluded: true,
              cells: {
                mrn: {
                  input: 'MRN-****-1094',
                  output: 'tok_excluded_2',
                  dropped: false,
                  overridden: false,
                },
              },
            },
          ],
        };
        return HttpResponse.json(resp);
      }),
    );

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
          <ColumnPreviewDrawer
            policyId={POLICY_CLINICAL}
            snapshotId={SNAP_CLINICAL_FULL}
            tableRule={filteredTableRule}
            columnRule={SAMPLE_COLUMN_RULE}
            onClose={vi.fn()}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const whereBanner = screen.getByTestId('column-preview-where-filter');
    expect(whereBanner).toHaveTextContent('Table WHERE filter:');
    expect(whereBanner).toHaveTextContent("status = 'active'");

    await screen.findByTestId('column-preview-table');
    expect(seenWhereFilters).toEqual(["status = 'active'"]);
    expect(screen.getByTestId('column-preview-excluded-count')).toHaveTextContent('1 row excluded');

    const includedRow = screen.getByTestId('column-preview-row-0');
    expect(includedRow).not.toHaveClass('line-through');
    expect(within(includedRow).queryByText('excl')).not.toBeInTheDocument();

    const excludedRow = screen.getByTestId('column-preview-row-1');
    expect(excludedRow).toHaveClass('line-through');
    expect(within(excludedRow).getByText('excl')).toBeInTheDocument();
  });
});
