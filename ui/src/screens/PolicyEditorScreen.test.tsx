import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { CONN_CLAIMS, SINK_ICEBERG } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('PolicyEditorScreen', () => {
  it('creates a new policy and reports missing connection/sink or server conflicts', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
    );
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /new policy/i }));

    const form = screen.getByRole('form', { name: /create policy/i });
    await user.type(within(form).getByLabelText(/^name$/i), 'Empty Infra Policy');
    await user.click(within(form).getByRole('button', { name: /^create policy$/i }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      /register a source connection and a sink first/i,
    );
  });

  it('creates a new policy with chosen options and handles duplicate name errors', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /new policy/i }));
    const form = screen.getByRole('form', { name: /create policy/i });

    // Wait for connections & sinks selects to populate.
    await within(form).findByRole('option', { name: 'claims-postgres' });

    // Duplicate name triggers server 409 error.
    await user.type(within(form).getByLabelText(/^name$/i), 'Lower-Env Clinical De-ID');
    await user.click(within(form).getByRole('button', { name: /^create policy$/i }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(/already exists/i);

    await user.clear(within(form).getByLabelText(/^name$/i));
    await user.type(within(form).getByLabelText(/^name$/i), 'Claims Lake Policy');
    await user.type(within(form).getByLabelText(/^description$/i), 'Synthetic lake export');
    await user.selectOptions(within(form).getByLabelText(/^environment$/i), 'prod-analytics');
    await user.selectOptions(within(form).getByLabelText(/^target mode$/i), 'lake');
    await user.selectOptions(within(form).getByLabelText(/^source connection$/i), CONN_CLAIMS);
    await user.selectOptions(within(form).getByLabelText(/^sink$/i), SINK_ICEBERG);
    await user.click(within(form).getByRole('button', { name: /^create policy$/i }));

    expect(await screen.findByRole('heading', { name: 'Claims Lake Policy' })).toBeInTheDocument();
    expect(screen.getByText(/no versions yet/i)).toBeInTheDocument();
  });

  it('edits tables, entity bindings, columns, tokenization key, filters, and row rules', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    // Wait for catalog tables to load.
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    const wideCheckbox = await within(tableList).findByRole('checkbox', {
      name: /include table registry\.WideClinicalRegistry/i,
    });

    // Click an excluded table first to see the deny-by-default notice.
    await user.click(within(tableList).getByRole('button', { name: 'dbo.FeatureKeys' }));
    expect(
      screen.getByText(/dbo\.FeatureKeys is not in the allow-list, so nothing from it is read/i),
    ).toBeInTheDocument();

    // Include the wide table to verify virtualization with no 200-row truncation notice, then exclude it again.
    await user.click(wideCheckbox);
    expect(await screen.findByText(/showing 1,040 matching columns/i)).toBeInTheDocument();
    expect(screen.queryByText(/showing 200 of 1040 columns/i)).not.toBeInTheDocument();
    const wideGrid = screen.getByTestId('policy-column-grid');
    const renderedWideRows = wideGrid.querySelectorAll('[data-index]').length;
    expect(renderedWideRows).toBeGreaterThan(0);
    expect(renderedWideRows).toBeLessThan(60);
    await user.click(wideCheckbox);
    expect(
      screen.getByText(/registry\.WideClinicalRegistry is not in the allow-list/i),
    ).toBeInTheDocument();

    // Switch to dbo.Patients and edit entity binding, columns, key_name, and filters.
    await user.click(within(tableList).getByRole('button', { name: 'dbo.Patients' }));
    const entityType = screen.getByLabelText(/entity type/i);
    await user.clear(entityType);
    expect(entityType).toHaveValue('');
    await user.type(entityType, 'member');
    expect(entityType).toHaveValue('member');

    const entityKey = screen.getByLabelText(/key column/i);
    await user.selectOptions(entityKey, '');
    await user.selectOptions(entityKey, 'mrn');
    expect(entityKey).toHaveValue('mrn');

    // Edit tokenization key name and clear/re-enter it.
    const keyInput = screen.getByLabelText(/key name for mrn/i);
    await user.clear(keyInput);
    await user.type(keyInput, 'custom-mrn-key');
    expect(keyInput).toHaveValue('custom-mrn-key');

    // Toggle an allowed column off (removes column rule) and back on.
    const zipCheckbox = screen.getByRole('checkbox', { name: /allow column zip_code/i });
    expect(zipCheckbox).toBeChecked();
    await user.click(zipCheckbox);
    expect(zipCheckbox).not.toBeChecked();

    // Filter columns by name and by allow state.
    const filterInput = screen.getByLabelText(/filter columns/i);
    await user.type(filterInput, 'mrn');
    expect(screen.getByRole('checkbox', { name: /allow column mrn/i })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /allow column ssn/i })).not.toBeInTheDocument();
    await user.clear(filterInput);

    const allowStateFilter = screen.getByLabelText(/filter by allow state/i);
    await user.selectOptions(allowStateFilter, 'allowed');
    expect(
      screen.queryByRole('checkbox', { name: /allow column zip_code/i }),
    ).not.toBeInTheDocument();
    await user.selectOptions(allowStateFilter, 'all');

    // Row rules: blank expression is a no-op; add exclude_when, add conditional `when`, and delete one.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    expect(
      within(rowRulesSection).getByText(/no row rules: every row is read/i),
    ).toBeInTheDocument();
    await user.click(within(rowRulesSection).getByRole('button', { name: /add rule/i }));
    expect(
      within(rowRulesSection).getByText(/no row rules: every row is read/i),
    ).toBeInTheDocument();

    const exprInput = within(rowRulesSection).getByLabelText(/row rule expression/i);
    await user.type(exprInput, "status = 'archived'");
    await user.click(within(rowRulesSection).getByRole('button', { name: /add rule/i }));
    expect(
      within(rowRulesSection).getByText(/exclude when status = 'archived'/i),
    ).toBeInTheDocument();

    await user.selectOptions(within(rowRulesSection).getByLabelText(/row rule kind/i), 'when');
    await user.type(exprInput, "region = 'restricted'");
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override column/i), 'mrn');
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override action/i), 'redact');
    await user.click(within(rowRulesSection).getByRole('button', { name: /add rule/i }));
    expect(
      within(rowRulesSection).getByText(/when region = 'restricted': mrn → redact/i),
    ).toBeInTheDocument();

    // Delete the exclude_when rule.
    await user.click(
      within(rowRulesSection).getByRole('button', {
        name: /delete row rule exclude when status = 'archived'/i,
      }),
    );
    expect(
      within(rowRulesSection).queryByText(/exclude when status = 'archived'/i),
    ).not.toBeInTheDocument();

    // Save draft v4 and verify submit error handling when submit fails.
    server.use(
      http.post(`${API_BASE}/policies/:id/versions/:v/submit`, () =>
        HttpResponse.json(
          { error: { code: 'conflict', message: 'submit temporarily blocked' } },
          { status: 409 },
        ),
      ),
    );
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await within(screen.getByRole('main')).findByRole('status')).toHaveTextContent(
      /saved as draft v4/i,
    );

    await user.click(await screen.findByRole('button', { name: /submit v4 for approval/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/submit temporarily blocked/i);
  });

  it('shows empty state and query error alerts cleanly', async () => {
    server.use(http.get(`${API_BASE}/policies`, () => HttpResponse.json([])));
    renderAppAs('alex.steward', 'policies');
    expect(await screen.findByText(/no policies yet/i)).toBeInTheDocument();
  });

  it('shows alerts when policies or policy version endpoints fail, and handles missing snapshots', async () => {
    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json(
          { error: { code: 'internal', message: 'policies service unavailable' } },
          { status: 500 },
        ),
      ),
    );
    const { unmount } = renderAppAs('alex.steward', 'policies');
    expect(await screen.findByRole('alert')).toHaveTextContent(/policies service unavailable/i);
    unmount();
    server.resetHandlers();

    server.use(
      http.get(`${API_BASE}/policies/:id/export`, () =>
        HttpResponse.json(
          { error: { code: 'not_found', message: 'version export failed' } },
          { status: 404 },
        ),
      ),
      http.get(`${API_BASE}/connections/:id/snapshots`, () => HttpResponse.json([])),
    );
    renderAppAs('alex.steward', 'policies');
    expect(await screen.findByRole('alert')).toHaveTextContent(/version export failed/i);
    expect(screen.getByText(/no snapshot discovered for this source/i)).toBeInTheDocument();
    expect(screen.getByText(/select a table\./i)).toBeInTheDocument();
  });

  it('supports multi-criteria filters and bulk actions across 50+ columns on WideClinicalRegistry', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    const wideCheckbox = await within(tableList).findByRole('checkbox', {
      name: /include table registry\.WideClinicalRegistry/i,
    });
    await user.click(wideCheckbox);

    // Filter to 100 columns (`measure_00` matches measure_0001..measure_0099 = 99 columns).
    await user.type(screen.getByLabelText(/filter columns/i), 'measure_00');
    expect(screen.getByTestId('policy-column-match-count')).toHaveTextContent(
      /showing 99 matching columns/i,
    );

    // Select all 99 visible columns and bulk allow (deny-by-default action must default to `drop`).
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    await user.click(screen.getByRole('checkbox', { name: /select all visible columns/i }));
    expect(within(bulkBar).getByText(/99 selected/i)).toBeInTheDocument();

    await user.click(within(bulkBar).getByRole('button', { name: /^allow$/i }));
    expect(
      screen.getByRole('heading', { name: /column allow-list \(99 of 1,040 allowed\)/i }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Action for measure_0001')).toHaveValue('drop');

    // Bulk update classification, action (tokenize), and shared key name in one Apply step.
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk classification/i), 'phi.direct');
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'tokenize');
    await user.type(within(bulkBar).getByLabelText(/bulk key name/i), 'clinical-measure-key');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    expect(screen.getByLabelText('Classification for measure_0001')).toHaveValue('phi.direct');
    expect(screen.getByLabelText('Action for measure_0001')).toHaveValue('tokenize');
    expect(screen.getByLabelText('Key name for measure_0001')).toHaveValue('clinical-measure-key');

    // Filter by classification, allow state, and action.
    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(screen.getByTestId('policy-column-match-count')).toHaveTextContent(
      /showing 1,040 matching columns/i,
    );

    await user.selectOptions(screen.getByLabelText(/filter by classification/i), 'phi.direct');
    await user.selectOptions(screen.getByLabelText(/filter by allow state/i), 'allowed');
    await user.selectOptions(screen.getByLabelText(/filter by action/i), 'tokenize');
    expect(screen.getByTestId('policy-column-match-count')).toHaveTextContent(
      /showing 99 matching columns/i,
    );

    // All 99 matching columns are still selected; bulk deny removes them in one update.
    expect(within(bulkBar).getByText(/99 selected/i)).toBeInTheDocument();
    await user.click(within(bulkBar).getByRole('button', { name: /^deny$/i }));
    expect(
      screen.getByRole('heading', { name: /column allow-list \(0 of 1,040 allowed\)/i }),
    ).toBeInTheDocument();
  });

  it('disables all bulk mutation controls when canAuthor is false', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'policies');

    await screen.findByText('v3');
    await screen.findByRole('checkbox', { name: /select column mrn/i });
    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    expect(within(bulkBar).getByRole('button', { name: /^allow$/i })).toBeDisabled();
    expect(within(bulkBar).getByRole('button', { name: /^deny$/i })).toBeDisabled();
    expect(within(bulkBar).getByLabelText(/bulk classification/i)).toBeDisabled();
    expect(within(bulkBar).getByLabelText(/bulk action/i)).toBeDisabled();
    expect(within(bulkBar).getByRole('button', { name: /^apply$/i })).toBeDisabled();
  });

  it('prunes hidden selections when bulk or single-row edits remove rows from the active filter', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    await screen.findByRole('checkbox', { name: /select column mrn/i });

    const allowStateFilter = screen.getByLabelText(/filter by allow state/i);
    const actionFilter = screen.getByLabelText(/filter by action/i);
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });

    // 1. Bulk Deny under Allow state = Allowed must not resurrect mrn after clearing filters.
    await user.selectOptions(allowStateFilter, 'allowed');
    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));
    expect(within(bulkBar).getByText(/1 selected/i)).toBeInTheDocument();

    await user.click(within(bulkBar).getByRole('button', { name: /^deny$/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /select column mrn/i })).not.toBeChecked();

    // 2. Bulk Allow under Allow state = Denied must not resurrect mrn when switching to Allowed.
    await user.selectOptions(allowStateFilter, 'denied');
    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));
    expect(within(bulkBar).getByText(/1 selected/i)).toBeInTheDocument();

    await user.click(within(bulkBar).getByRole('button', { name: /^allow$/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();

    await user.selectOptions(allowStateFilter, 'allowed');
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /select column mrn/i })).not.toBeChecked();

    // 3. Bulk Apply under Action = drop must not resurrect mrn after clearing filters.
    await user.selectOptions(allowStateFilter, 'all');
    await user.selectOptions(actionFilter, 'drop');
    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));
    expect(within(bulkBar).getByText(/1 selected/i)).toBeInTheDocument();

    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'redact');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /select column mrn/i })).not.toBeChecked();

    // 4. Single-row patchColumn under Action = redact must not resurrect mrn.
    await user.selectOptions(actionFilter, 'redact');
    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));
    expect(within(bulkBar).getByText(/1 selected/i)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Action for mrn'), 'keep');
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /select column mrn/i })).not.toBeChecked();

    // 5. Single-row setColumn under Allow state = Allowed must not resurrect mrn.
    await user.selectOptions(allowStateFilter, 'allowed');
    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));
    expect(within(bulkBar).getByText(/1 selected/i)).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: /allow column mrn/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /select column mrn/i })).not.toBeChecked();
  });

  it('exposes aria-expanded/aria-controls and restores focus to New Policy on Escape and form submit', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    const newPolicyBtn = await screen.findByRole('button', { name: /new policy/i });
    expect(newPolicyBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPolicyBtn.getAttribute('aria-controls')).toBeTruthy();

    await user.click(newPolicyBtn);
    expect(newPolicyBtn).toHaveAttribute('aria-expanded', 'true');
    const form = screen.getByRole('form', { name: /create policy/i });
    expect(within(form).getByLabelText(/^name$/i)).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(newPolicyBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPolicyBtn).toHaveFocus();

    await user.click(newPolicyBtn);
    const submitForm = screen.getByRole('form', { name: /create policy/i });
    await user.type(within(submitForm).getByLabelText(/^name$/i), 'keyboard-focus-policy');
    await user.click(within(submitForm).getByRole('button', { name: /create policy/i }));

    await waitFor(() => {
      expect(screen.queryByRole('form', { name: /create policy/i })).not.toBeInTheDocument();
    });
    expect(newPolicyBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPolicyBtn).toHaveFocus();
  });
});
