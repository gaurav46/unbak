import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../App';

describe('PolicyEditorScreen — deny-by-default and lower-env phi.direct validation', () => {
  it('displays deny-by-default table selection and blocks keep on phi.direct in lower-env', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="policies" initialRole="DataSteward" />);

    // Wait for draft lower-env policy to load
    expect(await screen.findByText(/server validation passed/i)).toBeInTheDocument();

    // Verify dbo.ClinicalNotes starts excluded (deny-by-default)
    const notesCheckbox = screen.getByRole('checkbox', {
      name: /include table dbo\.ClinicalNotes in allow-list/i,
    });
    expect(notesCheckbox).not.toBeChecked();

    // Change phi.direct column 'ssn' rule from redact -> keep in lower-env
    const ssnRuleSelect = screen.getByRole('combobox', { name: /transform rule for ssn/i });
    expect(ssnRuleSelect).toHaveValue('redact');
    await user.selectOptions(ssnRuleSelect, 'keep');

    // Server returns LOWER_ENV_PHI_DIRECT_KEEP validation error and blocks Submit for Approval
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/LOWER_ENV_PHI_DIRECT_KEEP/);
    expect(alert).toHaveTextContent(/dbo\.Patients\.ssn/);
    expect(screen.getByRole('button', { name: /submit for approval/i })).toBeDisabled();

    // Restore safe rule 'tokenize' -> server validation passes again
    await user.selectOptions(ssnRuleSelect, 'tokenize');
    expect(await screen.findByText(/server validation passed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /submit for approval/i })).toBeEnabled();
  });

  it('adds a row rule and renders masked preview rows from the worker endpoint', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="policies" initialRole="DataSteward" />);

    await screen.findByText(/server validation passed/i);

    await user.type(screen.getByLabelText(/predicate expression/i), "postal_zip = '00000'");
    await user.click(screen.getByRole('button', { name: /add rule/i }));
    expect(await screen.findByText("postal_zip = '00000'")).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /run masked preview/i }));
    expect(await screen.findByText(/masked worker preview/i)).toBeInTheDocument();
    expect(screen.getByText('worker-preview-01')).toBeInTheDocument();
    expect(screen.getAllByText('***-**-****').length).toBeGreaterThan(0);
  });
});
