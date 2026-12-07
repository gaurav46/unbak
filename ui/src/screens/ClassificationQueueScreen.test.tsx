import { http, HttpResponse } from 'msw';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../App';
import { getMockAuditEvents } from '../mocks/handlers';
import { server } from '../mocks/server';

describe('ClassificationQueueScreen — masked peek & Approver-only audited unmask', () => {
  it('NEVER renders unmasked values or unmask controls for Viewer or DataSteward', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="classifications" initialRole="Viewer" />);

    expect(await screen.findByText('dbo.Patients.ssn')).toBeInTheDocument();
    expect(screen.getByText('***-**-4821')).toBeInTheDocument();
    expect(screen.queryByText('900-00-4821')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /unmask \(audited\)/i })).not.toBeInTheDocument();

    // Switch to DataSteward: still must NEVER expose unmasked values or unmask button
    const switcher = screen.getByRole('region', { name: /active role switcher/i });
    await user.click(within(switcher).getByRole('button', { name: 'DataSteward' }));

    expect(screen.getByText('***-**-4821')).toBeInTheDocument();
    expect(screen.queryByText('900-00-4821')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /unmask \(audited\)/i })).not.toBeInTheDocument();
  });

  it('calls the server audited unmask endpoint only for Approver and clears samples on role change', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="classifications" initialRole="Approver" />);

    await screen.findByText('dbo.Patients.ssn');
    expect(screen.queryByText('900-00-4821')).not.toBeInTheDocument();
    expect(getMockAuditEvents()).toHaveLength(0);

    const ssnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    await user.click(within(ssnCard).getByRole('button', { name: /unmask \(audited\)/i }));

    const confirmBtn = within(ssnCard).getByRole('button', { name: /confirm audited unmask/i });
    expect(confirmBtn).toBeDisabled();

    const reasonInput = within(ssnCard).getByLabelText(/audit justification/i);
    await user.type(reasonInput, '   ');
    expect(confirmBtn).toBeDisabled();

    await user.clear(reasonInput);
    await user.type(reasonInput, 'Verify synthetic SSN format before approving policy');
    expect(confirmBtn).toBeEnabled();
    await user.click(confirmBtn);

    // Server returns unmasked synthetic sample + audit event ID
    expect(await within(ssnCard).findByText('900-00-4821')).toBeInTheDocument();
    expect(within(ssnCard).getByText(/aud-unmask-0001/i)).toBeInTheDocument();

    const auditEvents = getMockAuditEvents();
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]?.actor).toBe('morgan.approver');
    expect(auditEvents[0]?.reason).toBe('Verify synthetic SSN format before approving policy');

    // Switching role away from Approver immediately wipes unmasked samples from UI memory
    const switcher = screen.getByRole('region', { name: /active role switcher/i });
    await user.click(within(switcher).getByRole('button', { name: 'Viewer' }));

    expect(screen.queryByText('900-00-4821')).not.toBeInTheDocument();
    expect(screen.getByText('***-**-4821')).toBeInTheDocument();
  });

  it('supports manual re-mask, cancelling unmask prompt, and surfacing server unmask errors', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="classifications" initialRole="Approver" />);

    await screen.findByText('dbo.Patients.ssn');
    const ssnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    // Open and cancel the unmask prompt
    await user.click(within(ssnCard).getByRole('button', { name: /unmask \(audited\)/i }));
    expect(within(ssnCard).getByLabelText(/audit justification/i)).toBeInTheDocument();
    await user.click(within(ssnCard).getByRole('button', { name: /cancel/i }));
    expect(within(ssnCard).queryByLabelText(/audit justification/i)).not.toBeInTheDocument();

    // Unmask and then explicitly click Re-mask Samples
    await user.click(within(ssnCard).getByRole('button', { name: /unmask \(audited\)/i }));
    await user.type(
      within(ssnCard).getByLabelText(/audit justification/i),
      'Check synthetic pattern',
    );
    await user.click(within(ssnCard).getByRole('button', { name: /confirm audited unmask/i }));
    expect(await within(ssnCard).findByText('900-00-4821')).toBeInTheDocument();

    await user.click(within(ssnCard).getByRole('button', { name: /re-mask samples/i }));
    expect(within(ssnCard).queryByText('900-00-4821')).not.toBeInTheDocument();
    expect(within(ssnCard).getByText('***-**-4821')).toBeInTheDocument();

    // Server error during unmask displays an accessible alert
    server.use(
      http.post('/api/v1/classifications/suggestions/:suggestionId/unmask', () =>
        HttpResponse.json(
          {
            code: 'AUDIT_LOG_UNAVAILABLE',
            message: 'Audit sink unavailable; unmask blocked fail-closed.',
          },
          { status: 503 },
        ),
      ),
    );

    await user.click(within(ssnCard).getByRole('button', { name: /unmask \(audited\)/i }));
    await user.type(
      within(ssnCard).getByLabelText(/audit justification/i),
      'Trigger fail-closed audit error',
    );
    await user.click(within(ssnCard).getByRole('button', { name: /confirm audited unmask/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /audit sink unavailable; unmask blocked fail-closed/i,
    );
  });

  it('automatically re-masks unmasked samples when server expires_at TTL elapses', async () => {
    server.use(
      http.post('/api/v1/classifications/suggestions/:suggestionId/unmask', ({ params }) =>
        HttpResponse.json({
          suggestion_id: String(params.suggestionId),
          audit_event_id: 'aud-unmask-ttl',
          unmasked_samples: ['900-00-4821'],
          expires_at: new Date(Date.now() + 80).toISOString(),
          audited_by: 'morgan.approver',
        }),
      ),
    );

    const user = userEvent.setup();
    render(<App initialScreen="classifications" initialRole="Approver" />);

    await screen.findByText('dbo.Patients.ssn');
    const ssnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    await user.click(within(ssnCard).getByRole('button', { name: /unmask \(audited\)/i }));
    await user.type(
      within(ssnCard).getByLabelText(/audit justification/i),
      'Short TTL expiry check',
    );
    await user.click(within(ssnCard).getByRole('button', { name: /confirm audited unmask/i }));

    expect(await within(ssnCard).findByText('900-00-4821')).toBeInTheDocument();

    await waitFor(
      () => {
        expect(within(ssnCard).queryByText('900-00-4821')).not.toBeInTheDocument();
        expect(within(ssnCard).getByText('***-**-4821')).toBeInTheDocument();
      },
      { timeout: 2000 },
    );
  });

  it('discards an in-flight unmask response if session role changes before completion', async () => {
    let resolveUnmask!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveUnmask = resolve;
    });

    server.use(
      http.post('/api/v1/classifications/suggestions/:suggestionId/unmask', async ({ params }) => {
        await gate;
        return HttpResponse.json({
          suggestion_id: String(params.suggestionId),
          audit_event_id: 'aud-unmask-race',
          unmasked_samples: ['900-00-4821'],
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          audited_by: 'morgan.approver',
        });
      }),
    );

    const user = userEvent.setup();
    render(<App initialScreen="classifications" initialRole="Approver" />);

    await screen.findByText('dbo.Patients.ssn');
    const ssnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });

    await user.click(within(ssnCard).getByRole('button', { name: /unmask \(audited\)/i }));
    await user.type(within(ssnCard).getByLabelText(/audit justification/i), 'Race condition test');
    await user.click(within(ssnCard).getByRole('button', { name: /confirm audited unmask/i }));

    // Switch role while unmask request is still in-flight
    const switcher = screen.getByRole('region', { name: /active role switcher/i });
    await user.click(within(switcher).getByRole('button', { name: 'Viewer' }));

    await act(async () => {
      resolveUnmask();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(screen.queryByText('900-00-4821')).not.toBeInTheDocument();
    expect(screen.getByText('***-**-4821')).toBeInTheDocument();
  });

  it('supports status filter tabs, select-all toggle, bulk accept, and bulk reject', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="classifications" initialRole="DataSteward" />);

    await screen.findByText('dbo.Patients.ssn');

    // Toggle individual selection on and off
    const ssnCheckbox = screen.getByRole('checkbox', { name: /select patients\.ssn/i });
    await user.click(ssnCheckbox);
    expect(ssnCheckbox).toBeChecked();
    await user.click(ssnCheckbox);
    expect(ssnCheckbox).not.toBeChecked();

    // Toggle Select All on, then off
    const toggleAllBtn = screen.getByRole('button', { name: /toggle select all/i });
    await user.click(toggleAllBtn);
    expect(screen.getByRole('button', { name: /bulk accept \(6\)/i })).toBeEnabled();
    await user.click(toggleAllBtn);
    expect(screen.getByRole('button', { name: /bulk accept \(0\)/i })).toBeDisabled();

    // Bulk accept two items
    await user.click(screen.getByRole('checkbox', { name: /select patients\.ssn/i }));
    await user.click(screen.getByRole('checkbox', { name: /select patients\.mrn/i }));
    await user.click(screen.getByRole('button', { name: /bulk accept \(2\)/i }));

    const ssnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    expect(await within(ssnCard).findByText(/reviewed by/i)).toBeInTheDocument();
    expect(within(ssnCard).getByText('accepted')).toBeInTheDocument();

    // Bulk reject one item
    await user.click(screen.getByRole('checkbox', { name: /select patients\.date_of_birth/i }));
    await user.click(screen.getByRole('button', { name: /bulk reject \(1\)/i }));

    const dobCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.date_of_birth/i,
    });
    expect(await within(dobCard).findByText('rejected')).toBeInTheDocument();

    // Filter tabs: accepted, rejected, pending, all
    const filterGroup = screen.getByRole('group', { name: /filter suggestions by status/i });
    await user.click(within(filterGroup).getByRole('button', { name: 'rejected' }));
    expect(screen.getByText('dbo.Patients.date_of_birth')).toBeInTheDocument();
    expect(screen.queryByText('dbo.Patients.ssn')).not.toBeInTheDocument();

    await user.click(within(filterGroup).getByRole('button', { name: 'accepted' }));
    expect(screen.getByText('dbo.Patients.ssn')).toBeInTheDocument();
    expect(screen.queryByText('dbo.Patients.date_of_birth')).not.toBeInTheDocument();

    await user.click(within(filterGroup).getByRole('button', { name: 'all' }));
    expect(screen.getByText('dbo.Patients.ssn')).toBeInTheDocument();
    expect(screen.getByText('dbo.Patients.date_of_birth')).toBeInTheDocument();
  });
});
