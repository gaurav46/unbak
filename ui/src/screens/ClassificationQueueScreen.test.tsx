import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../App';
import { getMockAuditEvents } from '../mocks/handlers';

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

  it('supports bulk accept of classification suggestions', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="classifications" initialRole="DataSteward" />);

    await screen.findByText('dbo.Patients.ssn');

    await user.click(screen.getByRole('checkbox', { name: /select patients\.ssn/i }));
    await user.click(screen.getByRole('checkbox', { name: /select patients\.mrn/i }));
    await user.click(screen.getByRole('button', { name: /bulk accept \(2\)/i }));

    const ssnCard = screen.getByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    expect(await within(ssnCard).findByText(/reviewed by/i)).toBeInTheDocument();
    expect(within(ssnCard).getByText('accepted')).toBeInTheDocument();
  });
});
