import { http, HttpResponse } from 'msw';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../App';
import { server } from '../mocks/server';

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

  it('toggles table and column allow-lists, updates entity bindings/scope, and manages conditional row rules', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="policies" initialRole="DataSteward" />);

    await screen.findByText(/server validation passed/i);

    // Toggle table inclusion on dbo.ClinicalNotes
    const notesCheckbox = screen.getByRole('checkbox', {
      name: /include table dbo\.ClinicalNotes in allow-list/i,
    });
    await user.click(notesCheckbox);
    expect(notesCheckbox).toBeChecked();

    // Toggle column allow-list on mrn (initially excluded)
    const mrnCheckbox = screen.getByRole('checkbox', { name: /allow column mrn/i });
    expect(mrnCheckbox).not.toBeChecked();
    await user.click(mrnCheckbox);
    expect(mrnCheckbox).toBeChecked();

    // Change column entity scope to member and then clear back to table default
    const ssnEntitySelect = screen.getByRole('combobox', { name: /entity scope for ssn/i });
    await user.selectOptions(ssnEntitySelect, 'member');
    expect(ssnEntitySelect).toHaveValue('member');
    await user.selectOptions(ssnEntitySelect, '');
    expect(ssnEntitySelect).toHaveValue('');

    // Add and then remove an entity binding on dbo.Patients
    const entitySection = screen
      .getByRole('heading', { name: /entity bindings/i })
      .closest('section');
    expect(entitySection).not.toBeNull();
    await user.selectOptions(within(entitySection!).getByLabelText(/entity type/i), 'member');
    await user.selectOptions(within(entitySection!).getByLabelText(/key column/i), 'mrn');
    await user.click(within(entitySection!).getByRole('button', { name: /add binding/i }));
    const removeMemberBindingBtn = await within(entitySection!).findByRole('button', {
      name: /remove entity binding member/i,
    });
    expect(removeMemberBindingBtn).toBeInTheDocument();

    await user.click(removeMemberBindingBtn);
    expect(
      within(entitySection!).queryByRole('button', { name: /remove entity binding member/i }),
    ).not.toBeInTheDocument();

    // Add a conditional_column row rule and delete an existing row rule
    await user.selectOptions(screen.getByLabelText(/rule kind/i), 'conditional_column');
    await user.type(screen.getByLabelText(/predicate expression/i), "enrolled_flag = 'false'");
    await user.selectOptions(screen.getByLabelText(/^column$/i), 'postal_zip');
    await user.selectOptions(screen.getByLabelText(/^action$/i), 'null');
    await user.click(screen.getByRole('button', { name: /add rule/i }));

    expect(await screen.findByText("enrolled_flag = 'false'")).toBeInTheDocument();
    expect(screen.getByText(/→ postal_zip: null/i)).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', {
        name: /delete row rule patient_status = 'test_synthetic_deleted'/i,
      }),
    );
    expect(screen.queryByText("patient_status = 'test_synthetic_deleted'")).not.toBeInTheDocument();

    // Switch to dbo.FeatureKeys to inspect non-entity table & existing conditional row rule
    const allowList = screen.getByRole('complementary', { name: /table allow-list/i });
    await user.click(within(allowList).getByRole('button', { name: /dbo\.FeatureKeys/i }));
    expect(await screen.findByText(/no entity bindings declared/i)).toBeInTheDocument();
    expect(screen.getByText(/→ key_value: redact/i)).toBeInTheDocument();
  });

  it('submits a valid draft policy version for four-eyes approval', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="policies" initialRole="DataSteward" />);

    await screen.findByText(/server validation passed/i);

    await user.click(screen.getByRole('button', { name: /submit for approval/i }));
    expect(
      await screen.findByText(/policy version submitted for four-eyes approval\./i),
    ).toBeInTheDocument();
    expect(screen.getByText('In Review')).toBeInTheDocument();
  });

  it('displays an alert when submitting a policy version fails on the server', async () => {
    server.use(
      http.post('/api/v1/policies/:policyId/versions/:versionId/submit', () =>
        HttpResponse.json(
          {
            code: 'POLICY_VALIDATION_FAILED',
            message: 'Server rejected draft submission due to policy drift.',
          },
          { status: 422 },
        ),
      ),
    );

    const user = userEvent.setup();
    render(<App initialScreen="policies" initialRole="DataSteward" />);

    await screen.findByText(/server validation passed/i);
    await user.click(screen.getByRole('button', { name: /submit for approval/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/server rejected draft submission due to policy drift/i);
  });

  it('switches to an approved prod-analytics policy in read-only mode and enforces Viewer read-only state', async () => {
    const user = userEvent.setup();
    render(<App initialScreen="policies" initialRole="Viewer" />);

    await screen.findByText(/server validation passed/i);
    // Viewer cannot edit even a draft policy
    expect(screen.getByRole('button', { name: /submit for approval/i })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /add binding/i })).not.toBeInTheDocument();

    // Switch to approved prod-analytics policy
    const selector = screen.getByLabelText(/policy version/i);
    await user.selectOptions(selector, 'pol-prod-analytics');

    expect(await screen.findByText('Env: prod-analytics')).toBeInTheDocument();
    expect(screen.getByText('Mode: RAW')).toBeInTheDocument();
    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.getByText(/no row rules defined on this table/i)).toBeInTheDocument();
  });
});
