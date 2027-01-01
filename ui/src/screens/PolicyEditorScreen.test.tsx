import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  PolicyExport,
  PolicyPrivacySummaryRequest,
  PolicyPrivacySummaryResponse,
  PolicySubsetEstimateRequest,
  PolicySubsetEstimateResponse,
} from '../api/types';
import {
  MAX_LAZY_RETRIES,
  resetAllLazyLoaders,
  setLazyImportInterceptor,
} from '../lib/lazyWithRetry';
import * as policyColumnRows from '../lib/policyColumnRows';
import * as policyDiff from '../lib/policyDiff';
import * as policyDraftStorage from '../lib/policyDraftStorage';
import { loadPolicyDraft, savePolicyDraft } from '../lib/policyDraftStorage';
import * as privacySummaryLib from '../lib/privacySummary';
import {
  BulkColumnActionBar,
  POLICY_DRAFT_SAVE_DEBOUNCE_MS,
  PolicyTableSidebarList,
} from './PolicyEditorScreen';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import {
  CONN_CLAIMS,
  CONN_CLINICAL,
  MOCK_USERS,
  POLICY_CLINICAL,
  SINK_ICEBERG,
  SNAP_CLINICAL_FULL,
} from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('PolicyEditorScreen', () => {
  it('disables empty selects and renders static role="note" prerequisite guidance in CreatePolicyForm', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/connections`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/sinks`, () => HttpResponse.json([])),
    );

    // Data Steward lacks connections:manage -> sees disabled selects, static role="note" with role guidance, and disabled submit.
    const stewardView = renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /new policy/i }));

    const stewardForm = screen.getByRole('form', { name: /create policy/i });
    const sourceSelect = within(stewardForm).getByLabelText(/source connection/i);
    const sinkSelect = within(stewardForm).getByLabelText(/^sink$/i);
    await waitFor(() => expect(sourceSelect).toBeDisabled());
    expect(sinkSelect).toBeDisabled();
    expect(
      within(sourceSelect).getByRole('option', { name: /no source connections available/i }),
    ).toBeInTheDocument();
    expect(
      within(sinkSelect).getByRole('option', { name: /no target sinks available/i }),
    ).toBeInTheDocument();

    const stewardNote = within(stewardForm).getByRole('note');
    expect(stewardNote).toHaveTextContent(
      /register a source connection and a target sink before creating a policy/i,
    );
    expect(stewardNote).toHaveTextContent(
      /requires operator or admin role to register sources and sinks/i,
    );
    expect(within(stewardForm).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(stewardForm).getByRole('button', { name: /^create policy$/i })).toBeDisabled();
    stewardView.unmount();

    // Admin holds connections:manage -> gets Go to Connections & Snapshots link inside the role="note" banner.
    renderAppAs('casey.admin', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /new policy/i }));
    const adminForm = screen.getByRole('form', { name: /create policy/i });
    const adminNote = await within(adminForm).findByRole('note');
    await user.click(
      within(adminNote).getByRole('button', { name: /go to connections & snapshots/i }),
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: /connections & snapshots/i }),
    ).toBeInTheDocument();
  });

  it('shows role-appropriate empty states and disabled New Policy guidance for Viewer and Operator', async () => {
    server.use(http.get(`${API_BASE}/policies`, () => HttpResponse.json([])));

    for (const username of ['pat.viewer', 'riley.operator'] as const) {
      const { unmount } = renderAppAs(username, 'policies');
      expect(await screen.findByRole('heading', { name: /no policies yet/i })).toBeInTheDocument();

      const newPolicyBtn = screen.getByRole('button', { name: /new policy/i });
      expect(newPolicyBtn).toHaveAttribute('aria-disabled', 'true');
      expect(newPolicyBtn).not.toHaveAttribute('title');
      expect(newPolicyBtn).toHaveAccessibleDescription(
        'Creating policies requires the Data Steward or Admin role.',
      );

      expect(screen.queryByText(/use new policy above to create one/i)).not.toBeInTheDocument();
      const notes = screen.getAllByRole('note');
      expect(
        notes.some((n) =>
          /requires data steward or admin role to create or edit policies/i.test(
            n.textContent ?? '',
          ),
        ),
      ).toBe(true);
      unmount();
    }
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
    const wideCheckbox = await within(tableList).findByRole('switch', {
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

    // Edit tokenization key name via Transform & Preset drawer and verify summary pill updates.
    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const presetDrawer = await screen.findByRole('dialog', { name: /transform & preset/i });
    const keyInput = within(presetDrawer).getByLabelText(/^key name$/i);
    await user.clear(keyInput);
    await user.type(keyInput, 'custom-mrn-key');
    expect(keyInput).toHaveValue('custom-mrn-key');
    expect(screen.getByRole('button', { name: /configure parameters for mrn/i })).toHaveTextContent(
      /custom-mrn-key/i,
    );
    await user.click(
      within(presetDrawer).getByRole('button', { name: /close transform and preset panel/i }),
    );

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
    expect(within(rowRulesSection).getByText("when region = 'restricted'")).toBeInTheDocument();
    expect(within(rowRulesSection).getByText('mrn → redact')).toBeInTheDocument();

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
    expect(await within(screen.getByRole('main')).findByText(/saved as draft v4/i)).toHaveAttribute(
      'role',
      'status',
    );

    await user.click(await screen.findByRole('button', { name: /submit v4 for approval/i }));
    const confirmDialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    await user.click(within(confirmDialog).getByRole('button', { name: /confirm & submit v4/i }));
    expect(await within(confirmDialog).findByRole('alert')).toHaveTextContent(
      /submit temporarily blocked/i,
    );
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

  it('populates a tokenization key dropdown from /keys for users with keys:read and links to Keys & Secrets', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'policies');

    await screen.findByText('v3');
    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const presetDrawer = screen.getByRole('dialog', { name: /transform & preset/i });
    const keySelect = await within(presetDrawer).findByLabelText(/^key name$/i);
    expect(keySelect.tagName).toBe('SELECT');
    await within(keySelect).findByRole('option', { name: /patient-token-key \(v1\)/i });
    await within(keySelect).findByRole('option', { name: /member-token-key \(v2\)/i });

    await user.selectOptions(keySelect, 'member-token-key');
    expect(keySelect).toHaveValue('member-token-key');
    expect(screen.getByRole('button', { name: /configure parameters for mrn/i })).toHaveTextContent(
      /member-token-key/i,
    );

    // Clicking "Manage keys" respects the unsaved-changes guard and navigates to Keys & Secrets.
    const [firstManageButton] = screen.getAllByRole('button', { name: /manage keys/i });
    expect(firstManageButton).toBeDefined();
    await user.click(firstManageButton!);
    const guardDialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(guardDialog).getByRole('button', { name: /discard changes/i }));
    expect(
      await screen.findByRole('heading', { name: /keys & secrets/i, level: 1 }),
    ).toBeInTheDocument();
  });

  it('supports multi-criteria filters and bulk actions across 50+ columns on WideClinicalRegistry', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    const wideCheckbox = await within(tableList).findByRole('switch', {
      name: /include table registry\.WideClinicalRegistry/i,
    });
    await user.click(wideCheckbox);

    // Filter to 100 columns (`measure_00` matches measure_0001..measure_0099 = 99 columns).
    await user.type(screen.getByLabelText(/filter columns/i), 'measure_00');
    expect(screen.getByTestId('policy-column-match-count')).toHaveTextContent(
      /showing 99 matching columns/i,
    );

    // Select all 99 visible columns and bulk allow (unclassified columns default to `keep`).
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    await user.click(screen.getByRole('checkbox', { name: /select all visible columns/i }));
    expect(within(bulkBar).getByText(/99 selected/i)).toBeInTheDocument();

    await user.click(within(bulkBar).getByRole('button', { name: /^allow$/i }));
    expect(
      screen.getByRole('heading', { name: /column allow-list \(99 of 1,040 allowed\)/i }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Action for measure_0001')).toHaveValue('keep');

    // Bulk update classification, action (tokenize), and shared key name in one Apply step.
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk classification/i), 'phi.direct');
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'tokenize');
    await user.type(within(bulkBar).getByLabelText(/bulk key name/i), 'clinical-measure-key');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    expect(screen.getByLabelText('Classification for measure_0001')).toHaveValue('phi.direct');
    expect(screen.getByLabelText('Action for measure_0001')).toHaveValue('tokenize');
    expect(
      screen.getByRole('button', { name: /configure parameters for measure_0001/i }),
    ).toHaveTextContent(/clinical-measure-key/i);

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

    // 3. Bulk Apply under Action = redact (default for phi.direct in lower-env) must not resurrect mrn after clearing filters.
    await user.selectOptions(allowStateFilter, 'all');
    await user.selectOptions(actionFilter, 'redact');
    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));
    expect(within(bulkBar).getByText(/1 selected/i)).toBeInTheDocument();

    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'null');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(within(bulkBar).getByText(/0 selected/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /select column mrn/i })).not.toBeChecked();

    // 4. Single-row patchColumn under Action = null must not resurrect mrn.
    await user.selectOptions(actionFilter, 'null');
    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));
    expect(within(bulkBar).getByText(/1 selected/i)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Action for mrn'), 'redact');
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

  it('shows Unsaved changes badge and Discard draft button, recovers drafts across remounts, and guards navigation', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    expect(screen.queryByTestId('unsaved-changes-badge')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /discard draft/i })).not.toBeInTheDocument();

    // Make a local edit.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'DRAFT01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    expect(screen.getByTestId('unsaved-changes-badge')).toHaveTextContent(/unsaved changes/i);
    expect(screen.getByRole('button', { name: /discard draft/i })).toBeInTheDocument();

    // Simulate reload: unmount and remount as the same user.
    unmount();
    renderAppAs('alex.steward', 'policies');

    expect(await screen.findByText(/exclude when facility_code = 'DRAFT01'/i)).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // Attempting to switch screens opens the Unsaved policy changes dialog; Stay keeps edits.
    await user.click(screen.getByRole('link', { name: /approvals/i }));
    const dialog = screen.getByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(dialog).getByRole('button', { name: /^stay$/i }));
    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/exclude when facility_code = 'DRAFT01'/i)).toBeInTheDocument();

    // Attempting to switch policies opens the dialog; Discard changes clears draft and switches.
    const policiesAside = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(policiesAside).getByRole('button', { name: /claims sandbox subset/i }));
    const switchDialog = screen.getByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(switchDialog).getByRole('button', { name: /discard changes/i }));

    expect(
      await screen.findByRole('heading', { name: /claims sandbox subset/i }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('unsaved-changes-badge')).not.toBeInTheDocument();
  });

  it('preserves local draft and renders inline amber conflict banner when a newer version is saved live', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    expect(await screen.findByLabelText(/live sync status: connected/i)).toBeInTheDocument();

    // Steward edits local draft based on v3.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'LOCAL01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(screen.getByText(/exclude when facility_code = 'LOCAL01'/i)).toBeInTheDocument();

    // Another user (casey.admin) saves v4 via API, emitting policy_version_created.
    const adminSession = issueMockSession('casey.admin');
    const policyId = '00000000-0000-4000-8008-000000000001';
    const exportRes = await fetch(`${API_BASE}/policies/${policyId}/export?version=3`, {
      headers: { Authorization: `Bearer ${adminSession.accessToken}` },
    });
    const exported = (await exportRes.json()) as {
      version: { definition: { tables: unknown[] } };
    };
    const createRes = await fetch(`${API_BASE}/policies/${policyId}/versions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminSession.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ definition: exported.version.definition }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; version: number };

    const adminUser = MOCK_USERS.find((u) => u.username === 'casey.admin')!;
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000888',
          seq: 100,
          occurred_at: '2026-12-13T10:00:00Z',
          kind: 'policy_version_created',
          screen: 'policies',
          actor_id: adminUser.id,
          actor_username: adminUser.username,
          actor_role: 'admin',
          resource_kind: 'policy_version',
          resource_id: created.id,
          parent_id: policyId,
          summary: 'casey.admin saved draft Lower-Env Clinical De-ID v4',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    // Conflict banner appears, local edits stay intact, and Compare / Save / Reload work.
    const statusRegion = screen.getByTestId('policy-status-region');
    expect(statusRegion).toHaveAttribute('role', 'status');
    expect(statusRegion).toHaveAttribute('aria-live', 'polite');
    expect(statusRegion).toHaveAttribute('aria-atomic', 'true');
    expect(statusRegion).toBeEmptyDOMElement();

    const banner = await screen.findByTestId('policy-conflict-banner');
    const conflictAlert = within(banner).getByRole('alert');
    expect(conflictAlert).toHaveTextContent(/newer version v4 is available/i);
    expect(within(conflictAlert).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText(/exclude when facility_code = 'LOCAL01'/i)).toBeInTheDocument();

    const compareBtn = within(banner).getByRole('button', { name: /compare changes/i });
    expect(compareBtn).toHaveAttribute('aria-expanded', 'false');
    expect(compareBtn).not.toHaveAttribute('aria-controls');

    await user.click(compareBtn);
    const diff = screen.getByTestId('policy-conflict-diff');
    expect(diff.id).toBeTruthy();
    expect(within(banner).getByRole('button', { name: /hide comparison/i })).toHaveAttribute(
      'aria-controls',
      diff.id,
    );
    expect(diff).toHaveTextContent(/exclude when facility_code = 'LOCAL01'/i);
    expect(within(diff).getByRole('table', { name: 'Policy conflict diff' })).toBeInTheDocument();

    // Save my edits as v5 resolves conflict, reuses the persistent status node, and clears unsaved badge.
    await user.click(within(banner).getByRole('button', { name: /save my edits as v5/i }));
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/saved as draft v5/i);
    });
    expect(screen.getByTestId('policy-status-region')).toBe(statusRegion);
    expect(screen.queryByTestId('policy-conflict-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('unsaved-changes-badge')).not.toBeInTheDocument();
  });

  it('guards switching to a newly created policy when the current policy has unsaved edits', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'CREATEGUARD01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // Create a new policy while the current policy has an active unsaved draft.
    await user.click(screen.getByRole('button', { name: /new policy/i }));
    const form = screen.getByRole('form', { name: /create policy/i });
    await within(form).findByRole('option', { name: 'claims-postgres' });
    await user.type(within(form).getByLabelText(/^name$/i), 'Guarded New Policy');
    await user.click(within(form).getByRole('button', { name: /^create policy$/i }));

    // Guard modal opens instead of silently abandoning the active draft.
    const dialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(dialog).getByRole('button', { name: /^stay$/i }));
    expect(screen.getByText(/exclude when facility_code = 'CREATEGUARD01'/i)).toBeInTheDocument();

    // The newly created policy is available in the sidebar list and switching discards on confirmation.
    const policiesAside = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(policiesAside).getByRole('button', { name: /guarded new policy/i }));
    const confirmDialog = screen.getByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(confirmDialog).getByRole('button', { name: /discard changes/i }));
    expect(await screen.findByRole('heading', { name: 'Guarded New Policy' })).toBeInTheDocument();
  });

  it('exposes aria-expanded/aria-controls and restores focus to New Policy on Escape and form submit', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    const newPolicyBtn = await screen.findByRole('button', { name: /new policy/i });
    expect(newPolicyBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPolicyBtn).not.toHaveAttribute('aria-controls');

    await user.click(newPolicyBtn);
    expect(newPolicyBtn).toHaveAttribute('aria-expanded', 'true');
    const newPolicyPanelId = newPolicyBtn.getAttribute('aria-controls');
    expect(newPolicyPanelId).toBeTruthy();
    expect(document.getElementById(newPolicyPanelId!)).not.toBeNull();
    const form = screen.getByRole('form', { name: /create policy/i });
    expect(within(form).getByLabelText(/^name$/i)).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(newPolicyBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPolicyBtn).not.toHaveAttribute('aria-controls');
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

  it('defaults newly allowed columns to valid non-drop actions and preserves existing rules on bulk allow', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');

    // In lower-env, last_name is catalog-labeled phi.direct -> allowing it defaults to redact.
    const lastNameCheckbox = await screen.findByRole('checkbox', {
      name: /allow column last_name/i,
    });
    await user.click(lastNameCheckbox);
    expect(screen.getByLabelText('Action for last_name')).toHaveValue('redact');

    // Bulk allow across all visible columns preserves existing rules (mrn stays tokenize) and defaults new ones.
    await user.click(screen.getByRole('checkbox', { name: /select all visible columns/i }));
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    await user.click(within(bulkBar).getByRole('button', { name: /^allow$/i }));

    expect(screen.getByLabelText('Action for mrn')).toHaveValue('tokenize');
    expect(screen.getByRole('button', { name: /configure parameters for mrn/i })).toHaveTextContent(
      /patient-token-key/i,
    );
    expect(screen.getByLabelText('Action for first_name')).toHaveValue('keep');

    // Verify free_text_possible_phi -> redact and secret -> null in lower-env via bulk classification + Apply.
    await user.click(screen.getByRole('checkbox', { name: /allow column intake_notes/i }));
    await user.click(screen.getByRole('checkbox', { name: /allow column org_node/i }));
    await user.click(screen.getByRole('checkbox', { name: /select all visible columns/i }));
    await user.click(screen.getByRole('checkbox', { name: /select column intake_notes/i }));
    await user.selectOptions(
      within(bulkBar).getByLabelText(/bulk classification/i),
      'free_text_possible_phi',
    );
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
    expect(screen.getByLabelText('Action for intake_notes')).toHaveValue('redact');

    await user.click(screen.getByRole('checkbox', { name: /select column intake_notes/i }));
    await user.click(screen.getByRole('checkbox', { name: /select column org_node/i }));
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk classification/i), 'secret');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
    expect(screen.getByLabelText('Action for org_node')).toHaveValue('null');
  });

  it('defaults newly allowed phi.direct columns to keep in prod-analytics', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const policiesAside = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(policiesAside).getByRole('button', { name: /analytics prod export/i }));
    await screen.findByRole('heading', { name: 'Analytics Prod Export' });

    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    const patientsSwitch = await within(tableList).findByRole('switch', {
      name: /include table dbo\.Patients/i,
    });
    if (patientsSwitch.getAttribute('aria-checked') !== 'true') {
      await user.click(patientsSwitch);
    }

    const lastNameCheckbox = await screen.findByRole('checkbox', {
      name: /allow column last_name/i,
    });
    await user.click(lastNameCheckbox);
    expect(screen.getByLabelText('Action for last_name')).toHaveValue('keep');
  });

  it('validates row rules inline, excludes drop overrides and dropped columns, and renders empty overrides', async () => {
    const user = userEvent.setup();
    const stewardSession = issueMockSession('alex.steward');
    const policyId = '00000000-0000-4000-8008-000000000001';
    const exportRes = await fetch(`${API_BASE}/policies/${policyId}/export?version=3`, {
      headers: { Authorization: `Bearer ${stewardSession.accessToken}` },
    });
    const exportBody = (await exportRes.json()) as {
      version: {
        definition: {
          tables: Array<{
            schema_name: string;
            table_name: string;
            rows: Array<{ when?: string; column_overrides: Record<string, string> }>;
          }>;
        };
      };
    };
    const patients = exportBody.version.definition.tables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
    );
    if (patients) {
      patients.rows = [{ when: "flag = 'legacy'", column_overrides: {} }];
    }
    server.use(http.get(`${API_BASE}/policies/:id/export`, () => HttpResponse.json(exportBody)));

    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });

    // Saved `when` rule with empty column_overrides renders `(no column overrides)`.
    expect(
      within(rowRulesSection).getByText(/when flag = 'legacy': \(no column overrides\)/i),
    ).toBeInTheDocument();

    // Blank expression shows inline alert, cleared when typing.
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(within(rowRulesSection).getByRole('alert')).toHaveTextContent(
      /enter a row rule expression/i,
    );

    const exprInput = within(rowRulesSection).getByLabelText(/row rule expression/i);
    await user.type(exprInput, "region = 'restricted'");
    expect(within(rowRulesSection).queryByRole('alert')).not.toBeInTheDocument();

    // Switching to `when` without selecting an override column shows inline alert.
    await user.selectOptions(within(rowRulesSection).getByLabelText(/row rule kind/i), 'when');
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(within(rowRulesSection).getByRole('alert')).toHaveTextContent(
      /select an allowed column to override/i,
    );

    // Override action select must exclude `drop`.
    const overrideAction = within(rowRulesSection).getByLabelText(/override action/i);
    expect(within(overrideAction).queryByRole('option', { name: 'drop' })).not.toBeInTheDocument();

    // Selecting an override column clears the alert.
    const overrideColumn = within(rowRulesSection).getByLabelText(/override column/i);
    await user.selectOptions(overrideColumn, 'zip_code');
    expect(within(rowRulesSection).queryByRole('alert')).not.toBeInTheDocument();
    expect(overrideColumn).toHaveValue('zip_code');

    // Dropping the selected override column excludes it from override options and resets ruleColumn.
    await user.selectOptions(screen.getByLabelText('Action for zip_code'), 'drop');
    expect(overrideColumn).toHaveValue('');
    expect(
      within(overrideColumn).queryByRole('option', { name: 'zip_code' }),
    ).not.toBeInTheDocument();

    // Unchecking a selected override column also resets ruleColumn.
    await user.selectOptions(overrideColumn, 'mrn');
    expect(overrideColumn).toHaveValue('mrn');
    await user.click(screen.getByRole('checkbox', { name: /allow column mrn/i }));
    expect(overrideColumn).toHaveValue('');
    expect(within(overrideColumn).queryByRole('option', { name: 'mrn' })).not.toBeInTheDocument();
  });

  it('opens Column Preview drawer, reflects action/key edits on reopen, surfaces warnings, and falls back to synthetic inputs', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const previewMrnButton = await screen.findByRole('button', { name: /^preview mrn$/i });
    await user.click(previewMrnButton);

    const drawer = await screen.findByRole('dialog', { name: /column preview/i });
    expect(within(drawer).getByTestId('column-preview-target')).toHaveTextContent(
      'dbo.Patients.mrn',
    );
    expect(within(drawer).getByTestId('column-preview-badge')).toHaveTextContent(
      'tokenize · phi.direct',
    );

    // Wait for debounced preview response with masked catalog samples.
    expect(await within(drawer).findByText('MRN-****-4821')).toBeInTheDocument();
    expect(within(drawer).getByTestId('column-preview-info')).toHaveTextContent(
      /masked catalog samples/i,
    );
    expect(within(drawer).getByTestId('column-preview-info')).toHaveTextContent(
      /raw phi is never exposed/i,
    );
    const firstTokenCell = within(drawer)
      .getByTestId('column-preview-table')
      .querySelector('tbody tr:first-child td:last-child');
    const initialToken = firstTokenCell?.textContent ?? '';
    expect(initialToken).toMatch(/^tok_[0-9a-f]{12}$/);

    // Steward does not have samples:unmask, so audited unmasked preview is not shown.
    expect(
      within(drawer).queryByRole('region', { name: /audited unmasked preview/i }),
    ).not.toBeInTheDocument();

    // Close modal drawer before changing Action to `keep` on phi.direct in lower-env, then reopen to verify warnings.
    await user.click(within(drawer).getByRole('button', { name: /close column preview/i }));
    expect(screen.queryByRole('dialog', { name: /column preview/i })).not.toBeInTheDocument();
    // Temporarily classify as public to choose `keep`, then switch back to phi.direct to test preview warnings.
    await user.selectOptions(screen.getByLabelText('Classification for mrn'), 'public');
    await user.selectOptions(screen.getByLabelText('Action for mrn'), 'keep');
    await user.selectOptions(screen.getByLabelText('Classification for mrn'), 'phi.direct');
    await user.click(previewMrnButton);
    const warningsDrawer = await screen.findByRole('dialog', { name: /column preview/i });
    const warningsBox = await within(warningsDrawer).findByTestId('column-preview-warnings');
    expect(warningsBox).toHaveTextContent(/cannot use action `keep` in lower-env/i);
    expect(
      within(warningsDrawer)
        .getByTestId('column-preview-table')
        .querySelector('tbody tr:first-child td:last-child'),
    ).toHaveTextContent('MRN-****-4821');

    // Close modal drawer, switch back to tokenize, and edit Key name in Transform & Preset drawer to verify updated live preview.
    await user.click(within(warningsDrawer).getByRole('button', { name: /close column preview/i }));
    await user.selectOptions(screen.getByLabelText('Action for mrn'), 'tokenize');
    await user.click(screen.getByRole('button', { name: /configure parameters for mrn/i }));
    const paramDrawer = screen.getByRole('dialog', { name: /transform & preset/i });
    const keyInput = within(paramDrawer).getByLabelText(/^key name$/i);
    await user.clear(keyInput);
    await user.type(keyInput, 'alternate-mrn-key');
    await waitFor(() => {
      const previewCard = within(paramDrawer).getByTestId('transform-preset-live-preview');
      expect(previewCard).toHaveTextContent(/tok_[0-9a-f]{12}/);
      expect(previewCard.textContent).not.toContain(initialToken);
    });

    // Open date_of_birth (no cached samples) to verify deterministic synthetic fallback.
    await user.click(screen.getByRole('button', { name: /^preview date_of_birth$/i }));
    const dobDrawer = await screen.findByRole('dialog', { name: /column preview/i });
    expect(await within(dobDrawer).findByText('Synthetic Input')).toBeInTheDocument();
    expect(within(dobDrawer).getByTestId('column-preview-info')).toHaveTextContent(
      /no cached samples for this column/i,
    );

    // Close drawer via Close button.
    await user.click(within(dobDrawer).getByRole('button', { name: /close column preview/i }));
    expect(screen.queryByRole('dialog', { name: /column preview/i })).not.toBeInTheDocument();
  });

  it('allows approvers to run audited unmasked previews with a mandatory reason and hides preview from viewers', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAppAs('morgan.approver', 'policies');

    await screen.findByText('v3');
    await user.click(await screen.findByRole('button', { name: /^preview mrn$/i }));
    const drawer = await screen.findByRole('dialog', { name: /column preview/i });
    expect(await within(drawer).findByText('MRN-****-4821')).toBeInTheDocument();

    const unmaskSection = within(drawer).getByRole('region', { name: /audited unmasked preview/i });
    await user.click(within(unmaskSection).getByRole('button', { name: /preview unmasked/i }));

    // Blank reason shows validation alert.
    await user.click(within(unmaskSection).getByRole('button', { name: /run audited preview/i }));
    expect(within(unmaskSection).getByRole('alert')).toHaveTextContent(/enter a business reason/i);

    // Valid reason runs audited unmasked preview and displays audit entry ID.
    await user.type(
      within(unmaskSection).getByLabelText(/business reason/i),
      'Approver verification of MRN tokenization format',
    );
    await user.click(within(unmaskSection).getByRole('button', { name: /run audited preview/i }));

    expect(await within(drawer).findByText('Unmasked Input')).toBeInTheDocument();
    expect(within(drawer).getByText('MRN-8820-4821')).toBeInTheDocument();
    expect(within(drawer).getByTestId('column-preview-info')).toHaveTextContent(/audit /i);

    // Returning to masked samples switches back cleanly.
    await user.click(within(unmaskSection).getByRole('button', { name: /use masked samples/i }));
    expect(await within(drawer).findByText('Masked Input')).toBeInTheDocument();
    unmount();

    // Viewer lacks policies:author / policies:approve and does not see preview triggers.
    renderAppAs('pat.viewer', 'policies');
    await screen.findByText('v3');
    expect(screen.queryByRole('button', { name: /^preview mrn$/i })).not.toBeInTheDocument();
  });

  it('traps modal drawer focus, dismisses unmask form before closing on Escape, and clears stale samples on error', async () => {
    const user = userEvent.setup();
    renderAppAs('morgan.approver', 'policies');

    await screen.findByText('v3');
    const previewMrnButton = await screen.findByRole('button', { name: /^preview mrn$/i });
    await user.click(previewMrnButton);

    const drawer = await screen.findByRole('dialog', { name: /column preview/i });
    expect(drawer).toHaveAttribute('aria-modal', 'true');
    const closeButton = within(drawer).getByRole('button', { name: /close column preview/i });
    expect(closeButton).toHaveFocus();
    expect(await within(drawer).findByText('MRN-****-4821')).toBeInTheDocument();

    // Tab and Shift+Tab wrap inside the modal drawer without escaping to background controls.
    const bodyRegion = within(drawer).getByRole('region', { name: /column preview/i });
    const unmaskSection = within(drawer).getByRole('region', { name: /audited unmasked preview/i });
    const unmaskToggle = within(unmaskSection).getByRole('button', { name: /preview unmasked/i });
    await user.tab();
    expect(bodyRegion).toHaveFocus();
    await user.tab();
    expect(unmaskToggle).toHaveFocus();
    await user.tab();
    expect(closeButton).toHaveFocus();
    await user.tab({ shift: true });
    expect(unmaskToggle).toHaveFocus();

    // Open inline unmask form, press Escape -> form dismisses, focus returns to toggle, drawer stays open.
    await user.click(unmaskToggle);
    expect(within(unmaskSection).getByLabelText(/business reason/i)).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(within(unmaskSection).queryByLabelText(/business reason/i)).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /column preview/i })).toBeInTheDocument();
    expect(unmaskToggle).toHaveFocus();

    // Second Escape closes drawer and restores focus to the Preview mrn button.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /column preview/i })).not.toBeInTheDocument();
    expect(previewMrnButton).toHaveFocus();

    // Reopen drawer, wait for data, then simulate a server error on next edit -> stale data is cleared.
    await user.click(previewMrnButton);
    const reopened = await screen.findByRole('dialog', { name: /column preview/i });
    expect(await within(reopened).findByTestId('column-preview-table')).toBeInTheDocument();

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () =>
        HttpResponse.json(
          { error: { code: 'internal_error', message: 'preview backend unavailable' } },
          { status: 500 },
        ),
      ),
    );
    const reopenedUnmask = within(reopened).getByRole('region', {
      name: /audited unmasked preview/i,
    });
    await user.click(within(reopenedUnmask).getByRole('button', { name: /preview unmasked/i }));
    await user.type(
      within(reopenedUnmask).getByLabelText(/business reason/i),
      'Triggering error state check',
    );
    await user.click(within(reopenedUnmask).getByRole('button', { name: /run audited preview/i }));
    expect(await within(reopened).findByTestId('column-preview-error')).toHaveTextContent(
      /preview backend unavailable/i,
    );
    expect(within(reopened).queryByTestId('column-preview-table')).not.toBeInTheDocument();
  });

  it('shows retryable error state when policy version fails to load and Submitting… while submitting for approval', async () => {
    const user = userEvent.setup();
    let failVersion = true;
    server.use(
      http.get(`${API_BASE}/policies/:id/export`, () => {
        if (failVersion) {
          return HttpResponse.json(
            { error: { code: 'forbidden', message: 'Policy version service offline' } },
            { status: 403 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'policies');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/unable to load policy version/i);
    expect(alert).toHaveTextContent(/policy version service offline/i);
    expect(screen.queryByText(/no policies yet/i)).not.toBeInTheDocument();

    failVersion = false;
    server.resetHandlers();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('v3')).toBeInTheDocument();

    // Switch to Analytics Prod Export (draft v1) and verify Submitting… pending state.
    let resolveSubmit!: () => void;
    server.use(
      http.post(`${API_BASE}/policies/:id/versions/:version/submit`, async () => {
        await new Promise<void>((r) => {
          resolveSubmit = r;
        });
        return HttpResponse.json({
          id: '00000000-0000-4000-8009-000000000099',
          policy_id: '00000000-0000-4000-8008-000000000002',
          version: 1,
          status: 'in_review',
          spec: { version: 1, mode: 'prod-analytics', default_action: 'drop', tables: {} },
          created_by: '00000000-0000-4000-8001-000000000002',
          created_at: '2026-12-01T00:00:00Z',
        });
      }),
    );

    const policiesAside = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(policiesAside).getByRole('button', { name: /analytics prod export/i }));
    const submitBtn = await screen.findByRole('button', { name: /submit v1 for approval/i });
    await user.click(submitBtn);
    const confirmDialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v1/i,
    });
    await user.click(within(confirmDialog).getByRole('button', { name: /confirm & submit v1/i }));

    const submittingBtn = await within(confirmDialog).findByRole('button', {
      name: /submitting…/i,
    });
    expect(submittingBtn).not.toBeDisabled();
    expect(submittingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(submittingBtn).toHaveAttribute('aria-busy', 'true');

    resolveSubmit();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /submitting…/i })).not.toBeInTheDocument(),
    );
  });

  it('uses 2xl split with min-w-0 containers and responsive Parameters pill so allow-list fits at 1280px', async () => {
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    expect(tableList).toHaveClass('2xl:col-span-4', 'min-w-0');
    expect(tableList.parentElement).toHaveClass('2xl:grid-cols-12');
    expect(tableList.parentElement).not.toHaveClass('xl:grid-cols-12');

    const paramPill = screen.getByRole('button', { name: /configure parameters for mrn/i });
    expect(paramPill).toHaveClass('max-w-full', 'truncate');
  });

  it('exports policy JSON (clean and with unsaved draft edits merged) and announces completion', async () => {
    const user = userEvent.setup();
    const downloadedBlobs: Blob[] = [];
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      if (obj instanceof Blob) downloadedBlobs.push(obj);
      return `blob:mock-policy-${downloadedBlobs.length}`;
    });
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');

      // Export clean v3 bundle.
      await user.click(screen.getByRole('button', { name: /^export json$/i }));
      expect(downloadedBlobs).toHaveLength(1);
      const cleanExport = JSON.parse(await downloadedBlobs[0]!.text()) as PolicyExport;
      expect(cleanExport.export_version).toBe('1');
      expect(cleanExport.policy.name).toBe('Lower-Env Clinical De-ID');
      expect(cleanExport.version.version).toBe(3);
      expect(
        cleanExport.version.definition.tables.some(
          (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
        ),
      ).toBe(true);
      expect(
        await within(screen.getByRole('main')).findByText(
          /exported lower-env-clinical-de-id-v3\.json\./i,
        ),
      ).toHaveAttribute('role', 'status');

      // Make an unsaved edit and export again — dirty draft must be merged into version.definition.
      const entityType = screen.getByLabelText(/entity type/i);
      await user.clear(entityType);
      await user.type(entityType, 'clinical_member');

      await user.click(screen.getByRole('button', { name: /^export json$/i }));
      expect(downloadedBlobs).toHaveLength(2);
      const dirtyExport = JSON.parse(await downloadedBlobs[1]!.text()) as PolicyExport;
      const patientsTable = dirtyExport.version.definition.tables.find(
        (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
      );
      expect(patientsTable?.entity_type).toBe('clinical_member');
      expect(
        await within(screen.getByRole('main')).findByText(
          /exported lower-env-clinical-de-id-v3-draft\.json \(including unsaved draft changes\)\./i,
        ),
      ).toHaveAttribute('role', 'status');
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('imports PolicyExport and PolicyDefinition JSON into unsaved draft, preserves draft on error, and resets file input', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const fileInput = screen.getByTestId<HTMLInputElement>('policy-import-input');

    // 1. Import a standalone PolicyDefinition JSON file.
    const definitionPayload = {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          entity_type: 'imported_patient',
          entity_key_column: 'patient_id',
          columns: [
            {
              column: 'patient_id',
              classification: 'public',
              action: 'tokenize',
              key_name: 'patient-token-key',
            },
          ],
          rows: [],
        },
      ],
    };
    const definitionFile = new File([JSON.stringify(definitionPayload)], 'patients-def.json', {
      type: 'application/json',
    });
    await user.upload(fileInput, definitionFile);

    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('imported_patient');
    expect(
      await within(screen.getByRole('main')).findByText(
        /imported 1 table from patients-def\.json as an unsaved draft/i,
      ),
    ).toHaveAttribute('role', 'status');
    // Input value is reset so re-importing the same file triggers onChange.
    expect(fileInput.value).toBe('');

    // 2. Attempt to import an invalid JSON file — error is announced and existing draft is preserved.
    const invalidFile = new File(['{ broken json'], 'broken.json', {
      type: 'application/json',
    });
    await user.upload(fileInput, invalidFile);

    expect(await screen.findByTestId('policy-status-alert')).toHaveTextContent(
      /invalid json file/i,
    );
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('imported_patient');
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(fileInput.value).toBe('');

    // 3. Import a PolicyExport bundle and save it as draft v4.
    const exportBundle = {
      export_version: '1',
      version: {
        definition: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              entity_type: 'bundle_patient',
              entity_key_column: 'patient_id',
              columns: [
                {
                  column: 'patient_id',
                  classification: 'public',
                  action: 'tokenize',
                  key_name: 'patient-token-key',
                },
              ],
              rows: [],
            },
          ],
        },
      },
    };
    const bundleFile = new File([JSON.stringify(exportBundle)], 'bundle.json', {
      type: 'application/json',
    });
    await user.upload(fileInput, bundleFile);

    expect(screen.getByLabelText(/entity type/i)).toHaveValue('bundle_patient');
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await within(screen.getByRole('main')).findByText(/saved as draft v4/i)).toHaveAttribute(
      'role',
      'status',
    );
  });

  it('keeps Export JSON enabled and Import JSON disabled for users without policies:author', async () => {
    renderAppAs('pat.viewer', 'policies');
    await screen.findByText('v3');

    expect(screen.getByRole('button', { name: /^export json$/i })).toBeEnabled();
    const importBtn = screen.getByRole('button', { name: /import json/i });
    expect(importBtn).toHaveAttribute('aria-disabled', 'true');
    expect(importBtn).toHaveAccessibleDescription(
      'Importing policy JSON requires the Data Steward or Admin role.',
    );
    expect(screen.queryByRole('button', { name: /edit details/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^clone$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^archive$/i })).not.toBeInTheDocument();

    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    expect(within(sidebar).getByRole('note')).toHaveTextContent(/read-only policy view/i);

    const newPolicyBtn = within(sidebar).getByRole('button', { name: /new policy/i });
    expect(newPolicyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(newPolicyBtn).not.toHaveAttribute('title');
    expect(newPolicyBtn).toHaveAccessibleDescription(
      'Creating policies requires the Data Steward or Admin role.',
    );

    const submitBtn = screen.getByRole('button', { name: /submit v3 for approval/i });
    expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
    expect(submitBtn).toHaveAccessibleDescription(
      'Submitting policy versions for approval requires the Data Steward or Admin role.',
    );
    expect(screen.getByTestId('policy-workflow-helper')).toHaveTextContent(
      /editing requires the data steward or admin role\./i,
    );
  });

  it('shows prioritized inline helper text for non-draft and dirty states and clears it once a draft is saved', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    // Initial latest version v3 is in_review -> non-draft helper text shown.
    await screen.findByText('v3');
    expect(screen.getByTestId('policy-workflow-helper')).toHaveTextContent(
      /only draft versions can be submitted for approval\./i,
    );
    const submitV3 = screen.getByRole('button', { name: /submit v3 for approval/i });
    expect(submitV3).toHaveAttribute('aria-disabled', 'true');
    expect(submitV3).toHaveAccessibleDescription(
      'Only draft versions can be submitted for approval.',
    );

    // Edit entity type -> unsaved edits take priority over non-draft state.
    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_v4');

    expect(screen.getByTestId('policy-workflow-helper')).toHaveTextContent(
      /save or discard draft changes before submitting for approval\./i,
    );
    expect(submitV3).toHaveAttribute('aria-disabled', 'true');
    expect(submitV3).toHaveAccessibleDescription(
      'Save or discard draft changes before submitting for approval.',
    );

    // Save draft v4 -> Submit v4 enables and inline helper text clears.
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    const submitV4 = await screen.findByRole('button', { name: /submit v4 for approval/i });
    await waitFor(() => expect(submitV4).toBeEnabled());
    expect(screen.queryByTestId('policy-workflow-helper')).not.toBeInTheDocument();
  });

  it('browses version history, filters by state, inspects diff without overwriting unsaved edits, and restores an older version as a draft', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    // Make an unsaved edit first to verify browsing history does not overwrite it until Restore is clicked.
    const entityType = await screen.findByLabelText(/entity type/i);
    await user.clear(entityType);
    await user.type(entityType, 'unsaved_local_entity');
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // Open Version History drawer.
    await user.click(screen.getByRole('button', { name: /version history/i }));
    const drawer = await screen.findByRole('dialog', { name: /version history/i });

    // All 3 versions appear in the list.
    expect(await within(drawer).findByTestId('version-history-item-v3')).toBeInTheDocument();
    expect(within(drawer).getByTestId('version-history-item-v2')).toBeInTheDocument();
    expect(within(drawer).getByTestId('version-history-item-v1')).toBeInTheDocument();

    // Default selection is the active approved baseline (v2) showing Diff v2 -> v3 (Latest).
    expect(within(drawer).getByText(/diff v2 → v3 \(latest\)/i)).toBeInTheDocument();
    expect(await within(drawer).findByTestId('version-history-diff-table')).toBeInTheDocument();

    // Filter by Approved -> only v2 remains.
    await user.click(within(drawer).getByRole('button', { name: /^approved$/i }));
    expect(within(drawer).getByTestId('version-history-item-v2')).toBeInTheDocument();
    expect(within(drawer).queryByTestId('version-history-item-v3')).not.toBeInTheDocument();
    expect(within(drawer).queryByTestId('version-history-item-v1')).not.toBeInTheDocument();

    // Switch back to All and select v1.
    await user.click(within(drawer).getByRole('button', { name: /^all$/i }));
    await user.click(within(drawer).getByTestId('version-history-item-v1'));
    expect(within(drawer).getByText(/diff v1 → v3 \(latest\)/i)).toBeInTheDocument();

    // Closing drawer without restoring preserves the unsaved edit.
    await user.click(within(drawer).getByRole('button', { name: /close version history/i }));
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('unsaved_local_entity');

    // Reopen drawer, select v2, and click Restore v2 as draft.
    await user.click(screen.getByRole('button', { name: /version history/i }));
    const reopened = await screen.findByRole('dialog', { name: /version history/i });
    await within(reopened).findByTestId('version-history-item-v2');
    await user.click(within(reopened).getByRole('button', { name: /restore v2 as draft/i }));

    // Restoring loads v2 into unsaved draft state and lets steward save as v4.
    expect(screen.queryByRole('dialog', { name: /version history/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('patient');

    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await within(screen.getByRole('main')).findByText(/saved as draft v4/i)).toHaveAttribute(
      'role',
      'status',
    );
  });

  it('allows read-only viewers to inspect version history and diffs without restore controls', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'policies');
    await screen.findByText('v3');

    await user.click(screen.getByRole('button', { name: /version history/i }));
    const drawer = await screen.findByRole('dialog', { name: /version history/i });
    expect(await within(drawer).findByTestId('version-history-item-v2')).toBeInTheDocument();
    expect(within(drawer).getByText(/diff v2 → v3 \(latest\)/i)).toBeInTheDocument();
    expect(within(drawer).queryByRole('button', { name: /restore/i })).not.toBeInTheDocument();
    expect(
      within(drawer).getByText(/restoring a version requires the data steward or admin role/i),
    ).toBeInTheDocument();
  });

  it('opens a pre-submit diff dialog against the last approved version before submitting a draft', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    // Save a new draft v4 with an entity type change so Submit v4 for Approval is enabled.
    const entityType = await screen.findByLabelText(/entity type/i);
    await user.clear(entityType);
    await user.type(entityType, 'clinical_patient');
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await within(screen.getByRole('main')).findByText(/saved as draft v4/i)).toHaveAttribute(
      'role',
      'status',
    );

    // Click Submit v4 for Approval -> opens pre-submit diff dialog comparing against v2 (Last approved).
    await user.click(await screen.findByRole('button', { name: /submit v4 for approval/i }));
    const dialog = await screen.findByRole('dialog', {
      name: /review changes before submitting v4/i,
    });
    expect(
      within(dialog).getByText(/comparing v4 against v2 \(last approved\)/i),
    ).toBeInTheDocument();
    expect(await within(dialog).findByTestId('pre-submit-diff-table')).toBeInTheDocument();

    // Confirm submission inside the dialog.
    await user.click(within(dialog).getByRole('button', { name: /confirm & submit v4/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /review changes before submitting v4/i }),
      ).not.toBeInTheDocument();
    });
    expect(
      await within(screen.getByRole('main')).findByText(/v4 submitted for approval/i),
    ).toHaveAttribute('role', 'status');
  });

  it('switches to a historical version in read-only mode while preserving unsaved local edits and returning to latest', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');

    // Make an unsaved local edit on latest v3.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'KEEP_DRAFT'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(screen.getByText(/exclude when facility_code = 'KEEP_DRAFT'/i)).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // Select historical approved v2 in the version selector.
    const versionSelect = await screen.findByLabelText(/policy version/i);
    await user.selectOptions(versionSelect, '2');

    // Historical notice banner and recorded approval decision banner appear.
    const historyBanner = await screen.findByTestId('historical-version-banner');
    expect(historyBanner).toHaveTextContent(/viewing historical version v2 in read-only mode/i);
    expect(historyBanner).toHaveTextContent(/your unsaved local edits on v3 are preserved/i);

    const decisionBanner = await screen.findByTestId('policy-decision-banner');
    expect(decisionBanner).toHaveTextContent(/approved/i);
    expect(decisionBanner).toHaveTextContent(/Morgan Patel/i);
    expect(decisionBanner).toHaveTextContent(
      /Verified tokenization keys and date-shift entity binding\./i,
    );
    expect(decisionBanner).toHaveTextContent(/2026-11-19 08:00:00 UTC/i);

    // Save/submit/import actions are hidden and editing controls are disabled in read-only mode.
    expect(screen.queryByRole('button', { name: /save as v4/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /submit v3 for approval/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /import json/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toBeDisabled();

    // Return to latest restores editing and the unsaved local draft.
    await user.click(
      within(historyBanner).getByRole('button', { name: /return to latest \(v3\)/i }),
    );
    expect(screen.queryByTestId('historical-version-banner')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save as v4 \(draft\)/i })).toBeEnabled();
    expect(screen.getByText(/exclude when facility_code = 'KEEP_DRAFT'/i)).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
  });

  it('displays an inline rejection banner with reviewer, comment, and timestamp above the table list', async () => {
    const stewardSession = issueMockSession('alex.steward');
    const policyId = '00000000-0000-4000-8008-000000000001';
    const exportRes = await fetch(`${API_BASE}/policies/${policyId}/export?version=3`, {
      headers: { Authorization: `Bearer ${stewardSession.accessToken}` },
    });
    const exportBody = (await exportRes.json()) as PolicyExport;
    exportBody.version.state = 'rejected';
    exportBody.approvals = [
      {
        id: '00000000-0000-4000-800a-000000000099',
        policy_version_id: exportBody.version.id,
        approver_id: '00000000-0000-4000-8001-000000000003',
        approver_display_name: 'Morgan Patel',
        approver_username: 'morgan.approver',
        decision: 'rejected',
        comment: 'Mask zip_code before resubmitting.',
        created_at: '2026-12-04T15:30:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/policies/:id/export`, ({ params }) => {
        if (params.id === policyId) {
          return HttpResponse.json(exportBody);
        }
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'policies');

    const banner = await screen.findByTestId('policy-decision-banner');
    expect(banner).toHaveTextContent(/rejected/i);
    expect(banner).toHaveTextContent(/Morgan Patel/i);
    expect(banner).toHaveTextContent(/Mask zip_code before resubmitting\./i);
    expect(banner).toHaveTextContent(/2026-12-04 15:30:00 UTC/i);
  });

  it('displays Former user in decision banners when approver profile fields are absent and formats policy metadata labels', async () => {
    const stewardSession = issueMockSession('alex.steward');
    const policyId = '00000000-0000-4000-8008-000000000001';
    const deletedApproverId = '00000000-0000-4000-8001-000000000099';
    const exportRes = await fetch(`${API_BASE}/policies/${policyId}/export?version=3`, {
      headers: { Authorization: `Bearer ${stewardSession.accessToken}` },
    });
    const exportBody = (await exportRes.json()) as PolicyExport;
    exportBody.approvals = [
      {
        id: '00000000-0000-4000-800a-000000000098',
        policy_version_id: exportBody.version.id,
        approver_id: deletedApproverId,
        approver_display_name: null,
        approver_username: null,
        decision: 'approved',
        comment: 'Verified column masking rules for staging.',
        created_at: '2026-12-04T15:30:00Z',
      },
    ];

    server.use(
      http.get(`${API_BASE}/policies/:id/export`, ({ params }) => {
        if (params.id === policyId) {
          return HttpResponse.json(exportBody);
        }
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'policies');

    const banner = await screen.findByTestId('policy-decision-banner');
    expect(banner).toHaveTextContent(/Former user/);
    expect(banner).not.toHaveTextContent(deletedApproverId);

    // Sidebar and header render plain-language environment and target mode labels.
    expect(screen.getAllByText(/Lower environment/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Raw target/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Production analytics/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Lakehouse/).length).toBeGreaterThan(0);

    // Version picker displays formatted PolicyVersionState labels matching PolicyStateBadge.
    const versionSelect = await screen.findByLabelText(/policy version/i);
    expect(versionSelect).toHaveTextContent(/v3 · In Review \(latest\)/);
    expect(versionSelect).toHaveTextContent(/v2 · Approved/);
  });

  it('expands the approved-baseline comparison panel and labels Initial version when no approved version exists', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');

    // Open comparison panel against approved v2.
    const compareBtn = await screen.findByRole('button', { name: /compare vs approved v2/i });
    expect(compareBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(compareBtn);
    expect(compareBtn).toHaveAttribute('aria-expanded', 'true');

    const diffPanel = screen.getByTestId('policy-baseline-diff');
    expect(diffPanel).toHaveTextContent(/diff approved v2 -> v3/i);
    expect(await within(diffPanel).findByText(/column zip_code/i)).toBeInTheDocument();

    // Switch to Analytics Prod Export (v1 draft, no approved version) -> Initial version baseline.
    const policiesAside = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(policiesAside).getByRole('button', { name: /analytics prod export/i }));
    await screen.findByRole('heading', { name: 'Analytics Prod Export' });

    const initialCompareBtn = await screen.findByRole('button', {
      name: /compare vs initial version/i,
    });
    await user.click(initialCompareBtn);
    const initialDiffPanel = screen.getByTestId('policy-baseline-diff');
    expect(initialDiffPanel).toHaveTextContent(/initial version/i);
    expect(initialDiffPanel).toHaveTextContent(/Added/);
  });

  it('restores discarded drafts and deleted row rules via the 10-second inline undo banner and clears on dismiss or new edit', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });

    // 1. Add a draft row rule, then discard draft -> undo restores exact draft in UI and sessionStorage.
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'UNDO01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(screen.getByText(/exclude when facility_code = 'UNDO01'/i)).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    const userId = '00000000-0000-4000-8001-000000000002';
    const policyId = '00000000-0000-4000-8008-000000000001';
    await waitFor(() => {
      expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain('UNDO01');
    });

    await user.click(screen.getByRole('button', { name: /discard draft/i }));
    expect(screen.queryByText(/exclude when facility_code = 'UNDO01'/i)).not.toBeInTheDocument();
    expect(loadPolicyDraft(userId, null, policyId)).toBeNull();

    const discardUndoBanner = screen.getByTestId('policy-undo-banner');
    expect(discardUndoBanner).toHaveTextContent(/unsaved draft discarded/i);
    await user.click(within(discardUndoBanner).getByRole('button', { name: /^undo$/i }));

    expect(screen.getByText(/exclude when facility_code = 'UNDO01'/i)).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain('UNDO01');
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();

    // 2. Delete a row rule -> undo restores the exact row rule.
    await user.click(
      within(rowRulesSection).getByRole('button', {
        name: /delete row rule exclude when facility_code = 'UNDO01'/i,
      }),
    );
    expect(
      within(rowRulesSection).queryByText(/exclude when facility_code = 'UNDO01'/i),
    ).not.toBeInTheDocument();
    const rowRuleUndoBanner = screen.getByTestId('policy-undo-banner');
    expect(rowRuleUndoBanner).toHaveTextContent(/removed row rule/i);

    await user.click(within(rowRuleUndoBanner).getByRole('button', { name: /^undo$/i }));
    expect(
      within(rowRulesSection).getByText(/exclude when facility_code = 'UNDO01'/i),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();

    // 3. Dismiss clears the undo banner.
    await user.click(
      within(rowRulesSection).getByRole('button', {
        name: /delete row rule exclude when facility_code = 'UNDO01'/i,
      }),
    );
    const dismissBanner = screen.getByTestId('policy-undo-banner');
    await user.click(within(dismissBanner).getByRole('button', { name: /^dismiss$/i }));
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();

    // 4. Making a new edit clears any pending undo banner.
    await user.click(screen.getByRole('button', { name: /discard draft/i }));
    expect(screen.getByTestId('policy-undo-banner')).toBeInTheDocument();
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'NEXT02'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();
  });

  it('expires the inline undo banner automatically after 10 seconds', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'TIMEOUT01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await user.click(screen.getByRole('button', { name: /discard draft/i }));
      expect(screen.getByTestId('policy-undo-banner')).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_100);
      });
      await waitFor(() => {
        expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('clones a policy with rules as draft v1 and selects the new clone', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /^clone$/i }));

    const form = screen.getByRole('form', { name: /clone policy/i });
    const nameInput = within(form).getByLabelText(/^new policy name$/i);
    expect(nameInput).toHaveValue('Lower-Env Clinical De-ID (Copy)');

    await user.clear(nameInput);
    await user.type(nameInput, 'Clinical De-ID Analytics Clone');
    await user.selectOptions(within(form).getByLabelText(/^environment$/i), 'prod-analytics');
    await user.click(within(form).getByRole('button', { name: /^create clone$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Clinical De-ID Analytics Clone' }),
    ).toBeInTheDocument();
    // Lifted confirmation banner stays visible after switching to the newly cloned policy.
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      'Cloned policy "Clinical De-ID Analytics Clone" with draft v1 rules.',
    );
    // Clone starts as draft v1 (not approved) with copied rules.
    expect(await screen.findByText('v1')).toBeInTheDocument();
    expect(screen.getByText(/^draft$/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /submit v1 for approval/i })).toBeEnabled();

    // Clicking another policy in the sidebar clears the screen-level banner.
    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(sidebar).getByRole('button', { name: /lower-env clinical de-id/i }));
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent('');
  });

  it('edits policy metadata inline and hides structural bindings when versions exist', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /edit details/i }));

    const form = screen.getByRole('form', { name: /edit policy details/i });
    // Structural bindings are hidden because v3 exists.
    expect(within(form).queryByLabelText(/^source connection$/i)).not.toBeInTheDocument();
    expect(within(form).queryByLabelText(/^sink$/i)).not.toBeInTheDocument();

    const nameInput = within(form).getByLabelText(/^policy name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Lower-Env Clinical De-ID (Renamed)');
    const descInput = within(form).getByLabelText(/^description$/i);
    await user.clear(descInput);
    await user.type(descInput, 'Updated governance summary');

    await user.click(within(form).getByRole('button', { name: /save details/i }));

    expect(
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID (Renamed)' }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/updated policy "Lower-Env Clinical De-ID \(Renamed\)"/i),
    ).toBeInTheDocument();
    // Re-open Edit details to verify updated description persisted.
    await user.click(screen.getByRole('button', { name: /edit details/i }));
    const reopened = screen.getByRole('form', { name: /edit policy details/i });
    expect(within(reopened).getByLabelText(/^description$/i)).toHaveValue(
      'Updated governance summary',
    );
  });

  it('blocks archiving a bound policy with 409 and allows archiving/restoring an unbound policy', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    // 1. Lower-Env Clinical De-ID is bound to clinical-lowerenv-to-clickhouse -> 409 error.
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const confirmRegion = screen.getByRole('region', { name: /archive policy confirmation/i });
    await user.click(within(confirmRegion).getByRole('button', { name: /confirm archive/i }));

    expect(await within(confirmRegion).findByRole('alert')).toHaveTextContent(
      /clinical-lowerenv-to-clickhouse/i,
    );

    // 2. Switch to Analytics Prod Export (unbound) and archive it.
    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(sidebar).getByRole('button', { name: /analytics prod export/i }));
    await screen.findByRole('heading', { name: 'Analytics Prod Export' });

    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const confirm2 = screen.getByRole('region', { name: /archive policy confirmation/i });
    await user.click(within(confirm2).getByRole('button', { name: /confirm archive/i }));

    await waitFor(() => {
      expect(
        within(sidebar).queryByRole('button', { name: /analytics prod export/i }),
      ).not.toBeInTheDocument();
    });
    // Lifted archive confirmation banner remains visible after switching away from the archived policy.
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      'Archived policy "Analytics Prod Export".',
    );

    // 3. Toggle "Show archived" to reveal Legacy Billing Masking and Analytics Prod Export.
    await user.click(within(sidebar).getByRole('switch', { name: /show archived/i }));
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent('');
    const legacyBtn = await within(sidebar).findByRole('button', {
      name: /legacy billing masking/i,
    });
    expect(legacyBtn).not.toHaveClass('opacity-75');
    expect(legacyBtn).not.toHaveClass('hover:opacity-100');
    expect(legacyBtn).toHaveClass('ring-1', 'ring-inset', 'ring-outline');
    expect(within(legacyBtn).getByText('Archived')).toBeInTheDocument();
    await user.click(legacyBtn);

    expect(
      await screen.findByRole('heading', { name: 'Legacy Billing Masking' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/this policy is archived and read-only/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /import json/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: /save as v2 \(draft\)/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    // 4. Restore Legacy Billing Masking.
    await user.click(screen.getByRole('button', { name: /^restore$/i }));
    expect(
      await screen.findByText(/restored policy "Legacy Billing Masking"/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/this policy is archived and read-only/i)).not.toBeInTheDocument();
  });

  it('renders root and child archived policy sidebar buttons without opacity dimming and keeps them clickable', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // Create a linked child policy under Lower-Env Clinical De-ID, then archive it.
    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    const cloneForm = screen.getByRole('form', { name: /clone policy/i });
    const nameInput = within(cloneForm).getByLabelText(/new policy name/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Clinical Regional Archived Child');
    await user.click(
      within(cloneForm).getByRole('checkbox', { name: /inherit rules from parent/i }),
    );
    await user.click(within(cloneForm).getByRole('button', { name: /^create clone$/i }));

    await screen.findByRole('heading', { name: 'Clinical Regional Archived Child' });
    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const confirmRegion = screen.getByRole('region', { name: /archive policy confirmation/i });
    await user.click(within(confirmRegion).getByRole('button', { name: /confirm archive/i }));

    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    await waitFor(() => {
      expect(
        within(sidebar).queryByRole('button', { name: /clinical regional archived child/i }),
      ).not.toBeInTheDocument();
    });

    // Reveal archived policies and ensure an active policy is selected so both archived buttons are unselected.
    await user.click(within(sidebar).getByRole('switch', { name: /show archived/i }));
    await user.click(within(sidebar).getByRole('button', { name: /^lower-env clinical de-id/i }));
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const rootArchivedBtn = await within(sidebar).findByRole('button', {
      name: /legacy billing masking/i,
    });
    const childList = await within(sidebar).findByRole('list', {
      name: /child policies of lower-env clinical de-id/i,
    });
    const childArchivedBtn = within(childList).getByRole('button', {
      name: /clinical regional archived child/i,
    });

    for (const btn of [rootArchivedBtn, childArchivedBtn]) {
      expect(btn).toBeEnabled();
      expect(btn).toHaveAttribute('aria-pressed', 'false');
      expect(btn).not.toHaveClass('opacity-75');
      expect(btn).not.toHaveClass('hover:opacity-100');
      expect(btn).toHaveClass(
        'bg-slate-50/60',
        'text-slate-600',
        'ring-1',
        'ring-inset',
        'ring-outline',
        'hover:bg-slate-100/70',
      );
      expect(within(btn).getByText('Archived')).toBeInTheDocument();
    }

    // Both archived buttons remain clickable and keep the Archived badge visible when selected.
    await user.click(childArchivedBtn);
    expect(
      await screen.findByRole('heading', { name: 'Clinical Regional Archived Child' }),
    ).toBeInTheDocument();
    expect(childArchivedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(childArchivedBtn).toHaveClass(
      'bg-indigo-50',
      'text-indigo-950',
      'ring-1',
      'ring-primary',
    );
    expect(within(childArchivedBtn).getByText('Archived')).toBeInTheDocument();

    await user.click(rootArchivedBtn);
    expect(
      await screen.findByRole('heading', { name: 'Legacy Billing Masking' }),
    ).toBeInTheDocument();
    expect(rootArchivedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(within(rootArchivedBtn).getByText('Archived')).toBeInTheDocument();
  });

  it('shows drawer unsaved-changes notice and restores prior dirty draft via inline undo after version restore, while clean restore shows no undo banner', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const userId = '00000000-0000-4000-8001-000000000002';
    const policyId = '00000000-0000-4000-8008-000000000001';

    // 1. Clean editor: Version History drawer hides unsaved-changes notice and Restore shows no undo banner.
    await user.click(screen.getByRole('button', { name: /version history/i }));
    const cleanDrawer = await screen.findByRole('dialog', { name: /version history/i });
    await within(cleanDrawer).findByTestId('version-history-item-v2');
    expect(
      within(cleanDrawer).queryByTestId('version-history-unsaved-notice'),
    ).not.toBeInTheDocument();
    await user.click(within(cleanDrawer).getByRole('button', { name: /restore v2 as draft/i }));

    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      /restored v2 as an unsaved draft/i,
    );

    // 2. Dirty editor: edit entity type, reopen drawer -> notice appears in sticky footer.
    const entityType = screen.getByLabelText(/entity type/i);
    await user.clear(entityType);
    await user.type(entityType, 'dirty_restore_entity');
    await waitFor(() => {
      expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain(
        'dirty_restore_entity',
      );
    });

    await user.click(screen.getByRole('button', { name: /version history/i }));
    const dirtyDrawer = await screen.findByRole('dialog', { name: /version history/i });
    await within(dirtyDrawer).findByTestId('version-history-item-v2');
    const notice = within(dirtyDrawer).getByTestId('version-history-unsaved-notice');
    expect(notice).toHaveAttribute('role', 'note');
    expect(notice).toHaveTextContent(/unsaved draft changes exist/i);

    // Restore v2 -> replaces draft and shows inline amber Undo banner.
    await user.click(within(dirtyDrawer).getByRole('button', { name: /restore v2 as draft/i }));
    expect(screen.queryByRole('dialog', { name: /version history/i })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('patient');

    const undoBanner = screen.getByTestId('policy-undo-banner');
    expect(undoBanner).toHaveTextContent(
      /restored v2 as an unsaved draft\. your previous unsaved edits can be restored\./i,
    );

    // Click Undo -> restores exact prior draft in UI and sessionStorage, and announces restoration.
    await user.click(within(undoBanner).getByRole('button', { name: /^undo$/i }));
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('dirty_restore_entity');
    expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain(
      'dirty_restore_entity',
    );
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      /previous unsaved draft restored\./i,
    );
  });

  it('shows inline undo banner when importing policy JSON over a dirty draft and skips it when clean', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const userId = '00000000-0000-4000-8001-000000000002';
    const policyId = '00000000-0000-4000-8008-000000000001';
    const fileInput = screen.getByTestId<HTMLInputElement>('policy-import-input');

    const makeFile = (entityType: string, filename: string) =>
      new File(
        [
          JSON.stringify({
            tables: [
              {
                schema_name: 'dbo',
                table_name: 'Patients',
                entity_type: entityType,
                entity_key_column: 'patient_id',
                columns: [
                  {
                    column: 'patient_id',
                    classification: 'public',
                    action: 'tokenize',
                    key_name: 'patient-token-key',
                  },
                ],
                rows: [],
              },
            ],
          }),
        ],
        filename,
        { type: 'application/json' },
      );

    // 1. Clean import shows no undo banner.
    await user.upload(fileInput, makeFile('clean_imported_entity', 'clean-import.json'));
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('clean_imported_entity');
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();

    // 2. Editor is now dirty; importing another JSON file shows undo banner naming the file.
    await user.upload(fileInput, makeFile('second_imported_entity', 'override-rules.json'));
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('second_imported_entity');
    await waitFor(() => {
      expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain(
        'second_imported_entity',
      );
    });

    const undoBanner = screen.getByTestId('policy-undo-banner');
    expect(undoBanner).toHaveTextContent(
      /imported 1 table from override-rules\.json as an unsaved draft/i,
    );

    // 3. Clicking Undo restores the prior dirty draft in UI and sessionStorage.
    await user.click(within(undoBanner).getByRole('button', { name: /^undo$/i }));
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('clean_imported_entity');
    expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain(
      'clean_imported_entity',
    );
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      /previous unsaved draft restored\./i,
    );
  });

  it('restores local draft and conflict banner when undoing conflict Reload', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    expect(await screen.findByLabelText(/live sync status: connected/i)).toBeInTheDocument();

    const userId = '00000000-0000-4000-8001-000000000002';
    const policyId = '00000000-0000-4000-8008-000000000001';

    // Steward edits local draft based on v3.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'CONFLICT_UNDO'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(screen.getByText(/exclude when facility_code = 'CONFLICT_UNDO'/i)).toBeInTheDocument();

    // Another user saves v4 via API and broadcasts policy_version_created.
    const adminSession = issueMockSession('casey.admin');
    const exportRes = await fetch(`${API_BASE}/policies/${policyId}/export?version=3`, {
      headers: { Authorization: `Bearer ${adminSession.accessToken}` },
    });
    const exported = (await exportRes.json()) as {
      version: { definition: { tables: unknown[] } };
    };
    const createRes = await fetch(`${API_BASE}/policies/${policyId}/versions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminSession.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ definition: exported.version.definition }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; version: number };

    const adminUser = MOCK_USERS.find((u) => u.username === 'casey.admin')!;
    act(() => {
      emitSimulatedRemotePacket({
        event: {
          id: '00000000-0000-4000-8fff-000000000889',
          seq: 101,
          occurred_at: '2026-12-13T10:05:00Z',
          kind: 'policy_version_created',
          screen: 'policies',
          actor_id: adminUser.id,
          actor_username: adminUser.username,
          actor_role: 'admin',
          resource_kind: 'policy_version',
          resource_id: created.id,
          parent_id: policyId,
          summary: 'casey.admin saved draft Lower-Env Clinical De-ID v4',
          affected_user_ids: null,
          severity: 'info',
        },
      });
    });

    const conflictBanner = await screen.findByTestId('policy-conflict-banner');
    await user.click(within(conflictBanner).getByRole('button', { name: /reload v4/i }));

    // Reloading clears the local draft and conflict banner, and shows the inline Undo banner.
    expect(screen.queryByTestId('policy-conflict-banner')).not.toBeInTheDocument();
    expect(
      screen.queryByText(/exclude when facility_code = 'CONFLICT_UNDO'/i),
    ).not.toBeInTheDocument();
    expect(loadPolicyDraft(userId, null, policyId)).toBeNull();

    const undoBanner = screen.getByTestId('policy-undo-banner');
    expect(undoBanner).toHaveTextContent(
      /reloaded v4\. your previous unsaved edits can be restored\./i,
    );

    // Clicking Undo restores the local draft, sessionStorage entry, and conflict banner.
    await user.click(within(undoBanner).getByRole('button', { name: /^undo$/i }));
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();
    expect(screen.getByText(/exclude when facility_code = 'CONFLICT_UNDO'/i)).toBeInTheDocument();
    expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain('CONFLICT_UNDO');
    expect(screen.getByTestId('policy-conflict-banner')).toBeInTheDocument();
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      /previous unsaved draft restored\./i,
    );
  });

  it('keeps whole-policy replacement undo banner visible for 15 seconds before auto-expiring', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const entityType = screen.getByLabelText(/entity type/i);
    await user.clear(entityType);
    await user.type(entityType, 'timer_check_entity');

    await user.click(screen.getByRole('button', { name: /version history/i }));
    const drawer = await screen.findByRole('dialog', { name: /version history/i });
    await within(drawer).findByTestId('version-history-item-v2');

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await user.click(within(drawer).getByRole('button', { name: /restore v2 as draft/i }));
      expect(screen.getByTestId('policy-undo-banner')).toBeInTheDocument();

      // Still visible after 11 seconds (longer than the 10-second discard/row-rule window).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(11_000);
      });
      expect(screen.getByTestId('policy-undo-banner')).toBeInTheDocument();

      // Expires after 15 seconds total.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_200);
      });
      await waitFor(() => {
        expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes the policy list and latest version when Show archived is enabled', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });

    // Enable Show archived so PolicyEditorScreen reads ['policies', 'include-archived'].
    await user.click(within(sidebar).getByRole('switch', { name: /show archived/i }));
    await within(sidebar).findByRole('button', { name: /legacy billing masking/i });

    // 1. Create a new policy and verify it appears in the Show archived list.
    await user.click(within(sidebar).getByRole('button', { name: /new policy/i }));
    await user.type(within(sidebar).getByLabelText(/^name$/i), 'Archived Mode New Policy');
    await user.click(within(sidebar).getByRole('button', { name: /^create policy$/i }));

    expect(
      await within(sidebar).findByRole('button', { name: /archived mode new policy/i }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'Archived Mode New Policy' }),
    ).toBeInTheDocument();

    // 2. Switch to Lower-Env Clinical De-ID (v3), make an edit, save as v4, and verify
    //    the Show archived cache updates policy.latest_version to v4.
    await user.click(within(sidebar).getByRole('button', { name: /lower-env clinical de-id/i }));
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const entityType = await screen.findByLabelText(/entity type/i);
    await user.clear(entityType);
    await user.type(entityType, 'clinical_patient');
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));

    expect(await screen.findByText(/saved as draft v4\./i)).toBeInTheDocument();
    await waitFor(() => {
      expect(
        within(sidebar).getByRole('button', { name: /lower-env clinical de-id/i }),
      ).toHaveTextContent(/v4/);
    });
    expect(screen.getByRole('button', { name: /submit v4 for approval/i })).toBeEnabled();
  });

  it('configures typed transform parameters, saves/edits/deletes a custom preset, and applies presets in bulk', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');

    // Open Transform & Preset drawer for date_of_birth and apply built-in HIPAA Safe Harbor DOB Shift.
    await user.click(
      screen.getByRole('button', { name: /configure parameters for date_of_birth/i }),
    );
    const drawer = screen.getByRole('dialog', { name: /transform & preset/i });
    expect(within(drawer).getByTestId('transform-preset-column-name')).toHaveTextContent(
      'date_of_birth',
    );

    const presetSelect = within(drawer).getByLabelText(/workspace preset/i);
    await within(presetSelect).findByRole('option', { name: /hipaa safe harbor dob shift/i });
    await user.selectOptions(presetSelect, '00000000-0000-0000-0000-000000000301');

    expect(within(drawer).getByLabelText(/max shift days/i)).toHaveValue(90);
    expect(
      within(drawer).getByLabelText(/generalize age > 89 \(hipaa safe harbor\)/i),
    ).toBeChecked();
    expect(
      screen.getByRole('button', { name: /configure parameters for date_of_birth/i }),
    ).toHaveTextContent('±90d · Age > 89');

    // Customize max shift days to 45 and save as a new custom workspace preset.
    const maxDaysInput = within(drawer).getByLabelText(/max shift days/i);
    await user.clear(maxDaysInput);
    await user.type(maxDaysInput, '45');
    expect(
      screen.getByRole('button', { name: /configure parameters for date_of_birth/i }),
    ).toHaveTextContent(/±45d/);

    await user.click(within(drawer).getByRole('button', { name: /save as preset/i }));
    const saveForm = within(drawer).getByTestId('preset-save-form');
    await user.type(within(saveForm).getByLabelText(/preset name/i), 'Clinical DOB 45d');
    await user.type(
      within(saveForm).getByLabelText(/description \(optional\)/i),
      'Tighter 45-day clinical shift',
    );
    await user.click(within(saveForm).getByRole('button', { name: /create preset/i }));

    await waitFor(() => {
      expect(within(drawer).queryByTestId('preset-save-form')).not.toBeInTheDocument();
    });
    expect(
      await within(presetSelect).findByRole('option', { name: /clinical dob 45d/i }),
    ).toBeInTheDocument();

    // Edit the custom preset name and then delete it.
    await user.click(within(drawer).getByRole('button', { name: /edit preset clinical dob 45d/i }));
    const editForm = within(drawer).getByTestId('preset-save-form');
    const nameField = within(editForm).getByLabelText(/preset name/i);
    await user.clear(nameField);
    await user.type(nameField, 'Clinical DOB 45d v2');
    await user.click(within(editForm).getByRole('button', { name: /save changes/i }));

    expect(
      await within(presetSelect).findByRole('option', { name: /clinical dob 45d v2/i }),
    ).toBeInTheDocument();

    await user.click(within(drawer).getByRole('button', { name: /^delete$/i }));
    const deleteConfirmGroup = within(drawer).getByRole('group', {
      name: /confirm delete preset clinical dob 45d v2/i,
    });
    await user.click(within(deleteConfirmGroup).getByRole('button', { name: /confirm delete/i }));
    await waitFor(() => {
      expect(
        within(presetSelect).queryByRole('option', { name: /clinical dob 45d v2/i }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByRole('button', { name: /configure parameters for date_of_birth/i }),
    ).toHaveTextContent(/±45d/);
    await user.click(
      within(drawer).getByRole('button', { name: /close transform and preset panel/i }),
    );

    // Apply a preset in bulk to selected columns via the bulk action bar.
    await user.click(screen.getByRole('checkbox', { name: /select column zip_code/i }));
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    await user.selectOptions(
      within(bulkBar).getByLabelText(/apply preset to selected columns/i),
      '00000000-0000-0000-0000-000000000302',
    );
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    expect(screen.getByLabelText('Action for zip_code')).toHaveValue('generalize');
    expect(
      screen.getByRole('button', { name: /configure parameters for zip_code/i }),
    ).toHaveTextContent(/zip3 safe harbor/i);
  });

  it('skips diffPolicyDefinitions while the baseline diff panel is collapsed and computes it when expanded', async () => {
    const user = userEvent.setup();
    const diffSpy = vi.spyOn(policyDiff, 'diffPolicyDefinitions');
    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');
      const entityType = await screen.findByLabelText(/entity type/i);

      diffSpy.mockClear();

      // Edits while collapsed must not invoke diffPolicyDefinitions.
      fireEvent.change(entityType, { target: { value: 'patient_collapsed_1' } });
      fireEvent.change(entityType, { target: { value: 'patient_collapsed_2' } });
      expect(diffSpy).toHaveBeenCalledTimes(0);

      // Collapsed compare button omits the numeric diff count badge.
      const compareBtn = screen.getByRole('button', { name: /compare vs approved v2/i });
      expect(compareBtn).toHaveAttribute('aria-expanded', 'false');
      expect(compareBtn).toHaveTextContent(/^Compare vs approved v2$/);

      // Expanding computes baselineDiff and renders PolicyDiffTable with the latest edits.
      await user.click(compareBtn);
      expect(compareBtn).toHaveAttribute('aria-expanded', 'true');
      expect(diffSpy).toHaveBeenCalled();

      const diffPanel = screen.getByTestId('policy-baseline-diff');
      expect(diffPanel).toHaveTextContent(/patient_collapsed_2/i);
      expect(diffPanel).toHaveTextContent(/column zip_code/i);

      // Collapsing again resumes skipping diffPolicyDefinitions on subsequent edits.
      await user.click(compareBtn);
      expect(compareBtn).toHaveAttribute('aria-expanded', 'false');
      diffSpy.mockClear();

      fireEvent.change(entityType, { target: { value: 'patient_collapsed_3' } });
      expect(diffSpy).toHaveBeenCalledTimes(0);
    } finally {
      diffSpy.mockRestore();
    }
  });

  it('debounces rapid draft saves and flushes pending writes on beforeunload, pagehide, and unmount', async () => {
    const userId = '00000000-0000-4000-8001-000000000002';
    const policyId = '00000000-0000-4000-8008-000000000001';
    const saveSpy = vi.spyOn(policyDraftStorage, 'savePolicyDraft');
    try {
      const view = renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');
      const entityType = await screen.findByLabelText(/entity type/i);

      saveSpy.mockClear();

      // 1. Typing 10 rapid characters batches into a single debounced savePolicyDraft call.
      for (let i = 1; i <= 10; i += 1) {
        fireEvent.change(entityType, { target: { value: `rapid_${'x'.repeat(i)}` } });
      }
      expect(saveSpy).toHaveBeenCalledTimes(0);

      await waitFor(
        () => {
          expect(saveSpy).toHaveBeenCalledTimes(1);
        },
        { timeout: POLICY_DRAFT_SAVE_DEBOUNCE_MS + 1000 },
      );
      expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain('rapid_xxxxxxxxxx');

      // 2. Pending write flushes synchronously on beforeunload (and pagehide does not double-write).
      saveSpy.mockClear();
      fireEvent.change(entityType, { target: { value: 'flush_beforeunload' } });
      expect(saveSpy).toHaveBeenCalledTimes(0);
      act(() => {
        window.dispatchEvent(new Event('beforeunload'));
      });
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain(
        'flush_beforeunload',
      );
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(saveSpy).toHaveBeenCalledTimes(1);

      // 3. Pending write flushes synchronously on pagehide when beforeunload did not run.
      saveSpy.mockClear();
      fireEvent.change(entityType, { target: { value: 'flush_pagehide' } });
      expect(saveSpy).toHaveBeenCalledTimes(0);
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain('flush_pagehide');

      // 4. Discarding a draft cancels any pending debounced write so storage stays empty.
      saveSpy.mockClear();
      fireEvent.change(entityType, { target: { value: 'will_be_discarded' } });
      expect(saveSpy).toHaveBeenCalledTimes(0);
      fireEvent.click(screen.getByRole('button', { name: /discard draft/i }));
      expect(loadPolicyDraft(userId, null, policyId)).toBeNull();
      await new Promise((resolve) => {
        window.setTimeout(resolve, POLICY_DRAFT_SAVE_DEBOUNCE_MS + 80);
      });
      expect(saveSpy).toHaveBeenCalledTimes(0);
      expect(loadPolicyDraft(userId, null, policyId)).toBeNull();

      // 5. Pending write flushes synchronously on unmount (e.g. switching policies / navigating away).
      saveSpy.mockClear();
      fireEvent.change(entityType, { target: { value: 'flush_on_unmount' } });
      expect(saveSpy).toHaveBeenCalledTimes(0);
      view.unmount();
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(loadPolicyDraft(userId, null, policyId))).toContain('flush_on_unmount');
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('short-circuits selection pruning when selectedColumns is empty and preserves pruning when non-empty', async () => {
    const buildRowsSpy = vi.spyOn(policyColumnRows, 'buildColumnRows');
    const filterRowsSpy = vi.spyOn(policyColumnRows, 'filterColumnRows');
    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');
      const allowSsn = await screen.findByRole('checkbox', { name: /^allow column ssn$/i });
      const filterInput = screen.getByLabelText(/filter columns/i);

      // 1. Column edit with selectedColumns.size === 0 runs buildColumnRows/filterColumnRows once (memoized render only).
      buildRowsSpy.mockClear();
      filterRowsSpy.mockClear();
      fireEvent.click(allowSsn);
      expect(buildRowsSpy).toHaveBeenCalledTimes(1);
      expect(filterRowsSpy).toHaveBeenCalledTimes(1);

      // 2. Filter edit with selectedColumns.size === 0 runs filterColumnRows once (memoized render only) and buildColumnRows 0 times.
      buildRowsSpy.mockClear();
      filterRowsSpy.mockClear();
      fireEvent.change(filterInput, { target: { value: 'zip' } });
      expect(buildRowsSpy).toHaveBeenCalledTimes(0);
      expect(filterRowsSpy).toHaveBeenCalledTimes(1);

      // 3. When selectedColumns.size > 0, filtering out a selected column still prunes it.
      fireEvent.change(filterInput, { target: { value: '' } });
      const selectZip = screen.getByRole('checkbox', { name: /^select column zip_code$/i });
      fireEvent.click(selectZip);
      expect(selectZip).toBeChecked();

      filterRowsSpy.mockClear();
      fireEvent.change(filterInput, { target: { value: 'mrn' } });
      expect(filterRowsSpy).toHaveBeenCalledTimes(2);
      // Clearing the filter confirms zip_code was pruned from selectedColumns.
      fireEvent.change(filterInput, { target: { value: '' } });
      expect(screen.getByRole('checkbox', { name: /^select column zip_code$/i })).not.toBeChecked();
    } finally {
      buildRowsSpy.mockRestore();
      filterRowsSpy.mockRestore();
    }
  });

  it('filters the Policy Editor table sidebar case-insensitively while preserving checkboxes and drift badges', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('switch', {
      name: /include table registry\.WideClinicalRegistry/i,
    });

    const tableSearch = within(tableList).getByLabelText(/filter tables/i);
    const matchCount = within(tableList).getByTestId('policy-table-match-count');
    expect(matchCount).toHaveTextContent(/showing 4 of 4 tables/i);

    // Filter by schema name case-insensitively.
    await user.type(tableSearch, 'REGISTRY');
    expect(matchCount).toHaveTextContent(/showing 1 of 4 tables/i);
    expect(
      within(tableList).getByRole('switch', {
        name: /include table registry\.WideClinicalRegistry/i,
      }),
    ).toBeInTheDocument();
    expect(
      within(tableList).queryByRole('button', { name: 'dbo.Patients' }),
    ).not.toBeInTheDocument();

    // Filter by table name preserving checked state and drift badge on dbo.Patients.
    await user.clear(tableSearch);
    await user.type(tableSearch, 'patients');
    expect(matchCount).toHaveTextContent(/showing 1 of 4 tables/i);
    const patientsCb = within(tableList).getByRole('switch', {
      name: /include table dbo\.Patients/i,
    });
    expect(patientsCb).toBeChecked();
    expect(within(tableList).getByTestId('table-drift-badge-dbo.Patients')).toBeInTheDocument();

    // Non-matching query shows empty message.
    await user.clear(tableSearch);
    await user.type(tableSearch, 'nonexistent_table');
    expect(matchCount).toHaveTextContent(/showing 0 of 4 tables/i);
    expect(within(tableList).getByText(/no tables match/i)).toBeInTheDocument();
  });

  it('supports All Columns cross-table bulk actions, multi-table undo, selection pruning, and single-request save', async () => {
    const user = userEvent.setup();
    const savedBodies: unknown[] = [];
    server.use(
      http.post(`${API_BASE}/policies/:id/versions`, async ({ request }) => {
        const body = await request.json();
        savedBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000999',
            policy_id: '00000000-0000-4000-8008-000000000001',
            version: 4,
            state: 'draft',
            definition: body,
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-21T12:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('switch', { name: /include table dbo\.Encounters/i });

    // Switch to All Columns mode.
    const allColumnsBtn = within(tableList).getByRole('button', { name: /^all columns$/i });
    await user.click(allColumnsBtn);
    expect(allColumnsBtn).toHaveAttribute('aria-pressed', 'true');

    const grid = screen.getByTestId('policy-all-columns-grid');
    expect(within(grid).getByRole('columnheader', { name: 'Table' })).toBeInTheDocument();
    expect(within(grid).getByRole('columnheader', { name: 'Column' })).toBeInTheDocument();
    expect(within(grid).getByRole('columnheader', { name: 'Classification' })).toBeInTheDocument();
    expect(within(grid).getByRole('columnheader', { name: 'Action' })).toBeInTheDocument();
    expect(within(grid).getByRole('columnheader', { name: 'Key name' })).toBeInTheDocument();

    // Filter by column name "patient_id" and Included tables only.
    const colFilter = screen.getByLabelText(/^filter columns$/i);
    await user.type(colFilter, 'patient_id');
    await user.click(screen.getByLabelText(/included tables only/i));

    expect(screen.getByTestId('policy-all-columns-match-count')).toHaveTextContent(
      /showing 2 matching columns/i,
    );

    // Select all visible (dbo.Patients.patient_id and dbo.Encounters.patient_id).
    const selectAllCb = within(grid).getByRole('checkbox', { name: /select all visible columns/i });
    await user.click(selectAllCb);
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    expect(within(bulkBar).getByText('2 selected')).toBeInTheDocument();

    // Filter by table name narrows visible rows and prunes hidden selection.
    const tableFilter = screen.getByLabelText(/filter by table name/i);
    await user.type(tableFilter, 'Encounters');
    expect(within(bulkBar).getByText('1 selected')).toBeInTheDocument();
    await user.clear(tableFilter);
    // Re-select both visible rows across dbo.Patients and dbo.Encounters.
    await user.click(selectAllCb);
    expect(within(bulkBar).getByText('2 selected')).toBeInTheDocument();

    // Apply bulk action = redact across both tables in one mutation.
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'redact');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    // Both rows update to redact and multi-table Undo banner appears.
    expect(within(grid).getByLabelText('Action for dbo.Patients.patient_id')).toHaveValue('redact');
    expect(within(grid).getByLabelText('Action for dbo.Encounters.patient_id')).toHaveValue(
      'redact',
    );
    const undoBanner = screen.getByTestId('policy-undo-banner');
    expect(undoBanner).toHaveTextContent(/updated 2 columns across 2 tables/i);

    // Clicking Undo reverts both tables cleanly (dbo.Encounters.patient_id resumes canonical
    // FK inheritance from dbo.Patients.patient_id since format_preserving: false matches omitted).
    await user.click(within(undoBanner).getByRole('button', { name: /^undo$/i }));
    expect(screen.queryByTestId('policy-undo-banner')).not.toBeInTheDocument();
    expect(within(grid).getByLabelText('Action for dbo.Patients.patient_id')).not.toHaveValue(
      'redact',
    );
    expect(
      within(grid).getByRole('button', {
        name: /override inherited fk rule for dbo\.Encounters\.patient_id/i,
      }),
    ).toBeInTheDocument();

    // Apply bulk action = tokenize + key name across both tables and save in one POST request.
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'tokenize');
    await user.type(within(bulkBar).getByLabelText(/bulk key name/i), 'shared-patient-key');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
    expect(within(grid).getByLabelText('Action for dbo.Patients.patient_id')).toHaveValue(
      'tokenize',
    );
    expect(
      within(grid).getByRole('button', {
        name: /override inherited fk rule for dbo\.Encounters\.patient_id/i,
      }),
    ).toBeInTheDocument();
    expect(within(grid).getByText('shared-patient-key')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await screen.findByText(/saved as draft v4\./i)).toBeInTheDocument();

    expect(savedBodies).toHaveLength(1);
    const savedPayload = savedBodies[0] as {
      definition: {
        tables: Array<{
          schema_name: string;
          table_name: string;
          columns: Array<{ column: string; action: string; key_name?: string | null }>;
        }>;
      };
    };
    const savedPatients = savedPayload.definition.tables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
    );
    const savedEncounters = savedPayload.definition.tables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Encounters',
    );
    expect(savedPatients?.columns.find((c) => c.column === 'patient_id')).toMatchObject({
      action: 'tokenize',
      key_name: 'shared-patient-key',
    });
    expect(savedEncounters?.columns.find((c) => c.column === 'patient_id')).toMatchObject({
      action: 'tokenize',
      key_name: 'shared-patient-key',
    });
  });

  it('keeps excluded tables out of scope by default in All Columns bulk actions unless Auto-include is enabled', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    const featureKeysCb = await within(tableList).findByRole('switch', {
      name: /include table dbo\.FeatureKeys/i,
    });
    expect(featureKeysCb).not.toBeChecked();

    await user.click(within(tableList).getByRole('button', { name: /^all columns$/i }));
    const grid = screen.getByTestId('policy-all-columns-grid');
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });

    // Filter to the excluded table dbo.FeatureKeys.
    await user.type(screen.getByLabelText(/filter by table name/i), 'FeatureKeys');
    await user.click(within(grid).getByRole('checkbox', { name: /select all visible columns/i }));

    // Guardrail note warns that excluded-table columns will be skipped by default.
    expect(screen.getByTestId('excluded-tables-guardrail-note')).toBeInTheDocument();

    // Clicking Bulk Allow without Auto-include leaves dbo.FeatureKeys excluded.
    await user.click(within(bulkBar).getByRole('button', { name: /^allow$/i }));
    expect(featureKeysCb).not.toBeChecked();

    // Enabling Auto-include excluded tables allows Bulk Allow to include the table and its columns.
    await user.click(within(bulkBar).getByLabelText(/auto-include excluded tables/i));
    expect(screen.queryByTestId('excluded-tables-guardrail-note')).not.toBeInTheDocument();
    await user.click(within(bulkBar).getByRole('button', { name: /^allow$/i }));
    expect(featureKeysCb).toBeChecked();
  });

  it('omits non-privacy fields from privacy-summary POSTs, suppresses requests on non-privacy bursts, and coalesces rapid privacy edits', async () => {
    const policyId = '00000000-0000-4000-8008-000000000001';
    const capturedBodies: unknown[] = [];

    server.use(
      http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, async ({ request }) => {
        const body = await request.clone().json();
        capturedBodies.push(body);
        return HttpResponse.json({
          policy_id: policyId,
          snapshot_id: '00000000-0000-4000-8004-000000000001',
          environment: 'lower-env',
          total_columns: 8,
          at_risk_columns: 2,
          protected_columns: 4,
          not_sensitive_columns: 2,
          at_risk_pct: 25,
          protected_pct: 50,
          not_sensitive_pct: 25,
          total_recommendations: 2,
          tables: [],
          recommendation_groups: [],
        });
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');
    const entityType = await screen.findByLabelText(/entity type/i);
    await waitFor(() => expect(capturedBodies.length).toBeGreaterThanOrEqual(1));

    // Verify initial payload projects only privacy-relevant fields (no subsetting/rows/entity_type/key_name).
    const initialWithDef = capturedBodies.find(
      (b) => typeof b === 'object' && b !== null && 'definition' in b,
    ) as
      | {
          definition?: {
            subsetting?: unknown;
            tables: Array<Record<string, unknown> & { columns: Array<Record<string, unknown>> }>;
          };
        }
      | undefined;
    expect(initialWithDef?.definition).toBeDefined();
    expect('subsetting' in initialWithDef!.definition!).toBe(false);
    for (const tbl of initialWithDef!.definition!.tables) {
      expect(Object.keys(tbl).sort()).toEqual(['columns', 'mode', 'schema_name', 'table_name']);
      for (const col of tbl.columns) {
        for (const k of Object.keys(col)) {
          expect([
            'action',
            'classification',
            'column',
            'fk_override',
            'key_name',
            'transform_params',
          ]).toContain(k);
        }
      }
    }

    // 1. Rapid burst of 20 keystrokes in a non-privacy field (entity_type) -> ZERO POST requests.
    const countBeforeNonPrivacy = capturedBodies.length;
    for (let i = 1; i <= 20; i += 1) {
      fireEvent.change(entityType, { target: { value: `patient_${'a'.repeat(i)}` } });
    }
    await new Promise((resolve) => {
      window.setTimeout(resolve, POLICY_DRAFT_SAVE_DEBOUNCE_MS + 100);
    });
    expect(capturedBodies.length).toBe(countBeforeNonPrivacy);

    // 2. Unrelated UI state updates (tableSearch) -> ZERO re-hash and ZERO JSON.stringify calls on PolicyDefinition.
    const hashSpy = vi.spyOn(privacySummaryLib, 'hashPolicyPrivacySummaryRequest');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      const tableSearchInput = screen.getByLabelText(/^filter tables$/i);
      for (const q of ['P', 'Pa', 'Pat', '']) {
        fireEvent.change(tableSearchInput, { target: { value: q } });
      }
      expect(hashSpy).toHaveBeenCalledTimes(0);
      const policyStringifyCalls = stringifySpy.mock.calls.filter(
        ([arg]) =>
          typeof arg === 'object' && arg !== null && ('definition' in arg || 'tables' in arg),
      );
      expect(policyStringifyCalls).toHaveLength(0);
    } finally {
      hashSpy.mockRestore();
      stringifySpy.mockRestore();
    }

    // 3. Rapid burst of 20 edits to a privacy-relevant field (column action) -> coalesces to ONE POST.
    const countBeforePrivacy = capturedBodies.length;
    const actionSelects = screen.getAllByRole('combobox', { name: /action for/i });
    const firstActionSelect = actionSelects[0]!;
    const cycleActions = ['redact', 'fake', 'tokenize', 'keep'] as const;
    for (let i = 0; i < 20; i += 1) {
      fireEvent.change(firstActionSelect, {
        target: { value: cycleActions[i % cycleActions.length] },
      });
    }
    // End on a distinct action ('generalize') so the final hash differs from the initial state.
    fireEvent.change(firstActionSelect, { target: { value: 'generalize' } });

    // Immediately after the burst, zero new POSTs have fired yet.
    expect(capturedBodies.length).toBe(countBeforePrivacy);

    await waitFor(
      () => {
        expect(capturedBodies.length).toBe(countBeforePrivacy + 1);
      },
      { timeout: POLICY_DRAFT_SAVE_DEBOUNCE_MS + 1000 },
    );

    // Wait one more window to confirm no duplicate requests fire.
    await new Promise((resolve) => {
      window.setTimeout(resolve, POLICY_DRAFT_SAVE_DEBOUNCE_MS + 80);
    });
    expect(capturedBodies.length).toBe(countBeforePrivacy + 1);

    // 4. Discarding the draft (returning to clean/saved state) dispatches immediately without waiting for debounce.
    const countBeforeDiscard = capturedBodies.length;
    fireEvent.click(screen.getByRole('button', { name: /discard draft/i }));
    await waitFor(
      () => {
        expect(capturedBodies.length).toBe(countBeforeDiscard + 1);
      },
      { timeout: 150 },
    );
  });

  it('requests policy version summaries on open and loads baseline definition on demand for diff', async () => {
    const versionsRequests: string[] = [];
    const exportRequests: string[] = [];
    const onRequestStart = ({ request }: { request: Request }) => {
      if (request.url.includes('/versions') && request.method === 'GET') {
        versionsRequests.push(request.url);
      }
      if (request.url.includes('/export') && request.method === 'GET') {
        exportRequests.push(request.url);
      }
    };
    server.events.on('request:start', onRequestStart);

    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');
      const compareBtn = await screen.findByRole('button', { name: /compare vs approved v2/i });

      // Selector fetched lightweight summaries with include_definition=false.
      expect(versionsRequests.length).toBeGreaterThan(0);
      expect(versionsRequests.every((url) => url.includes('include_definition=false'))).toBe(true);
      // Baseline v2 definition has not been fetched yet.
      expect(exportRequests.some((url) => url.includes('version=2'))).toBe(false);

      // Toggling baseline diff fetches v2 on demand via /export?version=2.
      fireEvent.click(compareBtn);
      await waitFor(() => {
        expect(exportRequests.some((url) => url.includes('version=2'))).toBe(true);
      });
      await screen.findByTestId('policy-baseline-diff');
    } finally {
      server.events.removeListener('request:start', onRequestStart);
    }
  });

  it('sanitizes stale transform_params/preset_id on All Columns single-row and bulk action transitions and shows key picker for fake and date_shift', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8008-000000000001';
    const savedBodies: Array<{
      definition: {
        tables: Array<{
          schema_name: string;
          table_name: string;
          columns: Array<{
            column: string;
            action: string;
            key_name?: string | null;
            preset_id?: string | null;
            transform_params?: Record<string, unknown> | null;
          }>;
        }>;
      };
    }> = [];

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/export`, () =>
        HttpResponse.json({
          export_version: '1',
          policy: {
            id: policyId,
            name: 'Lower-Env Clinical De-ID',
            description: 'Tokenized, date-shifted clinical subset for test environments',
            environment: 'lower-env',
            target_mode: 'raw',
            connection_id: '00000000-0000-4000-8002-000000000001',
            sink_id: '00000000-0000-4000-8003-000000000001',
            latest_version: 3,
            latest_version_state: 'draft',
            archived_at: null,
            archived_by: null,
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-21T10:00:00Z',
          },
          version: {
            id: '00000000-0000-4000-8009-000000000003',
            policy_id: policyId,
            version: 3,
            state: 'draft',
            definition: {
              tables: [
                {
                  schema_name: 'dbo',
                  table_name: 'Patients',
                  entity_type: 'patient',
                  entity_key_column: 'patient_id',
                  columns: [
                    {
                      column: 'patient_id',
                      action: 'redact',
                      classification: 'phi.direct',
                      preset_id: '00000000-0000-0000-0000-000000000303',
                      transform_params: { mask_char: '#', keep_last: 4 },
                    },
                    {
                      column: 'first_name',
                      action: 'redact',
                      classification: 'phi.direct',
                      preset_id: '00000000-0000-0000-0000-000000000303',
                      transform_params: { mask_char: '*', keep_last: 2 },
                    },
                  ],
                  rows: [],
                },
                {
                  schema_name: 'dbo',
                  table_name: 'Encounters',
                  entity_type: 'patient',
                  entity_key_column: 'patient_id',
                  columns: [
                    {
                      column: 'patient_id',
                      action: 'redact',
                      classification: 'phi.direct',
                      preset_id: '00000000-0000-0000-0000-000000000303',
                      transform_params: { mask_char: '#', keep_last: 4 },
                    },
                  ],
                  rows: [],
                },
              ],
            },
            definition_hash: 'sha256:test-v3',
            author_id: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-21T10:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          approvals: [],
        }),
      ),
      http.post(`${API_BASE}/policies/${policyId}/versions`, async ({ request }) => {
        const body = (await request.json()) as (typeof savedBodies)[number];
        savedBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000999',
            policy_id: policyId,
            version: 4,
            state: 'draft',
            definition: body.definition,
            definition_hash: 'sha256:test-v4',
            author_id: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-21T12:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('switch', { name: /include table dbo\.Encounters/i });

    // Switch to All Columns mode.
    await user.click(within(tableList).getByRole('button', { name: /^all columns$/i }));
    const grid = screen.getByTestId('policy-all-columns-grid');
    expect(within(grid).getByRole('columnheader', { name: 'Parameters' })).toBeInTheDocument();

    // 1. Single-row change: dbo.Patients.first_name from redact -> fake shows key picker.
    await user.click(screen.getByLabelText(/included tables only/i));
    await user.type(screen.getByLabelText(/^filter columns$/i), 'first_name');
    const firstNameAction = within(grid).getByLabelText('Action for dbo.Patients.first_name');
    expect(firstNameAction).toHaveValue('redact');
    expect(
      within(grid).queryByLabelText('Key name for dbo.Patients.first_name'),
    ).not.toBeInTheDocument();

    await user.selectOptions(firstNameAction, 'fake');
    const firstNameKey = within(grid).getByLabelText('Key name for dbo.Patients.first_name');
    expect(firstNameKey).toBeInTheDocument();
    await user.type(firstNameKey, 'fake-name-key');

    // 2. Bulk change across dbo.Patients.patient_id and dbo.Encounters.patient_id: redact -> date_shift with shared key.
    await user.clear(screen.getByLabelText(/^filter columns$/i));
    await user.type(screen.getByLabelText(/^filter columns$/i), 'patient_id');
    await user.click(within(grid).getByRole('checkbox', { name: /select all visible columns/i }));

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'date_shift');
    await user.type(within(bulkBar).getByLabelText(/bulk key name/i), 'shared-date-key');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    expect(within(grid).getByLabelText('Key name for dbo.Patients.patient_id')).toHaveValue(
      'shared-date-key',
    );
    expect(within(grid).getByLabelText('Key name for dbo.Encounters.patient_id')).toHaveValue(
      'shared-date-key',
    );

    // Save draft and verify stale redact transform_params and preset_id were stripped everywhere.
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await screen.findByText(/saved as draft v4\./i)).toBeInTheDocument();

    expect(savedBodies).toHaveLength(1);
    const patients = savedBodies[0]!.definition.tables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
    );
    const encounters = savedBodies[0]!.definition.tables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Encounters',
    );
    expect(patients?.columns.find((c) => c.column === 'first_name')).toMatchObject({
      action: 'fake',
      key_name: 'fake-name-key',
      preset_id: null,
      transform_params: null,
    });
    expect(patients?.columns.find((c) => c.column === 'patient_id')).toMatchObject({
      action: 'date_shift',
      key_name: 'shared-date-key',
      preset_id: null,
      transform_params: null,
    });
    expect(encounters?.columns.find((c) => c.column === 'patient_id')).toMatchObject({
      action: 'date_shift',
      key_name: 'shared-date-key',
      preset_id: null,
      transform_params: null,
    });
  });

  it('opens TransformPresetDrawer from All Columns Parameters pill for any table, updates the rule, and restores focus on close', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('switch', { name: /include table dbo\.Encounters/i });

    // Switch to All Columns mode while dbo.Patients is still the active table in sidebar.
    await user.click(within(tableList).getByRole('button', { name: /^all columns$/i }));
    const grid = screen.getByTestId('policy-all-columns-grid');

    // Filter to a column on dbo.Encounters (not the active sidebar table).
    await user.type(screen.getByLabelText(/filter by table name/i), 'Encounters');
    await user.type(screen.getByLabelText(/^filter columns$/i), 'patient_id');

    // dbo.Encounters.patient_id inherits canonical tokenize from dbo.Patients.patient_id;
    // override it first to unlock the Parameters pill.
    await user.click(
      within(grid).getByRole('button', {
        name: /override inherited fk rule for dbo\.Encounters\.patient_id/i,
      }),
    );

    const paramsButton = within(grid).getByRole('button', {
      name: /configure parameters for dbo\.Encounters\.patient_id/i,
    });
    await user.click(paramsButton);
    expect(paramsButton).toHaveAttribute('aria-pressed', 'true');

    const drawer = await screen.findByTestId('transform-preset-drawer');
    expect(within(drawer).getByTestId('transform-preset-column-name')).toHaveTextContent(
      'patient_id',
    );

    // Change action inside the drawer and verify the All Columns row updates for dbo.Encounters.
    await user.selectOptions(within(drawer).getByLabelText(/^action$/i), 'redact');
    expect(within(grid).getByLabelText('Action for dbo.Encounters.patient_id')).toHaveValue(
      'redact',
    );

    // Closing the drawer restores focus to the triggering Parameters pill.
    await user.click(
      within(drawer).getByRole('button', { name: /close transform and preset panel/i }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId('transform-preset-drawer')).not.toBeInTheDocument();
    });
    expect(paramsButton).toHaveFocus();
  });

  it('sanitizes stale transform_params and preset_id when applying Recommended Rules over existing columns', async () => {
    const user = userEvent.setup();
    const policyId = '00000000-0000-4000-8008-000000000001';
    const savedBodies: Array<{
      definition: {
        tables: Array<{
          schema_name: string;
          table_name: string;
          columns: Array<{
            column: string;
            action: string;
            key_name?: string | null;
            preset_id?: string | null;
            transform_params?: Record<string, unknown> | null;
          }>;
        }>;
      };
    }> = [];

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/export`, () =>
        HttpResponse.json({
          export_version: '1',
          policy: {
            id: policyId,
            name: 'Lower-Env Clinical De-ID',
            description: 'Tokenized, date-shifted clinical subset for test environments',
            environment: 'lower-env',
            target_mode: 'raw',
            connection_id: '00000000-0000-4000-8002-000000000001',
            sink_id: '00000000-0000-4000-8003-000000000001',
            latest_version: 3,
            latest_version_state: 'draft',
            archived_at: null,
            archived_by: null,
            created_by: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-21T10:00:00Z',
          },
          version: {
            id: '00000000-0000-4000-8009-000000000003',
            policy_id: policyId,
            version: 3,
            state: 'draft',
            definition: {
              tables: [
                {
                  schema_name: 'dbo',
                  table_name: 'Patients',
                  entity_type: 'patient',
                  entity_key_column: 'patient_id',
                  columns: [
                    {
                      column: 'mrn',
                      action: 'redact',
                      classification: 'phi.direct',
                      preset_id: '00000000-0000-0000-0000-000000000303',
                      transform_params: { mask_char: '#', keep_last: 4 },
                    },
                  ],
                  rows: [],
                },
              ],
            },
            definition_hash: 'sha256:test-rec-v3',
            author_id: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-21T10:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          approvals: [],
        }),
      ),
      http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, () =>
        HttpResponse.json({
          policy_id: policyId,
          snapshot_id: '00000000-0000-4000-8004-000000000001',
          environment: 'lower-env',
          total_columns: 1,
          at_risk_columns: 1,
          protected_columns: 0,
          not_sensitive_columns: 0,
          at_risk_pct: 100,
          protected_pct: 0,
          not_sensitive_pct: 0,
          total_recommendations: 1,
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              total_columns: 1,
              at_risk_columns: 1,
              protected_columns: 0,
              at_risk_column_names: ['mrn'],
            },
          ],
          recommendation_groups: [
            {
              label: 'phi.direct',
              column_count: 1,
              recommended_action: 'tokenize',
              v1_action: 'tokenize',
              items: [
                {
                  schema_name: 'dbo',
                  table_name: 'Patients',
                  table_ref: 'dbo.Patients',
                  column_name: 'mrn',
                  logical_type: 'utf8',
                  label: 'phi.direct',
                  label_source: 'approved',
                  current_action: 'redact',
                  recommended_action: 'tokenize',
                  v1_action: 'tokenize',
                  rationale: 'Direct PHI identifier.',
                  confidence_score: 0.99,
                  detector: 'mrn_pattern',
                },
              ],
            },
          ],
        }),
      ),
      http.post(`${API_BASE}/policies/${policyId}/versions`, async ({ request }) => {
        const body = (await request.json()) as (typeof savedBodies)[number];
        savedBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000999',
            policy_id: policyId,
            version: 4,
            state: 'draft',
            definition: body.definition,
            definition_hash: 'sha256:test-rec-v4',
            author_id: '00000000-0000-4000-8001-000000000002',
            created_at: '2026-12-21T12:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('casey.admin', 'policies');
    await screen.findByText('v3');

    // Open Recommended Rules drawer, switch recommendation to fake with a key, and apply.
    await user.click(await screen.findByTestId('privacy-hub-review-apply-btn'));
    const drawer = await screen.findByTestId('recommended-rules-drawer');
    const row = screen.getByTestId('recommendation-row-dbo.Patients.mrn');
    await user.selectOptions(
      within(row).getByLabelText('Recommended action for dbo.Patients.mrn'),
      'fake',
    );
    const keySelect = await within(row).findByLabelText('Tokenization key for dbo.Patients.mrn');
    await waitFor(() => {
      expect(
        within(keySelect).getByRole('option', { name: 'patient-token-key' }),
      ).toBeInTheDocument();
    });
    await user.selectOptions(keySelect, 'patient-token-key');
    await user.click(screen.getByRole('button', { name: /apply 1 rule/i }));

    await waitFor(() => expect(drawer).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await screen.findByText(/saved as draft v4\./i)).toBeInTheDocument();

    expect(savedBodies).toHaveLength(1);
    const savedMrn = savedBodies[0]!.definition.tables[0]?.columns.find((c) => c.column === 'mrn');
    expect(savedMrn).toMatchObject({
      action: 'fake',
      key_name: 'patient-token-key',
      preset_id: null,
      transform_params: null,
    });
  });

  it('restores keyboard focus when deleting row rules via Enter', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: 'Row rules' });
    const kindSelect = within(rowRulesSection).getByLabelText('Row rule kind');
    const exprInput = within(rowRulesSection).getByLabelText('Row rule expression');
    const addBtn = within(rowRulesSection).getByRole('button', { name: /add rule/i });

    await user.type(exprInput, "facility_code = 'A1'");
    await user.click(addBtn);
    await user.type(exprInput, "facility_code = 'B2'");
    await user.click(addBtn);

    const deleteFirst = within(rowRulesSection).getByRole('button', {
      name: "Delete row rule exclude when facility_code = 'A1'",
    });
    deleteFirst.focus();
    await user.keyboard('{Enter}');

    const deleteSecond = within(rowRulesSection).getByRole('button', {
      name: "Delete row rule exclude when facility_code = 'B2'",
    });
    expect(deleteSecond).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(document.activeElement).not.toBe(document.body);
    expect(kindSelect).toHaveFocus();
  });

  it('shows zero-Approver callout in PolicyEditorScreen for admins and non-admins without calling /api/users, and hides it when has_approver is true', async () => {
    const user = userEvent.setup();
    let usersCalls = 0;
    server.use(
      http.get(`${API_BASE}/governance/readiness`, () =>
        HttpResponse.json({
          has_connections: true,
          has_snapshots: true,
          has_approver: false,
        }),
      ),
      http.get(`${API_BASE}/users`, () => {
        usersCalls += 1;
        return HttpResponse.json([], { status: 403 });
      }),
    );

    // Non-admin Data Steward sees zero-Approver guidance without an Open Users & Access button.
    const stewardView = renderAppAs('alex.steward', 'policies');
    const stewardCallout = await screen.findByTestId('policy-editor-no-approver-callout');
    expect(stewardCallout).toHaveTextContent(/no active approver account exists/i);
    expect(stewardCallout).toHaveTextContent(/ask an admin to provision an approver account/i);
    expect(
      within(stewardCallout).queryByRole('button', { name: /open users & access/i }),
    ).not.toBeInTheDocument();
    expect(usersCalls).toBe(0);
    stewardView.unmount();

    // Admin sees Open Users & Access button that navigates to Users & Access.
    const adminView = renderAppAs('casey.admin', 'policies');
    const adminCallout = await screen.findByTestId('policy-editor-no-approver-callout');
    await user.click(within(adminCallout).getByRole('button', { name: /open users & access/i }));
    expect(
      await screen.findByRole('heading', { level: 1, name: /users & access/i }),
    ).toBeInTheDocument();
    adminView.unmount();

    // Hidden when an active Approver exists.
    server.resetHandlers();
    window.history.replaceState(null, '', '/');
    renderAppAs('casey.admin', 'policies');
    await screen.findByRole('heading', { level: 1, name: /policy editor/i });
    await waitFor(() => {
      expect(screen.queryByTestId('policy-editor-no-approver-callout')).not.toBeInTheDocument();
    });
  });

  it('resets SubsettingPanel local virtual FK draft state when switching policy versions or policies', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'policies');

    await screen.findByRole('heading', { level: 1, name: /policy editor/i });

    // Wait for the latest version's tables to load so the subsetting toggle is enabled.
    await waitFor(() => {
      const panel = screen.getByTestId('policy-subsetting-panel');
      expect(within(panel).getByLabelText('Enable percentage subsetting')).not.toBeDisabled();
    });
    const enableToggle = within(screen.getByTestId('policy-subsetting-panel')).getByLabelText(
      'Enable percentage subsetting',
    );
    if (!(enableToggle as HTMLInputElement).checked) {
      await user.click(enableToggle);
    }

    await user.click(
      await within(screen.getByTestId('policy-subsetting-panel')).findByRole('button', {
        name: /add virtual fk/i,
      }),
    );
    expect(screen.getByTestId('virtual-fk-editor')).toBeInTheDocument();

    // Switching to an older version and back resets the keyed SubsettingPanel draft state.
    const versionSelect = screen.getByRole('combobox', { name: /policy version/i });
    await user.selectOptions(versionSelect, '2');
    expect(screen.queryByTestId('virtual-fk-editor')).not.toBeInTheDocument();

    await user.selectOptions(versionSelect, '3');
    expect(screen.queryByTestId('virtual-fk-editor')).not.toBeInTheDocument();

    // Re-open the virtual FK editor, then switch to another policy and discard unsaved changes.
    await user.click(
      within(screen.getByTestId('policy-subsetting-panel')).getByRole('button', {
        name: /add virtual fk/i,
      }),
    );
    expect(screen.getByTestId('virtual-fk-editor')).toBeInTheDocument();

    const policiesAside = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(policiesAside).getByRole('button', { name: /claims sandbox subset/i }));
    const switchDialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(switchDialog).getByRole('button', { name: /discard changes/i }));

    expect(
      await screen.findByRole('heading', { name: /claims sandbox subset/i }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('virtual-fk-editor')).not.toBeInTheDocument();
  });

  it('configures a parameterized conditional row override in TransformPresetDrawer with live preview', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.selectOptions(within(rowRulesSection).getByLabelText(/row rule kind/i), 'when');
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "region = 'EU'",
    );
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override column/i), 'mrn');
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override action/i), 'redact');
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    // Open the Configure Conditional Override drawer for the new row rule.
    const editBtn = within(rowRulesSection).getByRole('button', {
      name: /^edit mrn override in row rule 1$/i,
    });
    expect(editBtn).toHaveAttribute('aria-pressed', 'false');
    await user.click(editBtn);
    expect(editBtn).toHaveAttribute('aria-pressed', 'true');

    const dialog = await screen.findByRole('dialog', { name: /configure conditional override/i });
    expect(within(dialog).getByLabelText(/when condition/i)).toHaveValue("region = 'EU'");

    // Update mask_char to `#` and keep_last to 4.
    const maskCharInput = within(dialog).getByLabelText(/mask character/i);
    await user.clear(maskCharInput);
    await user.type(maskCharInput, '#');
    const keepLastInput = within(dialog).getByLabelText(/keep last characters/i);
    await user.clear(keepLastInput);
    await user.type(keepLastInput, '4');

    // Live conditional preview should run and show compiler check passed.
    expect(await within(dialog).findByText(/live conditional preview/i)).toBeInTheDocument();
    expect(await within(dialog).findByText(/compiler check passed/i)).toBeInTheDocument();

    // Apply the override and verify the drawer closes and the row rule reflects the parameters.
    await user.click(within(dialog).getByRole('button', { name: /apply override/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure conditional override/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(rowRulesSection).getByText("when region = 'EU'")).toBeInTheDocument();
    expect(within(rowRulesSection).getByText('mrn → redact')).toBeInTheDocument();
    expect(within(rowRulesSection).getByText("Mask '#' · Last 4")).toBeInTheDocument();
    expect(
      within(rowRulesSection).queryByText(/mask_char=#, keep_last=4/i),
    ).not.toBeInTheDocument();
    expect(
      within(rowRulesSection).getByRole('button', {
        name: /^edit mrn override in row rule 1$/i,
      }),
    ).toHaveAttribute('aria-pressed', 'false');
  });

  it('omits stray dash badges on parameterless overrides and reconciles overrideTarget when deleting row rules', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });

    // Rule 1: exclude rule (index 0).
    await user.click(within(rowRulesSection).getByLabelText(/row rule expression/i));
    await user.paste("status = 'deleted'");
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    // Rule 2: override rule with `keep` action (index 1).
    await user.selectOptions(within(rowRulesSection).getByLabelText(/row rule kind/i), 'when');
    await user.click(within(rowRulesSection).getByLabelText(/row rule expression/i));
    await user.paste("region = 'EU'");
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override column/i), 'mrn');
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override action/i), 'redact');
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    // No stray dash badge on `redact` override.
    expect(within(rowRulesSection).getByText("when region = 'EU'")).toBeInTheDocument();
    expect(within(rowRulesSection).getByText('mrn → redact')).toBeInTheDocument();
    expect(within(rowRulesSection).queryByText('—')).not.toBeInTheDocument();

    // Open conditional override drawer on rule index 1 (`when region = 'EU'`).
    await user.click(
      within(rowRulesSection).getByRole('button', {
        name: /edit mrn override in row rule 2/i,
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: /configure conditional override/i });
    expect(within(dialog).getByLabelText(/when condition/i)).toHaveValue("region = 'EU'");

    // Delete preceding rule (index 0) while drawer is open: drawer stays bound to `when region = 'EU'` (now index 0).
    fireEvent.click(
      within(rowRulesSection).getByRole('button', {
        name: "Delete row rule exclude when status = 'deleted'",
      }),
    );
    const shiftedDialog = await screen.findByRole('dialog', {
      name: /configure conditional override/i,
    });
    expect(within(shiftedDialog).getByLabelText(/when condition/i)).toHaveValue("region = 'EU'");

    // Delete the active rule itself (now index 0): drawer closes cleanly.
    fireEvent.click(
      within(rowRulesSection).getByRole('button', {
        name: "Delete row rule when region = 'EU'",
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure conditional override/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('switches a table to Preserve destination, shows the notice, locks entity/column/row controls, and preserves saved rules on switch back', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const modeSelect = screen.getByRole('combobox', { name: /table mode for dbo\.patients/i });
    const entityTypeInput = screen.getByLabelText<HTMLInputElement>(/entity type/i);
    const initialEntityType = entityTypeInput.value;
    const mrnActionSelect = screen.getByRole<HTMLSelectElement>('combobox', {
      name: /action for mrn/i,
    });
    const initialMrnAction = mrnActionSelect.value;

    // Switch to Preserve destination.
    await user.selectOptions(modeSelect, 'preserve_destination');

    expect(screen.getByTestId('preserve-destination-notice')).toHaveTextContent(
      /leaves existing destination rows untouched/i,
    );
    expect(screen.getByText(/locked in preserve destination mode/i)).toBeInTheDocument();
    expect(screen.getAllByText(/^read-only$/i)).toHaveLength(2);

    const entitySection = screen.getByRole('region', { name: /entity binding · dbo\.patients/i });
    const columnSection = screen.getByRole('region', { name: /^column allow-list/i });
    const rowSection = screen.getByRole('region', { name: /^row rules$/i });
    for (const section of [entitySection, columnSection, rowSection]) {
      expect(section).not.toHaveClass('opacity-85');
      expect(section).toHaveClass('border-dashed', 'border-slate-300', 'bg-slate-50');
    }

    expect(entityTypeInput).toBeDisabled();
    expect(screen.getByLabelText(/key column/i)).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /allow column mrn/i })).toBeDisabled();
    expect(mrnActionSelect).toBeDisabled();
    expect(screen.getByRole('button', { name: /configure parameters for mrn/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.queryByRole('button', { name: /add rule/i })).not.toBeInTheDocument();

    // Switch back to De-identify: controls unlock and saved rules remain intact.
    await user.selectOptions(modeSelect, 'de_identify');

    expect(screen.queryByTestId('preserve-destination-notice')).not.toBeInTheDocument();
    for (const section of [entitySection, columnSection, rowSection]) {
      expect(section).not.toHaveClass('opacity-85');
      expect(section).not.toHaveClass('border-dashed');
      expect(section).toHaveClass('border-slate-200', 'bg-white');
    }
    expect(entityTypeInput).not.toBeDisabled();
    expect(entityTypeInput.value).toBe(initialEntityType);
    expect(mrnActionSelect).not.toBeDisabled();
    expect(mrnActionSelect.value).toBe(initialMrnAction);
    expect(screen.getByRole('button', { name: /add rule/i })).toBeInTheDocument();
  });

  it('restores keyboard focus to Filter columns when clearing filters via Enter or Space in TableRuleEditor and AllColumnsView', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');

    // TableRuleEditor: Enter on Clear filters restores focus to Filter columns input.
    const tableFilterInput = screen.getByLabelText(/^filter columns$/i);
    await user.click(tableFilterInput);
    await user.paste('mrn');

    const tableClearBtn = screen.getByRole('button', { name: /^clear filters$/i });
    tableClearBtn.focus();
    await user.keyboard('{Enter}');

    expect(screen.queryByRole('button', { name: /^clear filters$/i })).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(tableFilterInput).toHaveFocus();
    expect(tableFilterInput).toHaveValue('');

    // TableRuleEditor: Space on Clear filters also restores focus to Filter columns input.
    await user.paste('dob');
    const tableClearBtnSpace = screen.getByRole('button', { name: /^clear filters$/i });
    tableClearBtnSpace.focus();
    await user.keyboard(' ');

    expect(screen.queryByRole('button', { name: /^clear filters$/i })).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(tableFilterInput).toHaveFocus();
    expect(tableFilterInput).toHaveValue('');

    // Switch to All Columns mode and verify Enter and Space on Clear filters.
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('switch', { name: /include table dbo\.Encounters/i });
    await user.click(within(tableList).getByRole('button', { name: /^all columns$/i }));

    const allColsFilterInput = screen.getByLabelText(/^filter columns$/i);
    await user.click(allColsFilterInput);
    await user.paste('patient_id');

    const allColsClearBtn = screen.getByRole('button', { name: /^clear filters$/i });
    allColsClearBtn.focus();
    await user.keyboard('{Enter}');

    expect(screen.queryByRole('button', { name: /^clear filters$/i })).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(allColsFilterInput).toHaveFocus();
    expect(allColsFilterInput).toHaveValue('');

    await user.paste('mrn');
    const allColsClearBtnSpace = screen.getByRole('button', { name: /^clear filters$/i });
    allColsClearBtnSpace.focus();
    await user.keyboard(' ');

    expect(screen.queryByRole('button', { name: /^clear filters$/i })).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    expect(allColsFilterInput).toHaveFocus();
    expect(allColsFilterInput).toHaveValue('');
  });

  it('aligns row-rule override button accessible name with visible text and toggles aria-pressed in editable mode', async () => {
    const user = userEvent.setup();
    const stewardSession = issueMockSession('alex.steward');
    const policyId = '00000000-0000-4000-8008-000000000001';
    const exportRes = await fetch(`${API_BASE}/policies/${policyId}/export?version=3`, {
      headers: { Authorization: `Bearer ${stewardSession.accessToken}` },
    });
    const exportBody = (await exportRes.json()) as {
      version: {
        definition: {
          tables: Array<{
            schema_name: string;
            table_name: string;
            rows: Array<{ when?: string; column_overrides: Record<string, string> }>;
          }>;
        };
      };
    };
    const patients = exportBody.version.definition.tables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
    );
    if (patients) {
      patients.rows = [
        { when: "region = 'EU'", column_overrides: { mrn: 'redact' } },
        { when: "region = 'UK'", column_overrides: { mrn: 'redact', patient_id: 'null' } },
      ];
    }
    server.use(http.get(`${API_BASE}/policies/:id/export`, () => HttpResponse.json(exportBody)));

    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });

    // Single-override row rule: visible text "Edit" is an exact prefix of aria-label.
    const singleBtn = within(rowRulesSection).getByRole('button', {
      name: 'Edit mrn override in row rule 1',
    });
    expect(singleBtn).toHaveTextContent(/^Edit$/);
    expect(singleBtn.getAttribute('aria-label')?.startsWith(singleBtn.textContent.trim())).toBe(
      true,
    );
    expect(singleBtn).toHaveAttribute('aria-pressed', 'false');

    // Multi-override row rule: visible text "Edit <col>" is an exact prefix of aria-label.
    const multiMrnBtn = within(rowRulesSection).getByRole('button', {
      name: 'Edit mrn override in row rule 2',
    });
    expect(multiMrnBtn).toHaveTextContent(/^Edit mrn$/);
    expect(multiMrnBtn.getAttribute('aria-label')?.startsWith(multiMrnBtn.textContent.trim())).toBe(
      true,
    );
    expect(multiMrnBtn).toHaveAttribute('aria-pressed', 'false');

    const multiPatientBtn = within(rowRulesSection).getByRole('button', {
      name: 'Edit patient_id override in row rule 2',
    });
    expect(multiPatientBtn).toHaveTextContent(/^Edit patient_id$/);
    expect(
      multiPatientBtn.getAttribute('aria-label')?.startsWith(multiPatientBtn.textContent.trim()),
    ).toBe(true);
    expect(multiPatientBtn).toHaveAttribute('aria-pressed', 'false');

    // Opening and re-clicking the same button toggles aria-pressed true -> false.
    await user.click(singleBtn);
    expect(
      await screen.findByRole('dialog', { name: /configure conditional override/i }),
    ).toBeInTheDocument();
    expect(singleBtn).toHaveAttribute('aria-pressed', 'true');
    expect(multiMrnBtn).toHaveAttribute('aria-pressed', 'false');

    await user.click(singleBtn);
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure conditional override/i }),
      ).not.toBeInTheDocument();
    });
    expect(singleBtn).toHaveAttribute('aria-pressed', 'false');

    // Switching directly between two override buttons updates aria-pressed on both.
    await user.click(multiMrnBtn);
    expect(
      await screen.findByRole('dialog', { name: /configure conditional override/i }),
    ).toBeInTheDocument();
    expect(multiMrnBtn).toHaveAttribute('aria-pressed', 'true');
    expect(multiPatientBtn).toHaveAttribute('aria-pressed', 'false');

    await user.click(multiPatientBtn);
    expect(multiMrnBtn).toHaveAttribute('aria-pressed', 'false');
    expect(multiPatientBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('uses View prefix and toggles aria-pressed on row-rule override buttons in read-only mode', async () => {
    const user = userEvent.setup();
    const viewerSession = issueMockSession('pat.viewer');
    const policyId = '00000000-0000-4000-8008-000000000001';
    const exportRes = await fetch(`${API_BASE}/policies/${policyId}/export?version=3`, {
      headers: { Authorization: `Bearer ${viewerSession.accessToken}` },
    });
    const exportBody = (await exportRes.json()) as {
      version: {
        definition: {
          tables: Array<{
            schema_name: string;
            table_name: string;
            rows: Array<{ when?: string; column_overrides: Record<string, string> }>;
          }>;
        };
      };
    };
    const patients = exportBody.version.definition.tables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
    );
    if (patients) {
      patients.rows = [
        { when: "region = 'EU'", column_overrides: { mrn: 'redact' } },
        { when: "region = 'UK'", column_overrides: { mrn: 'redact', patient_id: 'null' } },
      ];
    }
    server.use(http.get(`${API_BASE}/policies/:id/export`, () => HttpResponse.json(exportBody)));

    renderAppAs('pat.viewer', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });

    const singleViewBtn = within(rowRulesSection).getByRole('button', {
      name: 'View mrn override in row rule 1',
    });
    expect(singleViewBtn).toHaveTextContent(/^View$/);
    expect(
      singleViewBtn.getAttribute('aria-label')?.startsWith(singleViewBtn.textContent.trim()),
    ).toBe(true);
    expect(singleViewBtn).toHaveAttribute('aria-pressed', 'false');

    const multiMrnViewBtn = within(rowRulesSection).getByRole('button', {
      name: 'View mrn override in row rule 2',
    });
    expect(multiMrnViewBtn).toHaveTextContent(/^View mrn$/);
    expect(
      multiMrnViewBtn.getAttribute('aria-label')?.startsWith(multiMrnViewBtn.textContent.trim()),
    ).toBe(true);
    expect(multiMrnViewBtn).toHaveAttribute('aria-pressed', 'false');

    const multiPatientViewBtn = within(rowRulesSection).getByRole('button', {
      name: 'View patient_id override in row rule 2',
    });
    expect(multiPatientViewBtn).toHaveTextContent(/^View patient_id$/);
    expect(
      multiPatientViewBtn
        .getAttribute('aria-label')
        ?.startsWith(multiPatientViewBtn.textContent.trim()),
    ).toBe(true);
    expect(multiPatientViewBtn).toHaveAttribute('aria-pressed', 'false');

    // Clicking toggles aria-pressed in read-only mode as well.
    await user.click(singleViewBtn);
    expect(singleViewBtn).toHaveAttribute('aria-pressed', 'true');
    await user.click(singleViewBtn);
    expect(singleViewBtn).toHaveAttribute('aria-pressed', 'false');
  });

  it('gates privacy-summary POST on staggered export and snapshot loads and dispatches once per policy with settled definition and snapshot_id', async () => {
    const user = userEvent.setup();
    const policyId = POLICY_CLINICAL;
    const connectionId = CONN_CLINICAL;
    const expectedSnapshotId = SNAP_CLINICAL_FULL;
    const claimsPolicyId = '00000000-0000-4000-8008-000000000002';

    const createDeferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    const exportGate = createDeferred<void>();
    const snapshotsGate = createDeferred<void>();
    let exportRequested = false;
    let snapshotsRequested = false;

    const clinicalPrivacyPosts: PolicyPrivacySummaryRequest[] = [];
    const claimsPrivacyPosts: PolicyPrivacySummaryRequest[] = [];

    const makeSummary = (pid: string, snapshotId: string | null): PolicyPrivacySummaryResponse => ({
      policy_id: pid,
      snapshot_id: snapshotId,
      environment: 'lower-env',
      total_columns: 8,
      at_risk_columns: 1,
      protected_columns: 5,
      not_sensitive_columns: 2,
      at_risk_pct: 12.5,
      protected_pct: 62.5,
      not_sensitive_pct: 25,
      total_recommendations: 1,
      tables: [],
      columns: [],
      recommendation_groups: [],
      similar_column_groups: [],
    });

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/export`, async ({ request }) => {
        exportRequested = true;
        await exportGate.promise;
        const url = new URL(request.url);
        const ver = Number(url.searchParams.get('version') ?? '3');
        const payload: PolicyExport = {
          export_version: '1',
          policy: {
            id: policyId,
            name: 'Lower-Env Clinical De-ID',
            description: 'Clinical lower-env policy',
            connection_id: connectionId,
            sink_id: SINK_ICEBERG,
            environment: 'lower-env',
            target_mode: 'lake',
            latest_version: 3,
            latest_version_state: 'draft',
            latest_approved_version: 2,
            archived_at: null,
            archived_by: null,
            created_by: MOCK_USERS[1]!.id,
            created_at: '2026-12-01T00:00:00Z',
          },
          version: {
            id: `00000000-0000-4000-8009-00000000000${ver}`,
            policy_id: policyId,
            version: ver,
            state: ver === 2 ? 'approved' : 'draft',
            definition: {
              tables: [
                {
                  schema_name: 'dbo',
                  table_name: 'Patients',
                  columns: [{ column: 'ssn', action: 'redact', classification: 'phi.direct' }],
                  rows: [],
                },
              ],
            },
            definition_hash: `hash-v${ver}`,
            author_id: MOCK_USERS[1]!.id,
            created_at: '2026-12-01T00:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          approvals: [],
        };
        return HttpResponse.json(payload);
      }),
      http.get(`${API_BASE}/connections/${connectionId}/snapshots`, async () => {
        snapshotsRequested = true;
        await snapshotsGate.promise;
        return HttpResponse.json([
          {
            id: expectedSnapshotId,
            connection_id: connectionId,
            snapshot_key: 'clinical_2026_12_23.bak',
            discovered_at: '2026-12-23T00:00:00Z',
            table_count: 2,
            column_count: 8,
            engine_version: 'SQL Server 2022',
            source_size_bytes: 102400,
          },
        ]);
      }),
      http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, async ({ request }) => {
        const body = (await request.clone().json()) as PolicyPrivacySummaryRequest;
        clinicalPrivacyPosts.push(body);
        return HttpResponse.json(makeSummary(policyId, body.snapshot_id ?? null));
      }),
      http.post(`${API_BASE}/policies/${claimsPolicyId}/privacy-summary`, async ({ request }) => {
        const body = (await request.clone().json()) as PolicyPrivacySummaryRequest;
        claimsPrivacyPosts.push(body);
        return HttpResponse.json(makeSummary(claimsPolicyId, body.snapshot_id ?? null));
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await waitFor(() => {
      expect(exportRequested).toBe(true);
      expect(snapshotsRequested).toBe(true);
    });

    // While both upstream queries are pending: loading strip is shown and ZERO privacy-summary POSTs have fired.
    expect(screen.getByTestId('privacy-hub-strip')).toHaveTextContent(
      /computing protection coverage/i,
    );
    expect(clinicalPrivacyPosts).toHaveLength(0);

    // Stagger step 1: resolve version export while snapshots are still pending -> still ZERO privacy-summary POSTs.
    exportGate.resolve();
    await screen.findByText('v3');
    expect(screen.getByTestId('privacy-hub-strip')).toHaveTextContent(
      /computing protection coverage/i,
    );
    expect(clinicalPrivacyPosts).toHaveLength(0);

    // Stagger step 2: resolve snapshots -> exactly ONE privacy-summary POST fires with settled definition + snapshot_id.
    snapshotsGate.resolve();
    await waitFor(() => {
      expect(screen.getByTestId('privacy-hub-at-risk-metric')).toHaveTextContent('1 At-Risk');
    });
    expect(clinicalPrivacyPosts).toHaveLength(1);
    expect(clinicalPrivacyPosts[0]?.definition).toBeDefined();
    expect(clinicalPrivacyPosts[0]?.snapshot_id).toBe(expectedSnapshotId);

    // Policy switch to Claims Sandbox Subset also dispatches at most ONE privacy-summary POST.
    const claimsExportGate = createDeferred<void>();
    const claimsSnapshotsGate = createDeferred<void>();
    server.use(
      http.get(`${API_BASE}/policies/${claimsPolicyId}/export`, async () => {
        await claimsExportGate.promise;
        const payload: PolicyExport = {
          export_version: '1',
          policy: {
            id: claimsPolicyId,
            name: 'Claims Sandbox Subset',
            description: 'Claims subset policy',
            connection_id: CONN_CLAIMS,
            sink_id: SINK_ICEBERG,
            environment: 'lower-env',
            target_mode: 'lake',
            latest_version: 1,
            latest_version_state: 'draft',
            latest_approved_version: null,
            archived_at: null,
            archived_by: null,
            created_by: MOCK_USERS[1]!.id,
            created_at: '2026-12-01T00:00:00Z',
          },
          version: {
            id: '00000000-0000-4000-8009-000000000010',
            policy_id: claimsPolicyId,
            version: 1,
            state: 'draft',
            definition: {
              tables: [
                {
                  schema_name: 'public',
                  table_name: 'claims',
                  columns: [{ column: 'claim_id', action: 'keep', classification: 'public' }],
                  rows: [],
                },
              ],
            },
            definition_hash: 'claims-hash-v1',
            author_id: MOCK_USERS[1]!.id,
            created_at: '2026-12-01T00:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          approvals: [],
        };
        return HttpResponse.json(payload);
      }),
      http.get(`${API_BASE}/connections/${CONN_CLAIMS}/snapshots`, async () => {
        await claimsSnapshotsGate.promise;
        return HttpResponse.json([
          {
            id: '00000000-0000-4000-8003-000000000002',
            connection_id: CONN_CLAIMS,
            snapshot_key: 'claims_2026_12_23',
            discovered_at: '2026-12-23T00:00:00Z',
            table_count: 1,
            column_count: 4,
            engine_version: 'PostgreSQL 16',
            source_size_bytes: 51200,
          },
        ]);
      }),
    );

    const policiesAside = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(policiesAside).getByRole('button', { name: /claims sandbox subset/i }));
    await screen.findByRole('heading', { name: /claims sandbox subset/i });
    expect(claimsPrivacyPosts).toHaveLength(0);

    claimsSnapshotsGate.resolve();
    await act(async () => {
      await Promise.resolve();
    });
    expect(claimsPrivacyPosts).toHaveLength(0);

    claimsExportGate.resolve();
    await waitFor(() => {
      expect(claimsPrivacyPosts).toHaveLength(1);
    });
    expect(claimsPrivacyPosts[0]?.definition).toBeDefined();
    expect(claimsPrivacyPosts[0]?.snapshot_id).toBe('00000000-0000-4000-8003-000000000002');
  });

  it('resolves privacy summary without hanging for latest_version === 0, empty snapshots, errored snapshots, restored drafts, and historical versions', async () => {
    const user = userEvent.setup();
    const policyId = POLICY_CLINICAL;
    const connectionId = CONN_CLINICAL;
    const expectedSnapshotId = SNAP_CLINICAL_FULL;

    const makeSummary = (snapshotId: string | null): PolicyPrivacySummaryResponse => ({
      policy_id: policyId,
      snapshot_id: snapshotId,
      environment: 'lower-env',
      total_columns: 4,
      at_risk_columns: 0,
      protected_columns: 4,
      not_sensitive_columns: 0,
      at_risk_pct: 0,
      protected_pct: 100,
      not_sensitive_pct: 0,
      total_recommendations: 0,
      tables: [],
      columns: [],
      recommendation_groups: [],
      similar_column_groups: [],
    });

    // Edge case 1: policy.latest_version === 0
    {
      const posts: PolicyPrivacySummaryRequest[] = [];
      server.use(
        http.get(`${API_BASE}/policies`, () =>
          HttpResponse.json([
            {
              id: policyId,
              name: 'Empty New Policy',
              description: 'No versions yet',
              connection_id: connectionId,
              sink_id: SINK_ICEBERG,
              environment: 'lower-env',
              target_mode: 'lake',
              latest_version: 0,
              latest_version_state: null,
              latest_approved_version: null,
              archived_at: null,
              archived_by: null,
              created_by: MOCK_USERS[1]!.id,
              created_at: '2026-12-01T00:00:00Z',
            },
          ]),
        ),
        http.get(`${API_BASE}/policies/${policyId}/versions`, () => HttpResponse.json([])),
        http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, async ({ request }) => {
          const body = (await request.clone().json()) as PolicyPrivacySummaryRequest;
          posts.push(body);
          return HttpResponse.json(makeSummary(body.snapshot_id ?? null));
        }),
      );

      const view = renderAppAs('alex.steward', 'policies');
      await screen.findByRole('heading', { name: 'Empty New Policy' });
      await waitFor(() =>
        expect(screen.getByTestId('privacy-hub-all-protected')).toBeInTheDocument(),
      );
      expect(posts).toHaveLength(1);
      expect(posts[0]?.snapshot_id).toBeTruthy();
      view.unmount();
      server.resetHandlers();
    }

    // Edge case 2: empty snapshots array []
    {
      const posts: PolicyPrivacySummaryRequest[] = [];
      server.use(
        http.get(`${API_BASE}/connections/${connectionId}/snapshots`, () => HttpResponse.json([])),
        http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, async ({ request }) => {
          const body = (await request.clone().json()) as PolicyPrivacySummaryRequest;
          posts.push(body);
          return HttpResponse.json(makeSummary(body.snapshot_id ?? null));
        }),
      );

      const view = renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');
      await waitFor(() =>
        expect(screen.getByTestId('privacy-hub-all-protected')).toBeInTheDocument(),
      );
      expect(posts).toHaveLength(1);
      expect(posts[0]?.definition).toBeDefined();
      expect(posts[0]?.snapshot_id).toBeNull();
      view.unmount();
      server.resetHandlers();
    }

    // Edge case 3: errored snapshotsQuery (HTTP 500)
    {
      const posts: PolicyPrivacySummaryRequest[] = [];
      server.use(
        http.get(`${API_BASE}/connections/${connectionId}/snapshots`, () =>
          HttpResponse.json({ error: 'upstream_failure' }, { status: 500 }),
        ),
        http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, async ({ request }) => {
          const body = (await request.clone().json()) as PolicyPrivacySummaryRequest;
          posts.push(body);
          return HttpResponse.json(makeSummary(body.snapshot_id ?? null));
        }),
      );

      const view = renderAppAs('alex.steward', 'policies');
      await screen.findByText('v3');
      await waitFor(() =>
        expect(screen.getByTestId('privacy-hub-all-protected')).toBeInTheDocument(),
      );
      expect(posts).toHaveLength(1);
      expect(posts[0]?.definition).toBeDefined();
      expect(posts[0]?.snapshot_id).toBeNull();
      view.unmount();
      server.resetHandlers();
    }

    // Edge case 4: restored sessionStorage draft (dirty === true) with delayed snapshots
    {
      const alexUser = MOCK_USERS.find((u) => u.username === 'alex.steward')!;
      savePolicyDraft(alexUser.id, null, {
        policyId,
        policyName: 'Lower-Env Clinical De-ID',
        baseVersionId: '00000000-0000-4000-8009-000000000003',
        baseVersionNumber: 3,
        draft: {
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              columns: [{ column: 'ssn', action: 'null', classification: 'phi.direct' }],
              rows: [],
            },
          ],
        },
        updatedAt: '2026-12-23T00:00:00Z',
      });

      let resolveSnapshots!: () => void;
      const snapshotsGate = new Promise<void>((r) => {
        resolveSnapshots = r;
      });
      const posts: PolicyPrivacySummaryRequest[] = [];

      server.use(
        http.get(`${API_BASE}/connections/${connectionId}/snapshots`, async () => {
          await snapshotsGate;
          return HttpResponse.json([
            {
              id: expectedSnapshotId,
              connection_id: connectionId,
              snapshot_key: 'clinical_2026_12_23.bak',
              discovered_at: '2026-12-23T00:00:00Z',
              table_count: 1,
              column_count: 1,
              engine_version: 'SQL Server 2022',
              source_size_bytes: 1024,
            },
          ]);
        }),
        http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, async ({ request }) => {
          const body = (await request.clone().json()) as PolicyPrivacySummaryRequest;
          posts.push(body);
          return HttpResponse.json(makeSummary(body.snapshot_id ?? null));
        }),
      );

      const view = renderAppAs('alex.steward', 'policies');
      await screen.findByText(/unsaved changes/i);
      expect(posts).toHaveLength(0);

      resolveSnapshots();
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]?.snapshot_id).toBe(expectedSnapshotId);
      expect(posts[0]?.definition?.tables[0]?.columns[0]?.action).toBe('null');
      view.unmount();
      window.sessionStorage.clear();
      server.resetHandlers();
    }

    // Edge case 5: historical version selection waits for versionQuery to settle before posting
    {
      let resolveHistoryExport!: () => void;
      const historyExportGate = new Promise<void>((r) => {
        resolveHistoryExport = r;
      });
      const posts: PolicyPrivacySummaryRequest[] = [];

      server.use(
        http.get(`${API_BASE}/policies/${policyId}/export`, async ({ request }) => {
          const url = new URL(request.url);
          const ver = Number(url.searchParams.get('version') ?? '3');
          if (ver === 2) {
            await historyExportGate;
          }
          const payload: PolicyExport = {
            export_version: '1',
            policy: {
              id: policyId,
              name: 'Lower-Env Clinical De-ID',
              description: 'Clinical policy',
              connection_id: connectionId,
              sink_id: SINK_ICEBERG,
              environment: 'lower-env',
              target_mode: 'lake',
              latest_version: 3,
              latest_version_state: 'draft',
              latest_approved_version: 2,
              archived_at: null,
              archived_by: null,
              created_by: MOCK_USERS[1]!.id,
              created_at: '2026-12-01T00:00:00Z',
            },
            version: {
              id: `00000000-0000-4000-8009-00000000000${ver}`,
              policy_id: policyId,
              version: ver,
              state: ver === 2 ? 'approved' : 'draft',
              definition: {
                tables: [
                  {
                    schema_name: 'dbo',
                    table_name: 'Patients',
                    columns: [
                      {
                        column: 'ssn',
                        action: ver === 2 ? 'tokenize' : 'redact',
                        classification: 'phi.direct',
                      },
                    ],
                    rows: [],
                  },
                ],
              },
              definition_hash: `hash-v${ver}`,
              author_id: MOCK_USERS[1]!.id,
              created_at: '2026-12-01T00:00:00Z',
              submitted_at: null,
              finalized_at: null,
            },
            approvals: [],
          };
          return HttpResponse.json(payload);
        }),
        http.post(`${API_BASE}/policies/${policyId}/privacy-summary`, async ({ request }) => {
          const body = (await request.clone().json()) as PolicyPrivacySummaryRequest;
          posts.push(body);
          return HttpResponse.json(makeSummary(body.snapshot_id ?? null));
        }),
      );

      const view = renderAppAs('alex.steward', 'policies');
      await waitFor(() => expect(posts).toHaveLength(1));

      const versionSelect = screen.getByRole('combobox', { name: /policy version/i });
      await user.selectOptions(versionSelect, '2');
      // Still 1 POST while historical v2 export is loading.
      expect(posts).toHaveLength(1);

      resolveHistoryExport();
      await waitFor(() => expect(posts).toHaveLength(2));
      expect(posts[1]?.version).toBe(2);
      expect(posts[1]?.definition?.tables[0]?.columns[0]?.action).toBe('tokenize');
      expect(posts[1]?.snapshot_id).toBeTruthy();
      view.unmount();
    }
  });

  it('gates subset-estimate POST on staggered snapshot resolution so it fires once with resolved snapshot_id', async () => {
    const policyId = POLICY_CLINICAL;
    const connectionId = CONN_CLINICAL;
    const expectedSnapshotId = SNAP_CLINICAL_FULL;

    let resolveSnapshots!: () => void;
    const snapshotsGate = new Promise<void>((r) => {
      resolveSnapshots = r;
    });
    const subsetEstimatePosts: PolicySubsetEstimateRequest[] = [];

    const estimateResponse: PolicySubsetEstimateResponse = {
      policy_id: policyId,
      snapshot_id: expectedSnapshotId,
      provenance: 'catalog_heuristic',
      calibrated_run_id: null,
      subsetting_enabled: true,
      wave_count: 1,
      tables_with_missing_stats: 0,
      total_source_rows: 1000,
      total_estimated_output_rows: 100,
      total_source_bytes: 10000,
      total_estimated_output_bytes: 1000,
      row_reduction_pct: 90,
      byte_reduction_pct: 90,
      caveats: [],
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          table_ref: 'dbo.Patients',
          wave_index: 0,
          mode: 'de_identify',
          role: 'root',
          source_rows: 1000,
          estimated_output_rows: 100,
          source_bytes: 10000,
          estimated_output_bytes: 1000,
          row_retention_pct: 10,
          calibrated: false,
        },
      ],
    };

    server.use(
      http.get(`${API_BASE}/policies/${policyId}/export`, () => {
        const payload: PolicyExport = {
          export_version: '1',
          policy: {
            id: policyId,
            name: 'Lower-Env Clinical De-ID',
            description: 'Clinical policy with subsetting',
            connection_id: connectionId,
            sink_id: SINK_ICEBERG,
            environment: 'lower-env',
            target_mode: 'lake',
            latest_version: 3,
            latest_version_state: 'draft',
            latest_approved_version: 2,
            archived_at: null,
            archived_by: null,
            created_by: MOCK_USERS[1]!.id,
            created_at: '2026-12-01T00:00:00Z',
          },
          version: {
            id: '00000000-0000-4000-8009-000000000003',
            policy_id: policyId,
            version: 3,
            state: 'draft',
            definition: {
              tables: [
                {
                  schema_name: 'dbo',
                  table_name: 'Patients',
                  mode: 'de_identify',
                  columns: [{ column: 'patient_id', action: 'keep', classification: 'public' }],
                  rows: [],
                },
              ],
              subsetting: {
                targets: [
                  {
                    target_schema: 'dbo',
                    target_table: 'Patients',
                    sample_percent: 10,
                    root_predicate: null,
                  },
                ],
                seed_ref: 'clinical-seed-v1',
                lookup_mode: 'full',
                cycle_break_edges: [],
              },
            },
            definition_hash: 'hash-v3-subset',
            author_id: MOCK_USERS[1]!.id,
            created_at: '2026-12-01T00:00:00Z',
            submitted_at: null,
            finalized_at: null,
          },
          approvals: [],
        };
        return HttpResponse.json(payload);
      }),
      http.get(`${API_BASE}/connections/${connectionId}/snapshots`, async () => {
        await snapshotsGate;
        return HttpResponse.json([
          {
            id: expectedSnapshotId,
            connection_id: connectionId,
            snapshot_key: 'clinical_2026_12_23.bak',
            discovered_at: '2026-12-23T00:00:00Z',
            table_count: 1,
            column_count: 1,
            engine_version: 'SQL Server 2022',
            source_size_bytes: 10000,
          },
        ]);
      }),
      http.post(`${API_BASE}/policies/${policyId}/subset-estimate`, async ({ request }) => {
        const body = (await request.clone().json()) as PolicySubsetEstimateRequest;
        subsetEstimatePosts.push(body);
        return HttpResponse.json(estimateResponse);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    // Export resolves first and renders the subsetting cascade preview, but snapshots are still loading.
    await screen.findByTestId('fk-cascade-preview');
    expect(subsetEstimatePosts).toHaveLength(0);

    // Resolve snapshots -> exactly ONE subset-estimate POST fires with resolved snapshot_id.
    resolveSnapshots();
    await waitFor(() => {
      expect(screen.getByTestId('subset-volume-summary')).toBeInTheDocument();
    });
    expect(subsetEstimatePosts).toHaveLength(1);
    expect(subsetEstimatePosts[0]?.snapshot_id).toBe(expectedSnapshotId);
  });

  it('renders distinct severity icons, visible labels, sr-only context, and wrapping layout for sidebar drift badges', async () => {
    const breakingKey = 'dbo.PatientsWithVeryLongClinicalTableName';
    const nonBreakingKey = 'dbo.Encounters';
    const pluralBreakingKey = 'dbo.LabResults';

    render(
      <PolicyTableSidebarList
        filteredTableKeys={[breakingKey, nonBreakingKey, pluralBreakingKey]}
        tableSearch=""
        atRiskOnly={false}
        includedTableModeByKey={
          new Map([
            [breakingKey, 'truncate'],
            [nonBreakingKey, 'de_identify'],
            [pluralBreakingKey, 'de_identify'],
          ])
        }
        unresolvedDriftSummaryByTable={
          new Map([
            [breakingKey, { count: 1, hasBreaking: true }],
            [nonBreakingKey, { count: 2, hasBreaking: false }],
            [pluralBreakingKey, { count: 3, hasBreaking: true }],
          ])
        }
        tablePrivacyByRef={
          new Map([
            [breakingKey, { atRisk: 2, atRiskColumns: new Set(['col_a', 'col_b']) }],
            [nonBreakingKey, { atRisk: 0, atRiskColumns: new Set() }],
            [pluralBreakingKey, { atRisk: 0, atRiskColumns: new Set() }],
          ])
        }
        activeTableKey={breakingKey}
        editable
        onToggleTable={vi.fn()}
        onSelectTable={vi.fn()}
      />,
    );

    // Breaking singular drift row (combined with Truncate and at-risk badges)
    const breakingBadge = screen.getByTestId(`table-drift-badge-${breakingKey}`);
    expect(breakingBadge.tagName).toBe('BUTTON');
    expect(breakingBadge).not.toHaveAttribute('title');
    expect(breakingBadge).toHaveClass('border-rose-600', 'bg-rose-100', 'text-rose-800');

    const user = userEvent.setup();
    breakingBadge.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('dialog', { name: `Schema drift details for ${breakingKey}` }),
    ).toHaveTextContent('1 unresolved schema change (breaking)');
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: `Schema drift details for ${breakingKey}` }),
    ).not.toBeInTheDocument();
    expect(breakingBadge).toHaveFocus();

    const breakingIcon = breakingBadge.querySelector('svg');
    expect(breakingIcon).not.toBeNull();
    expect(breakingIcon).toHaveAttribute('aria-hidden', 'true');

    const breakingVisibleLabel = within(breakingBadge).getByText('breaking');
    expect(breakingVisibleLabel).toHaveAttribute('aria-hidden', 'true');

    const breakingSrOnly = breakingBadge.querySelector('.sr-only');
    expect(breakingSrOnly).not.toBeNull();
    expect(breakingSrOnly).toHaveTextContent(/^unresolved schema change \(breaking\)$/);
    expect(breakingSrOnly?.textContent).not.toMatch(/\b1\b/);

    // Non-breaking plural drift row
    const nonBreakingBadge = screen.getByTestId(`table-drift-badge-${nonBreakingKey}`);
    expect(nonBreakingBadge.tagName).toBe('BUTTON');
    expect(nonBreakingBadge).not.toHaveAttribute('title');
    expect(nonBreakingBadge).toHaveClass('border-amber-600', 'bg-amber-100', 'text-amber-900');

    nonBreakingBadge.focus();
    await user.keyboard(' ');
    expect(
      screen.getByRole('dialog', { name: `Schema drift details for ${nonBreakingKey}` }),
    ).toHaveTextContent('2 unresolved schema changes');
    await user.keyboard('{Escape}');
    expect(nonBreakingBadge).toHaveFocus();

    const nonBreakingIcon = nonBreakingBadge.querySelector('svg');
    expect(nonBreakingIcon).not.toBeNull();
    expect(nonBreakingIcon).toHaveAttribute('aria-hidden', 'true');
    // Breaking (AlertTriangle) and non-breaking (GitCompare) render distinct SVG icons.
    expect(breakingIcon?.innerHTML).not.toBe(nonBreakingIcon?.innerHTML);

    const nonBreakingVisibleLabel = within(nonBreakingBadge).getByText('drift');
    expect(nonBreakingVisibleLabel).toHaveAttribute('aria-hidden', 'true');

    const nonBreakingSrOnly = nonBreakingBadge.querySelector('.sr-only');
    expect(nonBreakingSrOnly).not.toBeNull();
    expect(nonBreakingSrOnly).toHaveTextContent(/^unresolved schema changes$/);
    expect(nonBreakingSrOnly?.textContent).not.toMatch(/\b2\b/);

    // Breaking plural drift row
    const pluralBreakingBadge = screen.getByTestId(`table-drift-badge-${pluralBreakingKey}`);
    expect(pluralBreakingBadge.tagName).toBe('BUTTON');
    expect(pluralBreakingBadge).not.toHaveAttribute('title');
    expect(pluralBreakingBadge.querySelector('.sr-only')).toHaveTextContent(
      /^unresolved schema changes \(breaking\)$/,
    );
    pluralBreakingBadge.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('dialog', { name: `Schema drift details for ${pluralBreakingKey}` }),
    ).toHaveTextContent('3 unresolved schema changes (breaking)');
    await user.keyboard('{Escape}');
    expect(pluralBreakingBadge).toHaveFocus();

    // Table selection button allows wrapping when Truncate, at-risk, and drift badges appear together.
    const breakingTableButton = screen.getByRole('button', { name: breakingKey });
    expect(breakingTableButton).toHaveClass('min-w-0', 'wrap-break-word');
  });

  it('enforces per-row lock state in All Columns, skips preserved tables on bulk actions, and supports Hide preserved tables filter', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('switch', { name: /include table dbo\.Encounters/i });

    // Switch dbo.Patients to preserve_destination mode.
    const modeSelect = screen.getByRole('combobox', { name: /table mode for dbo\.patients/i });
    await user.selectOptions(modeSelect, 'preserve_destination');

    // Switch to All Columns mode.
    await user.click(within(tableList).getByRole('button', { name: /^all columns$/i }));
    const grid = screen.getByTestId('policy-all-columns-grid');

    // Filter to patient_id across included tables (dbo.Patients is preserved, dbo.Encounters is editable).
    const colFilter = screen.getByLabelText(/^filter columns$/i);
    await user.click(colFilter);
    await user.paste('mrn');
    await user.click(screen.getByLabelText(/included tables only/i));

    // Locked row dbo.Patients.mrn shows Preserved badge and disables Allow, Classification, Action, Key name, and Parameters.
    const mrnRow = within(grid)
      .getByRole('checkbox', { name: 'Allow column dbo.Patients.mrn' })
      .closest('[role="row"]');
    expect(mrnRow).not.toBeNull();
    expect(within(mrnRow as HTMLElement).getByText('Preserved')).toBeInTheDocument();

    const mrnAllow = within(grid).getByRole('checkbox', { name: 'Allow column dbo.Patients.mrn' });
    const mrnClass = within(grid).getByLabelText('Classification for dbo.Patients.mrn');
    const mrnAction = within(grid).getByLabelText('Action for dbo.Patients.mrn');
    const mrnKey = within(grid).getByLabelText('Key name for dbo.Patients.mrn');
    const mrnParams = within(grid).getByRole('button', {
      name: /configure parameters for dbo\.patients\.mrn/i,
    });
    const mrnPreview = within(grid).getByRole('button', { name: 'Preview dbo.Patients.mrn' });

    expect(mrnAllow).toBeDisabled();
    expect(mrnAllow).not.toHaveAttribute('title');
    expect(mrnAllow).toHaveAccessibleDescription(/preserve destination/i);
    expect(mrnClass).toBeDisabled();
    expect(mrnClass).not.toHaveAttribute('title');
    expect(mrnClass).toHaveAccessibleDescription(/preserve destination/i);
    expect(mrnAction).toBeDisabled();
    expect(mrnAction).not.toHaveAttribute('title');
    expect(mrnAction).toHaveAccessibleDescription(/preserve destination/i);
    expect(mrnKey).toBeDisabled();
    expect(mrnKey).not.toHaveAttribute('title');
    expect(mrnKey).toHaveAccessibleDescription(/preserve destination/i);
    expect(mrnParams).toHaveAttribute('aria-disabled', 'true');
    expect(mrnParams).not.toHaveAttribute('title');
    expect(mrnParams).toHaveAccessibleDescription(/preserve destination/i);
    // Preview button remains active on preserved tables.
    expect(mrnPreview).toBeEnabled();

    // Selecting only preserved row shows guardrail note and bulk Deny/Apply/Allow skip without mutating.
    await user.click(
      within(grid).getByRole('checkbox', { name: 'Select column dbo.Patients.mrn' }),
    );
    const preservedNote = screen.getByTestId('preserved-tables-guardrail-note');
    expect(preservedNote).toHaveAttribute('role', 'status');
    expect(preservedNote).toHaveAttribute('aria-live', 'polite');
    expect(preservedNote).toHaveTextContent(
      /1 selected column belongs to preserved tables and will be skipped\./i,
    );

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const initialMrnAction = (mrnAction as HTMLSelectElement).value;
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'redact');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
    expect(mrnAction).toHaveValue(initialMrnAction);

    await user.click(within(bulkBar).getByRole('button', { name: /^deny$/i }));
    expect(mrnAllow).toBeChecked();

    await user.click(within(bulkBar).getByRole('button', { name: /^allow$/i }));
    expect(mrnAllow).toBeChecked();

    // Filter to patient_id (present in both preserved dbo.Patients and editable dbo.Encounters).
    await user.clear(colFilter);
    await user.click(colFilter);
    await user.paste('patient_id');

    const selectAllCb = within(grid).getByRole('checkbox', { name: /select all visible columns/i });
    await user.click(selectAllCb);
    expect(within(bulkBar).getByText('2 selected')).toBeInTheDocument();
    expect(screen.getByTestId('preserved-tables-guardrail-note')).toHaveTextContent(
      /1 selected column belongs to preserved tables and will be skipped\./i,
    );

    const patientsIdAction = within(grid).getByLabelText<HTMLSelectElement>(
      'Action for dbo.Patients.patient_id',
    );
    const encountersIdAction = within(grid).getByLabelText<HTMLSelectElement>(
      'Action for dbo.Encounters.patient_id',
    );
    const initialPatientsIdAction = patientsIdAction.value;

    // Bulk Apply updates editable dbo.Encounters.patient_id but leaves preserved dbo.Patients.patient_id untouched.
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), 'redact');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
    expect(patientsIdAction).toHaveValue(initialPatientsIdAction);
    expect(encountersIdAction).toHaveValue('redact');

    // Bulk Deny removes editable dbo.Encounters.patient_id while preserving dbo.Patients.patient_id.
    await user.click(within(bulkBar).getByRole('button', { name: /^deny$/i }));
    expect(
      within(grid).getByRole('checkbox', { name: 'Allow column dbo.Patients.patient_id' }),
    ).toBeChecked();
    expect(
      within(grid).getByRole('checkbox', { name: 'Allow column dbo.Encounters.patient_id' }),
    ).not.toBeChecked();

    // Bulk Allow re-allows editable dbo.Encounters.patient_id without mutating preserved dbo.Patients.
    await user.click(within(bulkBar).getByRole('button', { name: /^allow$/i }));
    expect(
      within(grid).getByRole('checkbox', { name: 'Allow column dbo.Encounters.patient_id' }),
    ).toBeChecked();
    expect(patientsIdAction).toHaveValue(initialPatientsIdAction);

    // Toggling Hide preserved tables filters out preserved rows and prunes them from selection.
    const hidePreservedCb = screen.getByLabelText(/hide preserved tables/i);
    await user.click(hidePreservedCb);
    expect(
      within(grid).queryByRole('checkbox', { name: 'Allow column dbo.Patients.patient_id' }),
    ).not.toBeInTheDocument();
    expect(
      within(grid).getByRole('checkbox', { name: 'Allow column dbo.Encounters.patient_id' }),
    ).toBeInTheDocument();
    expect(within(bulkBar).getByText('1 selected')).toBeInTheDocument();
    expect(screen.queryByTestId('preserved-tables-guardrail-note')).not.toBeInTheDocument();

    // Clear filters resets Hide preserved tables and restores preserved rows.
    await user.click(screen.getByRole('button', { name: /^clear filters$/i }));
    expect(hidePreservedCb).not.toBeChecked();
    expect(
      within(grid).getByRole('checkbox', { name: 'Allow column dbo.Patients.patient_id' }),
    ).toBeInTheDocument();
  });

  it('displays View on conditional row overrides for preserve_destination tables and opens TransformPresetDrawer in read-only mode with lock banner', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    // Add a conditional row override on dbo.Patients first.
    const rowRulesSection = screen.getByRole('region', { name: /^row rules$/i });
    const ruleKindSelect = within(rowRulesSection).getByLabelText(/row rule kind/i);
    await user.selectOptions(ruleKindSelect, 'when');
    const predicateInput = within(rowRulesSection).getByLabelText(/row rule expression/i);
    await user.click(predicateInput);
    await user.paste("mrn LIKE 'VIP%'");
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override column/i), 'mrn');
    await user.click(within(rowRulesSection).getByRole('button', { name: /add rule/i }));

    // Initially editable: button says Edit.
    expect(
      within(rowRulesSection).getByRole('button', { name: /^edit .* override in row rule/i }),
    ).toBeInTheDocument();

    // Switch table mode to preserve_destination.
    const modeSelect = screen.getByRole('combobox', { name: /table mode for dbo\.patients/i });
    await user.selectOptions(modeSelect, 'preserve_destination');

    // Override button now says View instead of Edit.
    expect(
      within(rowRulesSection).queryByRole('button', { name: /^edit .* override in row rule/i }),
    ).not.toBeInTheDocument();
    const viewBtn = within(rowRulesSection).getByRole('button', {
      name: /^view .* override in row rule/i,
    });
    expect(viewBtn).toHaveTextContent(/^View/);

    // Clicking View opens TransformPresetDrawer in read-only mode with the preserved lock banner.
    await user.click(viewBtn);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('transform-preset-preserved-notice')).toHaveTextContent(
      /rules are locked while table mode is set to preserve destination/i,
    );
    expect(within(dialog).getByLabelText('When condition')).toBeDisabled();
    expect(within(dialog).getByLabelText(/workspace preset/i)).toBeDisabled();
    expect(within(dialog).getByLabelText(/^action$/i)).toBeDisabled();
    expect(within(dialog).queryByTestId('apply-override-button')).not.toBeInTheDocument();
  });

  it('populates compliant transform_params when bulk-applying regex_mask, json_mask, and xml_mask to previously denied columns and succeeds on Save and Table Preview', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const grid = screen.getByTestId('policy-column-grid');
    const mrnAllow = within(grid).getByRole('checkbox', { name: 'Allow column mrn' });
    const dobAllow = within(grid).getByRole('checkbox', { name: 'Allow column date_of_birth' });
    const zipAllow = within(grid).getByRole('checkbox', { name: 'Allow column zip_code' });

    // First deny three columns so they are removed from rule.columns and become newly added on bulk apply.
    await user.click(mrnAllow);
    await user.click(dobAllow);
    await user.click(zipAllow);
    expect(mrnAllow).not.toBeChecked();
    expect(dobAllow).not.toBeChecked();
    expect(zipAllow).not.toBeChecked();

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });

    // Helper to select a single denied column and bulk-apply a composite action + classification.
    const bulkApplyToColumn = async (
      colName: string,
      action: 'regex_mask' | 'json_mask' | 'xml_mask',
      classification: string,
    ) => {
      const selectCb = within(grid).getByRole('checkbox', { name: `Select column ${colName}` });
      await user.click(selectCb);
      await user.selectOptions(
        within(bulkBar).getByLabelText(/bulk classification/i),
        classification,
      );
      await user.selectOptions(within(bulkBar).getByLabelText(/bulk action/i), action);
      await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
      await user.click(selectCb);
    };

    // Bulk-apply regex_mask to denied `mrn` as `secret` in lower-env (must seed non-redact defaults).
    await bulkApplyToColumn('mrn', 'regex_mask', 'secret');
    // Bulk-apply json_mask to denied `date_of_birth` as `phi.direct`.
    await bulkApplyToColumn('date_of_birth', 'json_mask', 'phi.direct');
    // Bulk-apply xml_mask to denied `zip_code` as `pii`.
    await bulkApplyToColumn('zip_code', 'xml_mask', 'pii');

    // All three columns are now allowed with valid default parameter summaries.
    expect(within(grid).getByRole('checkbox', { name: 'Allow column mrn' })).toBeChecked();
    expect(
      within(grid).getByRole('checkbox', { name: 'Allow column date_of_birth' }),
    ).toBeChecked();
    expect(within(grid).getByRole('checkbox', { name: 'Allow column zip_code' })).toBeChecked();
    expect(
      within(grid).getByRole('button', { name: /configure parameters for mrn/i }),
    ).toHaveTextContent(/1 rule · fallback: null/i);
    expect(
      within(grid).getByRole('button', { name: /configure parameters for date_of_birth/i }),
    ).toHaveTextContent(/1 path · fallback: null/i);
    expect(
      within(grid).getByRole('button', { name: /configure parameters for zip_code/i }),
    ).toHaveTextContent(/1 path · fallback: null/i);

    // Save draft succeeds without validation errors (proves backend-valid lower-env secret regex_mask + json_mask + xml_mask).
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await within(screen.getByRole('main')).findByText(/saved as draft v4/i)).toHaveAttribute(
      'role',
      'status',
    );

    // Table Preview tab renders without validation error alerts.
    await user.click(await screen.findByRole('tab', { name: /table preview/i }));
    const previewPanel = await screen.findByRole('tabpanel', { name: /table preview/i });
    await waitFor(() => {
      expect(within(previewPanel).queryByRole('alert')).not.toBeInTheDocument();
      expect(within(previewPanel).getAllByText('mrn').length).toBeGreaterThan(0);
    });
  });

  it('surfaces inline presetsQuery error with Retry in the bulk toolbar and TransformPresetDrawer', async () => {
    const user = userEvent.setup();
    let failPresets = true;

    server.use(
      http.get(`${API_BASE}/transform-presets`, () => {
        if (failPresets) {
          return HttpResponse.json(
            { error: { code: 'bad_request', message: 'Presets registry unavailable' } },
            { status: 400 },
          );
        }
        return HttpResponse.json([
          {
            id: 'preset-phi-redact',
            name: 'PHI Redact (keep last 4)',
            description: 'Keep last 4 characters',
            action: 'redact',
            transform_params: { keep_last: 4 },
            built_in: true,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ]);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: /policy editor/i });

    const bulkBar = await screen.findByRole('region', { name: /bulk column actions/i });
    const bulkAlert = await within(bulkBar).findByRole('alert');
    expect(bulkAlert).toHaveTextContent(/could not load presets/i);
    expect(bulkAlert).toHaveTextContent(/presets registry unavailable/i);

    // Opening TransformPresetDrawer also shows the inline preset error with Retry.
    const grid = screen.getByTestId('policy-column-grid');
    await user.click(within(grid).getByRole('button', { name: /configure parameters for mrn/i }));
    const drawer = screen.getByRole('dialog');
    const drawerAlert = await within(drawer).findByRole('alert');
    expect(drawerAlert).toHaveTextContent(/could not load transform presets/i);

    failPresets = false;
    await user.click(within(drawerAlert).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => {
      expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument();
    });
    const presetSelect = within(drawer).getByLabelText(/workspace preset/i);
    expect(
      within(presetSelect).getByRole('option', { name: 'PHI Redact (keep last 4)' }),
    ).toBeInTheDocument();
  });

  it('groups sidebar tables by schema with collapse toggles, tri-state selection, and Shift-click range selection', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('button', { name: 'registry.WideClinicalRegistry' });

    // Schema headers sorted alphabetically with matching table counts.
    const filteredTablesRegion = within(tableList).getByRole('region', {
      name: /filtered tables/i,
    });
    const virtualizedUl = within(filteredTablesRegion).getByRole('list');
    expect(virtualizedUl.id).toBeTruthy();

    const dboCollapseBtn = within(tableList).getByRole('button', { name: /collapse schema dbo/i });
    const dboNameBtn = within(tableList).getByRole('button', { name: 'dbo' });
    const registryCollapseBtn = within(tableList).getByRole('button', {
      name: /collapse schema registry/i,
    });
    const registryNameBtn = within(tableList).getByRole('button', { name: 'registry' });
    expect(dboCollapseBtn).toHaveAttribute('aria-expanded', 'true');
    expect(dboCollapseBtn).toHaveAttribute('aria-controls', virtualizedUl.id);
    expect(dboNameBtn).toHaveAttribute('aria-expanded', 'true');
    expect(dboNameBtn).toHaveAttribute('aria-controls', virtualizedUl.id);
    expect(registryCollapseBtn).toHaveAttribute('aria-expanded', 'true');
    expect(registryCollapseBtn).toHaveAttribute('aria-controls', virtualizedUl.id);
    expect(registryNameBtn).toHaveAttribute('aria-expanded', 'true');
    expect(registryNameBtn).toHaveAttribute('aria-controls', virtualizedUl.id);
    expect(within(tableList).getByText('3 tables')).toBeInTheDocument();
    expect(within(tableList).getByText('1 table')).toBeInTheDocument();

    // Collapse dbo schema hides its rows while keeping registry visible.
    await user.click(dboCollapseBtn);
    const dboExpandBtn = within(tableList).getByRole('button', { name: /expand schema dbo/i });
    expect(dboExpandBtn).toHaveAttribute('aria-expanded', 'false');
    expect(dboExpandBtn).not.toHaveAttribute('aria-controls');
    expect(within(tableList).getByRole('button', { name: 'dbo' })).not.toHaveAttribute(
      'aria-controls',
    );
    expect(
      within(tableList).queryByRole('button', { name: 'dbo.Patients' }),
    ).not.toBeInTheDocument();
    expect(
      within(tableList).getByRole('button', { name: 'registry.WideClinicalRegistry' }),
    ).toBeInTheDocument();

    // Expand dbo schema again.
    await user.click(dboExpandBtn);
    expect(within(tableList).getByRole('button', { name: /collapse schema dbo/i })).toHaveAttribute(
      'aria-controls',
      virtualizedUl.id,
    );
    expect(within(tableList).getByRole('button', { name: 'dbo' })).toHaveAttribute(
      'aria-controls',
      virtualizedUl.id,
    );
    expect(within(tableList).getByRole('button', { name: 'dbo.Patients' })).toBeInTheDocument();

    // Tri-state schema checkbox: selecting one row marks schema indeterminate, schema click selects all, second click clears all.
    const dboSchemaCb = within(tableList).getByRole<HTMLInputElement>('checkbox', {
      name: /select all tables in schema dbo/i,
    });
    const patientsCb = within(tableList).getByRole('checkbox', {
      name: /select table dbo\.Patients/i,
    });
    const featureKeysCb = within(tableList).getByRole('checkbox', {
      name: /select table dbo\.FeatureKeys/i,
    });
    const encountersCb = within(tableList).getByRole('checkbox', {
      name: /select table dbo\.Encounters/i,
    });

    await user.click(patientsCb);
    expect(dboSchemaCb.checked).toBe(false);
    expect(dboSchemaCb.indeterminate).toBe(true);

    // Shift-click from dbo.Patients to dbo.FeatureKeys selects the contiguous range (including dbo.Encounters).
    fireEvent.click(featureKeysCb, { shiftKey: true });
    expect(patientsCb).toBeChecked();
    expect(encountersCb).toBeChecked();
    expect(featureKeysCb).toBeChecked();
    expect(dboSchemaCb.checked).toBe(true);
    expect(dboSchemaCb.indeterminate).toBe(false);

    // Clicking schema checkbox clears all tables in dbo.
    await user.click(dboSchemaCb);
    expect(patientsCb).not.toBeChecked();
    expect(encountersCb).not.toBeChecked();
    expect(featureKeysCb).not.toBeChecked();
  });

  it('filters tables by mode chips, applies bulk mode edits with excluded-table guardrail, preserves rules, and supports one-click undo', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('button', { name: 'registry.WideClinicalRegistry' });

    const matchCount = within(tableList).getByTestId('policy-table-match-count');
    const filterGroup = within(tableList).getByRole('group', { name: /table mode filters/i });
    const bulkBar = within(tableList).getByRole('region', { name: /bulk table actions/i });
    const rowsList = within(tableList).getByRole('list');

    // Initial mode pills: dbo.Patients and dbo.Encounters show De-ID; dbo.FeatureKeys and WideClinicalRegistry show Excluded.
    expect(within(rowsList).getAllByText('De-ID')).toHaveLength(2);
    expect(within(rowsList).getAllByText('Excluded')).toHaveLength(2);

    // Filter by Excluded chip updates count and visible rows.
    await user.click(within(filterGroup).getByRole('button', { name: /^excluded$/i }));
    expect(matchCount).toHaveTextContent(/showing 2 of 4 tables/i);
    expect(
      within(tableList).queryByRole('button', { name: 'dbo.Patients' }),
    ).not.toBeInTheDocument();
    expect(within(tableList).getByRole('button', { name: 'dbo.FeatureKeys' })).toBeInTheDocument();

    // Switch back to All.
    await user.click(within(filterGroup).getByRole('button', { name: /^all$/i }));
    expect(matchCount).toHaveTextContent(/showing 4 of 4 tables/i);

    // Select entire dbo schema (2 included + 1 excluded).
    await user.click(
      within(tableList).getByRole('checkbox', { name: /select all tables in schema dbo/i }),
    );
    expect(within(bulkBar).getByText('3 selected')).toBeInTheDocument();

    // Excluded table guardrail note appears when Auto-include is unchecked.
    expect(within(tableList).getByTestId('bulk-table-excluded-guardrail-note')).toHaveTextContent(
      /1 selected table is excluded and will be skipped/i,
    );

    // Apply Truncate without Auto-include: updates dbo.Patients and dbo.Encounters, skips dbo.FeatureKeys.
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk table mode/i), 'truncate');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    expect(within(rowsList).getAllByText('Truncate')).toHaveLength(2);
    expect(
      within(tableList).getByRole('switch', { name: /include table dbo\.FeatureKeys/i }),
    ).toHaveAttribute('aria-checked', 'false');

    // Undo banner appears and restores prior draft state in one click.
    const undoBanner = screen.getByTestId('policy-undo-banner');
    expect(undoBanner).toHaveTextContent(/set 2 tables to truncate/i);
    await user.click(within(undoBanner).getByRole('button', { name: /^undo$/i }));
    expect(within(rowsList).getAllByText('De-ID')).toHaveLength(2);
    expect(within(rowsList).queryByText('Truncate')).not.toBeInTheDocument();

    // Enable Auto-include excluded tables and apply Preserve destination: all 3 dbo tables become Preserved.
    await user.click(within(bulkBar).getByLabelText(/auto-include excluded tables/i));
    expect(
      within(tableList).queryByTestId('bulk-table-excluded-guardrail-note'),
    ).not.toBeInTheDocument();
    await user.selectOptions(
      within(bulkBar).getByLabelText(/bulk table mode/i),
      'preserve_destination',
    );
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    expect(within(rowsList).getAllByText('Preserved')).toHaveLength(3);
    expect(
      within(tableList).getByRole('switch', { name: /include table dbo\.FeatureKeys/i }),
    ).toHaveAttribute('aria-checked', 'true');

    // Saved column rules on dbo.Patients remain intact after switching to Preserve destination.
    expect(screen.getByTestId('preserve-destination-notice')).toBeInTheDocument();
    expect(screen.getByText(/column allow-list \(4 of 9 allowed\)/i)).toBeInTheDocument();

    // Filter by Preserved and No rules chips.
    await user.click(within(filterGroup).getByRole('button', { name: /^preserved$/i }));
    expect(matchCount).toHaveTextContent(/showing 3 of 4 tables/i);

    await user.click(within(filterGroup).getByRole('button', { name: /^no rules$/i }));
    expect(matchCount).toHaveTextContent(/showing 1 of 4 tables/i);
    expect(within(tableList).getByRole('button', { name: 'dbo.FeatureKeys' })).toBeInTheDocument();

    // Bulk Exclude removes selected dbo.FeatureKeys from allow-list and exposes Undo.
    await user.click(within(bulkBar).getByRole('button', { name: /^exclude$/i }));
    expect(matchCount).toHaveTextContent(/showing 0 of 4 tables/i);
    expect(screen.getByTestId('policy-undo-banner')).toHaveTextContent(/excluded 1 table/i);
  });

  it('disables bulk mutation controls on read-only policies while keeping schema collapse and mode filters usable', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'policies');

    await screen.findByText('v3');
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await within(tableList).findByRole('button', { name: 'dbo.Patients' });

    const bulkBar = within(tableList).getByRole('region', { name: /bulk table actions/i });
    expect(within(bulkBar).getByRole('button', { name: /^include$/i })).toBeDisabled();
    expect(within(bulkBar).getByRole('button', { name: /^exclude$/i })).toBeDisabled();
    expect(within(bulkBar).getByLabelText(/bulk table mode/i)).toBeDisabled();
    expect(within(bulkBar).getByLabelText(/auto-include excluded tables/i)).toBeDisabled();
    expect(within(bulkBar).getByRole('button', { name: /^apply$/i })).toBeDisabled();
    expect(
      within(tableList).getByRole('checkbox', { name: /select all tables in schema dbo/i }),
    ).toBeDisabled();
    expect(
      within(tableList).getByRole('checkbox', { name: /select table dbo\.Patients/i }),
    ).toBeDisabled();
    expect(
      within(tableList).getByRole('switch', { name: /include table dbo\.Patients/i }),
    ).toBeDisabled();

    // Schema collapse and mode filter chips remain interactive in read-only mode.
    const dboCollapseBtn = within(tableList).getByRole('button', { name: /collapse schema dbo/i });
    expect(dboCollapseBtn).toBeEnabled();
    await user.click(dboCollapseBtn);
    expect(
      within(tableList).queryByRole('button', { name: 'dbo.Patients' }),
    ).not.toBeInTheDocument();

    const filterGroup = within(tableList).getByRole('group', { name: /table mode filters/i });
    await user.click(within(filterGroup).getByRole('button', { name: /^excluded$/i }));
    expect(within(tableList).getByTestId('policy-table-match-count')).toHaveTextContent(
      /showing 2 of 4 tables/i,
    );
  });

  it('shows row similarity badge, opens popover, pivots to All Columns with active chip, and preserves bulk guardrails', async () => {
    const user = userEvent.setup();

    // Return a privacy summary with one cross-table similarity group linking dbo.Patients.date_of_birth
    // with dbo.Encounters.admit_date (included) and dbo.FeatureKeys.secret_value (excluded).
    server.use(
      http.post(`${API_BASE}/policies/:id/privacy-summary`, ({ params }) => {
        const response: PolicyPrivacySummaryResponse = {
          policy_id: String(params.id),
          snapshot_id: SNAP_CLINICAL_FULL,
          environment: 'lower-env',
          total_columns: 16,
          at_risk_columns: 2,
          protected_columns: 8,
          not_sensitive_columns: 6,
          at_risk_pct: 12.5,
          protected_pct: 50,
          not_sensitive_pct: 37.5,
          total_recommendations: 1,
          tables: [],
          columns: [],
          recommendation_groups: [],
          similar_column_groups: [
            {
              group_id: 'sim-test-dob',
              match_reason: 'Matched by token synonym, date32 type, and phi.quasi classification',
              members: [
                {
                  schema_name: 'dbo',
                  table_name: 'Encounters',
                  table_ref: 'dbo.Encounters',
                  column_name: 'admit_date',
                  logical_type: 'timestamp[us]',
                  table_included: true,
                  label: 'phi.quasi',
                  current_action: 'date_shift',
                  detector: 'hipaa18.date',
                  similarity_score: 0.94,
                  match_reasons: ['token synonym', 'temporal type'],
                },
                {
                  schema_name: 'dbo',
                  table_name: 'FeatureKeys',
                  table_ref: 'dbo.FeatureKeys',
                  column_name: 'secret_value',
                  logical_type: 'utf8',
                  table_included: false,
                  label: 'confidential',
                  current_action: null,
                  detector: null,
                  similarity_score: 0.78,
                  match_reasons: ['token synonym'],
                },
                {
                  schema_name: 'dbo',
                  table_name: 'Patients',
                  table_ref: 'dbo.Patients',
                  column_name: 'date_of_birth',
                  logical_type: 'date32',
                  table_included: true,
                  label: 'phi.quasi',
                  current_action: 'date_shift',
                  detector: 'hipaa18.date',
                  similarity_score: 0.94,
                  match_reasons: ['token synonym', 'temporal type'],
                },
              ],
            },
          ],
        };
        return HttpResponse.json(response);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // In single-table mode (dbo.Patients), `date_of_birth` renders the "2 similar" badge while `patient_id` renders none.
    const dobBadge = await screen.findByTestId('similar-columns-badge-dbo.Patients.date_of_birth');
    expect(dobBadge).toHaveTextContent('2 similar');
    expect(
      screen.queryByTestId('similar-columns-badge-dbo.Patients.patient_id'),
    ).not.toBeInTheDocument();

    // Open the popover and inspect matching columns and actions.
    await user.click(dobBadge);
    const popover = screen.getByTestId('similar-columns-popover');
    expect(within(popover).getByText('2 similar columns across 2 tables')).toBeInTheDocument();
    expect(within(popover).getByText('dbo.Encounters.admit_date')).toBeInTheDocument();
    expect(within(popover).getByText('dbo.FeatureKeys.secret_value')).toBeInTheDocument();

    // Click "Filter similar columns" -> switches to All Columns mode, shows active chip, isolates 3 rows.
    await user.click(within(popover).getByRole('button', { name: 'Filter similar columns' }));

    expect(await screen.findByRole('heading', { name: /all columns/i })).toBeInTheDocument();
    const chip = screen.getByTestId('active-similarity-filter-chip');
    expect(chip).toHaveTextContent(/Similar to dbo\.Patients\.date_of_birth \(2\)/i);
    expect(screen.getByTestId('policy-all-columns-match-count')).toHaveTextContent(
      /showing 3 matching columns/i,
    );

    // Select all 3 isolated rows -> excluded table guardrail still appears for dbo.FeatureKeys.
    const allGrid = screen.getByTestId('policy-all-columns-grid');
    await user.click(within(allGrid).getByRole('checkbox', { name: 'Select all visible columns' }));
    expect(screen.getByTestId('excluded-tables-guardrail-note')).toBeInTheDocument();

    // Clicking "Clear filters" removes the similarity chip and restores all columns.
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.queryByTestId('active-similarity-filter-chip')).not.toBeInTheDocument();
    expect(screen.getByTestId('policy-all-columns-match-count')).not.toHaveTextContent(
      /showing 3 matching columns/i,
    );
  });

  it('seeds default custom_categorical values when adding a conditional row override and saves cleanly', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.selectOptions(within(rowRulesSection).getByLabelText(/row rule kind/i), 'when');
    const exprInput = within(rowRulesSection).getByLabelText(/row rule expression/i);
    await user.click(exprInput);
    await user.paste("region = 'EU'");
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override column/i), 'mrn');
    await user.selectOptions(
      within(rowRulesSection).getByLabelText(/override action/i),
      'custom_categorical',
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    expect(within(rowRulesSection).getByText('mrn → custom_categorical')).toBeInTheDocument();

    // Open the override drawer and verify Gold/Silver/Bronze are persisted (no empty-state warning).
    await user.click(
      within(rowRulesSection).getByRole('button', {
        name: /^edit mrn override in row rule 1$/i,
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: /configure conditional override/i });
    expect(within(dialog).getByLabelText('Category value 1')).toHaveValue('Gold');
    expect(within(dialog).getByLabelText('Category value 2')).toHaveValue('Silver');
    expect(within(dialog).getByLabelText('Category value 3')).toHaveValue('Bronze');
    expect(within(dialog).queryByText(/load default categories/i)).not.toBeInTheDocument();

    expect(await within(dialog).findByText(/compiler check passed/i)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /apply override/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /configure conditional override/i }),
      ).not.toBeInTheDocument();
    });

    // Save draft against MSW validation (which now rejects custom_categorical without values).
    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    expect(await screen.findByText('v4')).toBeInTheDocument();
  });

  it('supports Noise Mode radiogroup arrow-key navigation, single Tab stop, and linked noise bounds FieldError', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    await user.selectOptions(screen.getByLabelText('Action for zip_code'), 'noise');
    await user.click(screen.getByRole('button', { name: /configure parameters for zip_code/i }));

    const dialog = await screen.findByRole('dialog');
    const radiogroup = within(dialog).getByRole('radiogroup', { name: 'Noise Mode' });
    const labelId = radiogroup.getAttribute('aria-labelledby');
    expect(labelId).toBeTruthy();
    expect(document.getElementById(labelId ?? '')).toHaveTextContent('Noise Mode');

    const additiveRadio = within(radiogroup).getByRole('radio', { name: 'Additive' });
    const multiplicativeRadio = within(radiogroup).getByRole('radio', { name: 'Multiplicative' });

    expect(additiveRadio).toHaveAttribute('aria-checked', 'true');
    expect(additiveRadio).toHaveAttribute('tabindex', '0');
    expect(multiplicativeRadio).toHaveAttribute('aria-checked', 'false');
    expect(multiplicativeRadio).toHaveAttribute('tabindex', '-1');

    additiveRadio.focus();
    await user.keyboard('{ArrowRight}');
    expect(multiplicativeRadio).toHaveFocus();
    expect(multiplicativeRadio).toHaveAttribute('aria-checked', 'true');
    expect(multiplicativeRadio).toHaveAttribute('tabindex', '0');
    expect(additiveRadio).toHaveAttribute('aria-checked', 'false');
    expect(additiveRadio).toHaveAttribute('tabindex', '-1');

    await user.keyboard('{ArrowLeft}');
    expect(additiveRadio).toHaveFocus();
    expect(additiveRadio).toHaveAttribute('aria-checked', 'true');
    expect(additiveRadio).toHaveAttribute('tabindex', '0');
    expect(multiplicativeRadio).toHaveAttribute('aria-checked', 'false');
    expect(multiplicativeRadio).toHaveAttribute('tabindex', '-1');

    await user.keyboard('{ArrowDown}');
    expect(multiplicativeRadio).toHaveFocus();
    expect(multiplicativeRadio).toHaveAttribute('aria-checked', 'true');

    await user.keyboard('{ArrowUp}');
    expect(additiveRadio).toHaveFocus();
    expect(additiveRadio).toHaveAttribute('aria-checked', 'true');

    const minInput = within(dialog).getByLabelText('Min bound');
    const maxInput = within(dialog).getByLabelText('Max bound');
    expect(minInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(minInput).not.toHaveAttribute('aria-describedby');
    expect(maxInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(maxInput).not.toHaveAttribute('aria-describedby');

    await user.click(minInput);
    await user.paste('100');
    await user.click(maxInput);
    await user.paste('10');

    const boundsMessage = within(dialog).getByText('Min bound cannot exceed max bound.');
    const liveContainer = boundsMessage.closest('[aria-live="polite"]');
    expect(liveContainer).not.toBeNull();
    const errorId = liveContainer?.getAttribute('id');
    expect(errorId).toBeTruthy();

    expect(minInput).toHaveAttribute('aria-invalid', 'true');
    expect(minInput).toHaveAttribute('aria-describedby', errorId);
    expect(maxInput).toHaveAttribute('aria-invalid', 'true');
    expect(maxInput).toHaveAttribute('aria-describedby', errorId);

    await user.clear(maxInput);
    await user.click(maxInput);
    await user.paste('200');

    expect(
      within(dialog).queryByText('Min bound cannot exceed max bound.'),
    ).not.toBeInTheDocument();
    expect(minInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(minInput).not.toHaveAttribute('aria-describedby');
    expect(maxInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(maxInput).not.toHaveAttribute('aria-describedby');
  });

  it('links row-rule validation errors to the invalid control and moves focus on submit failure', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    const kindSelect = within(rowRulesSection).getByLabelText(/row rule kind/i);
    const exprInput = within(rowRulesSection).getByLabelText(/row rule expression/i);
    const addButton = within(rowRulesSection).getByRole('button', { name: /^add rule$/i });

    await user.click(addButton);
    const exprAlert = within(rowRulesSection).getByRole('alert');
    expect(exprAlert).toHaveTextContent(/enter a row rule expression/i);
    const exprErrorId = exprAlert.getAttribute('id');
    expect(exprErrorId).toBeTruthy();
    expect(exprInput).toHaveFocus();
    expect(exprInput).toHaveAttribute('aria-invalid', 'true');
    expect(exprInput).toHaveAttribute('aria-describedby', exprErrorId);

    await user.paste("status = 'archived'");
    expect(within(rowRulesSection).queryByRole('alert')).not.toBeInTheDocument();
    expect(exprInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(exprInput).not.toHaveAttribute('aria-describedby');

    await user.selectOptions(kindSelect, 'when');
    const overrideColumn = within(rowRulesSection).getByLabelText(/override column/i);
    await user.click(addButton);

    const columnAlert = within(rowRulesSection).getByRole('alert');
    expect(columnAlert).toHaveTextContent(/select an allowed column to override/i);
    const columnErrorId = columnAlert.getAttribute('id');
    expect(columnErrorId).toBeTruthy();
    expect(overrideColumn).toHaveFocus();
    expect(overrideColumn).toHaveAttribute('aria-invalid', 'true');
    expect(overrideColumn).toHaveAttribute('aria-describedby', columnErrorId);
    expect(exprInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(exprInput).not.toHaveAttribute('aria-describedby');

    await user.selectOptions(overrideColumn, 'zip_code');
    expect(within(rowRulesSection).queryByRole('alert')).not.toBeInTheDocument();
    expect(overrideColumn).not.toHaveAttribute('aria-invalid', 'true');
    expect(overrideColumn).not.toHaveAttribute('aria-describedby');

    // Trigger column error again, then switch kind back to exclude_when -> error clears.
    await user.selectOptions(overrideColumn, '');
    await user.click(addButton);
    expect(within(rowRulesSection).getByRole('alert')).toHaveTextContent(
      /select an allowed column to override/i,
    );
    await user.selectOptions(kindSelect, 'exclude_when');
    expect(within(rowRulesSection).queryByRole('alert')).not.toBeInTheDocument();
    expect(exprInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(exprInput).not.toHaveAttribute('aria-describedby');
  });

  it('hands focus to the active similarity filter chip after pivoting and restores focus to the filter input when cleared', async () => {
    const user = userEvent.setup();

    server.use(
      http.post(`${API_BASE}/policies/:id/privacy-summary`, ({ params }) => {
        const response: PolicyPrivacySummaryResponse = {
          policy_id: String(params.id),
          snapshot_id: SNAP_CLINICAL_FULL,
          environment: 'lower-env',
          total_columns: 16,
          at_risk_columns: 2,
          protected_columns: 8,
          not_sensitive_columns: 6,
          at_risk_pct: 12.5,
          protected_pct: 50,
          not_sensitive_pct: 37.5,
          total_recommendations: 1,
          tables: [],
          columns: [],
          recommendation_groups: [],
          similar_column_groups: [
            {
              group_id: 'sim-test-dob-focus',
              match_reason: 'Matched by token synonym, date32 type, and phi.quasi classification',
              members: [
                {
                  schema_name: 'dbo',
                  table_name: 'Encounters',
                  table_ref: 'dbo.Encounters',
                  column_name: 'admit_date',
                  logical_type: 'timestamp[us]',
                  table_included: true,
                  label: 'phi.quasi',
                  current_action: 'date_shift',
                  detector: 'hipaa18.date',
                  similarity_score: 0.94,
                  match_reasons: ['token synonym', 'temporal type'],
                },
                {
                  schema_name: 'dbo',
                  table_name: 'Patients',
                  table_ref: 'dbo.Patients',
                  column_name: 'date_of_birth',
                  logical_type: 'date32',
                  table_included: true,
                  label: 'phi.quasi',
                  current_action: 'date_shift',
                  detector: 'hipaa18.date',
                  similarity_score: 0.94,
                  match_reasons: ['token synonym', 'temporal type'],
                },
              ],
            },
          ],
        };
        return HttpResponse.json(response);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const pivotFromTable = async () => {
      const dobBadge = await screen.findByTestId(
        'similar-columns-badge-dbo.Patients.date_of_birth',
      );
      dobBadge.focus();
      await user.keyboard('{Enter}');

      const popover = screen.getByTestId('similar-columns-popover');
      // Tab from the scrollable region to "Filter similar columns" and activate via keyboard.
      await user.tab();
      const filterBtn = within(popover).getByRole('button', { name: 'Filter similar columns' });
      expect(filterBtn).toHaveFocus();
      await user.keyboard('{Enter}');

      expect(await screen.findByRole('heading', { name: /all columns/i })).toBeInTheDocument();
      expect(screen.getByTestId('active-similarity-filter-chip')).toBeInTheDocument();
    };

    // 1. Pivot focuses the chip clear button; clearing it via keyboard restores focus to the filter input.
    await pivotFromTable();
    const chip = screen.getByTestId('active-similarity-filter-chip');
    expect(chip).not.toHaveAttribute('title');
    const clearChipBtn = within(chip).getByRole('button', {
      name: 'Clear similar columns filter',
    });
    expect(clearChipBtn).toHaveFocus();
    expect(clearChipBtn.className).toMatch(/\bh-6\b/);
    expect(clearChipBtn.className).toMatch(/\bw-6\b/);

    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toBeInTheDocument();
    expect(clearChipBtn).toHaveAttribute('aria-describedby', tooltip.id);

    // Escape dismisses the tooltip without removing the chip or moving focus.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(clearChipBtn).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('active-similarity-filter-chip')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/filter columns/i)).toHaveFocus();

    // 2. Selecting a table in the sidebar clears the active similarity filter.
    const tableSidebar = screen.getByRole('region', { name: 'Table allow-list' });
    await user.click(screen.getByRole('button', { name: 'All Columns' }));
    await pivotFromTable();
    await user.click(within(tableSidebar).getByRole('button', { name: /dbo\.Encounters/i }));
    await user.click(screen.getByRole('button', { name: 'All Columns' }));
    expect(await screen.findByRole('heading', { name: /all columns/i })).toBeInTheDocument();
    expect(screen.queryByTestId('active-similarity-filter-chip')).not.toBeInTheDocument();

    // 3. Toggling the All Columns header button clears the active similarity filter.
    await user.click(within(tableSidebar).getByRole('button', { name: /dbo\.Patients/i }));
    await pivotFromTable();
    await user.click(screen.getByRole('button', { name: 'All Columns' }));
    await user.click(screen.getByRole('button', { name: 'All Columns' }));
    expect(await screen.findByRole('heading', { name: /all columns/i })).toBeInTheDocument();
    expect(screen.queryByTestId('active-similarity-filter-chip')).not.toBeInTheDocument();

    // 4. Switching the policy version selector clears the active similarity filter and does not resurrect it.
    await user.click(within(tableSidebar).getByRole('button', { name: /dbo\.Patients/i }));
    await pivotFromTable();
    const versionSelect = screen.getByLabelText<HTMLSelectElement>('Policy version');
    const versionOptions = within(versionSelect).getAllByRole<HTMLOptionElement>('option');
    const otherVersion = versionOptions.find((opt) => opt.value !== versionSelect.value);
    expect(otherVersion).toBeDefined();
    const originalVersion = versionSelect.value;
    await user.selectOptions(versionSelect, otherVersion!.value);
    expect(screen.queryByTestId('active-similarity-filter-chip')).not.toBeInTheDocument();
    await user.selectOptions(versionSelect, originalVersion);
    expect(screen.queryByTestId('active-similarity-filter-chip')).not.toBeInTheDocument();
  });

  it('disables forbidden lower-env actions in BulkColumnActionBar and row-override controls', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // Select `mrn` (phi.direct) -> Bulk action disables keep, generalize, cast, noise, categorical and shows hint.
    await user.click(await screen.findByRole('checkbox', { name: /select column mrn/i }));
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkActionSelect = within(bulkBar).getByLabelText(/bulk action/i);
    for (const action of [
      'keep',
      'generalize',
      'cast',
      'find_and_replace',
      'noise',
      'event_timestamps',
    ]) {
      expect(
        within(bulkActionSelect).getByRole('option', { name: new RegExp(`^${action}\\b`) }),
      ).toBeDisabled();
    }
    expect(within(bulkActionSelect).getByRole('option', { name: 'tokenize' })).toBeEnabled();
    const bulkHint = within(bulkBar).getByText(
      /blocked in lower-env: keep, generalize, cast, find_and_replace, noise, event_timestamps/i,
    );
    expect(bulkHint).toBeInTheDocument();
    expect(bulkActionSelect).toHaveAttribute('aria-describedby', bulkHint.id);

    // Row-override selector on `mrn` (phi.direct) disables forbidden lower-env actions and shows hint.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.selectOptions(within(rowRulesSection).getByLabelText(/row rule kind/i), 'when');
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override column/i), 'mrn');
    const overrideActionSelect = within(rowRulesSection).getByLabelText(/override action/i);
    for (const action of ['keep', 'generalize', 'cast', 'find_and_replace', 'noise']) {
      expect(
        within(overrideActionSelect).getByRole('option', { name: new RegExp(`^${action}\\b`) }),
      ).toBeDisabled();
    }
    expect(within(overrideActionSelect).getByRole('option', { name: 'tokenize' })).toBeEnabled();
    const overrideHint = within(rowRulesSection).getByText(
      /blocked in lower-env: keep, generalize, cast, find_and_replace, noise, event_timestamps/i,
    );
    expect(overrideHint).toBeInTheDocument();
    expect(overrideActionSelect).toHaveAttribute('aria-describedby', overrideHint.id);

    // Submitting a forbidden override action focuses the Override action Select (not Override column) and links the error.
    await user.selectOptions(
      within(rowRulesSection).getByLabelText(/override column/i),
      'patient_id',
    );
    await user.selectOptions(overrideActionSelect, 'keep');
    await user.selectOptions(within(rowRulesSection).getByLabelText(/override column/i), 'mrn');
    await user.paste('status = 1');
    const exprInput = within(rowRulesSection).getByLabelText(/row rule expression/i);
    await user.clear(exprInput);
    await user.click(exprInput);
    await user.paste('status = 1');
    await user.click(within(rowRulesSection).getByRole('button', { name: 'Add Rule' }));

    expect(overrideActionSelect).toHaveFocus();
    expect(overrideActionSelect).toHaveAttribute('aria-invalid', 'true');
    const overrideError = within(rowRulesSection).getByRole('alert');
    expect(overrideError).toHaveTextContent(/blocked in lower-env/i);
    const describedByIds = (overrideActionSelect.getAttribute('aria-describedby') ?? '').split(
      /\s+/,
    );
    expect(describedByIds).toContain(overrideError.id);
    expect(describedByIds).toContain(overrideHint.id);
  });

  it('exposes aria-expanded on both schema header controls, 24px targets, keyboard-accessible similarity tooltip, and polite guardrail status regions', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // Schema header controls both expose aria-expanded and chevron uses 24x24px (h-6 w-6).
    const tableSidebar = screen.getByRole('region', { name: 'Table allow-list' });
    const chevronBtn = await within(tableSidebar).findByRole('button', {
      name: /collapse schema dbo/i,
    });
    const schemaNameBtn = within(tableSidebar).getByRole('button', { name: 'dbo' });
    expect(chevronBtn).toHaveAttribute('aria-expanded', 'true');
    expect(schemaNameBtn).toHaveAttribute('aria-expanded', 'true');
    expect(chevronBtn.className).toMatch(/\bh-6\b/);
    expect(chevronBtn.className).toMatch(/\bw-6\b/);

    await user.click(schemaNameBtn);
    expect(
      within(tableSidebar).getByRole('button', { name: /expand schema dbo/i }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(schemaNameBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(schemaNameBtn);

    // Selecting an excluded table in the sidebar shows polite status region on bulk-table-excluded-guardrail-note.
    await user.click(
      within(tableSidebar).getByRole('checkbox', { name: /select table dbo\.FeatureKeys/i }),
    );
    const bulkTableNote = within(tableSidebar).getByTestId('bulk-table-excluded-guardrail-note');
    expect(bulkTableNote).toHaveAttribute('role', 'status');
    expect(bulkTableNote).toHaveAttribute('aria-live', 'polite');

    // Switch to All Columns and select all visible rows -> excluded-tables-guardrail-note exposes polite live status.
    await user.click(screen.getByRole('button', { name: 'All Columns' }));
    const allGrid = await screen.findByTestId('policy-all-columns-grid');
    await user.click(within(allGrid).getByRole('checkbox', { name: 'Select all visible columns' }));
    const excludedNote = screen.getByTestId('excluded-tables-guardrail-note');
    expect(excludedNote).toHaveAttribute('role', 'status');
    expect(excludedNote).toHaveAttribute('aria-live', 'polite');
  });

  it('disables forbidden lower-env presets in BulkColumnActionBar and blocks Apply with an alert when classification invalidates an active preset', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // Select `mrn` (phi.direct) -> ZIP3 Safe Harbor (generalize) is disabled with (Blocked in lower-env).
    await user.click(await screen.findByRole('checkbox', { name: /select column mrn/i }));
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkPresetSelect = within(bulkBar).getByLabelText(/apply preset to selected columns/i);
    const bulkClassificationSelect = within(bulkBar).getByLabelText(/bulk classification/i);
    const applyButton = within(bulkBar).getByRole('button', { name: /^apply$/i });

    expect(
      within(bulkPresetSelect).getByRole('option', {
        name: 'ZIP3 Safe Harbor (Blocked in lower-env)',
      }),
    ).toBeDisabled();
    expect(
      within(bulkPresetSelect).getByRole('option', { name: 'HIPAA Safe Harbor DOB Shift' }),
    ).toBeEnabled();

    // Switch bulk classification to `public` -> ZIP3 Safe Harbor becomes enabled and selectable.
    await user.selectOptions(bulkClassificationSelect, 'public');
    const zip3Option = within(bulkPresetSelect).getByRole('option', { name: 'ZIP3 Safe Harbor' });
    expect(zip3Option).toBeEnabled();
    await user.selectOptions(bulkPresetSelect, (zip3Option as HTMLOptionElement).value);
    expect(applyButton).toBeEnabled();
    expect(bulkPresetSelect).not.toHaveAttribute('aria-invalid');

    // Change bulk classification back to `phi.direct` -> active preset is now invalid:
    // preset select is highlighted, inline role="alert" is shown, and Apply is disabled.
    await user.selectOptions(bulkClassificationSelect, 'phi.direct');
    expect(bulkPresetSelect).toHaveAttribute('aria-invalid', 'true');
    expect(applyButton).toBeDisabled();
    expect(within(bulkBar).getByRole('alert')).toHaveTextContent(
      /blocked in lower-env: `generalize` is not allowed for phi\.direct/i,
    );
  });

  it('preserves existing column key_name when bulk applying a keyless consistent preset', async () => {
    const user = userEvent.setup();
    const keylessConsistentPresetId = '00000000-0000-0000-0000-000000000999';
    server.use(
      http.get(`${API_BASE}/transform-presets`, () =>
        HttpResponse.json([
          {
            id: keylessConsistentPresetId,
            name: 'Keyless Consistent Scramble',
            description: 'Consistent character scramble that inherits column key',
            action: 'character_scramble',
            key_name: null,
            transform_params: { consistent: true, preserve_case: true },
            built_in: false,
            created_by: 'alex.steward',
            created_at: '2026-11-15T10:00:00Z',
            updated_at: '2026-11-15T10:00:00Z',
          },
        ]),
      ),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // mrn starts with tokenize + patient-token-key
    expect(
      await screen.findByRole('button', { name: /configure parameters for mrn/i }),
    ).toHaveTextContent(/patient-token-key/i);

    await user.click(screen.getByRole('checkbox', { name: /select column mrn/i }));
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkPresetSelect = await within(bulkBar).findByLabelText(
      /apply preset to selected columns/i,
    );
    await waitFor(() => {
      expect(
        within(bulkPresetSelect).getByRole('option', { name: /keyless consistent scramble/i }),
      ).toBeInTheDocument();
    });

    await user.selectOptions(bulkPresetSelect, keylessConsistentPresetId);
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    expect(screen.getByLabelText('Action for mrn')).toHaveValue('character_scramble');
    expect(screen.getByRole('button', { name: /configure parameters for mrn/i })).toHaveTextContent(
      /patient-token-key/i,
    );
  });

  it('never stamps legacy preset consistent_with onto target columns during bulk apply', async () => {
    const user = userEvent.setup();
    const legacyPresetId = '00000000-0000-0000-0000-000000000995';

    server.use(
      http.get(`${API_BASE}/transform-presets`, () =>
        HttpResponse.json([
          {
            id: legacyPresetId,
            name: 'Legacy Shift With Foreign Key',
            description: 'Legacy preset with foreign consistent_with',
            action: 'date_shift',
            key_name: null,
            transform_params: { max_days: 45, consistent_with: 'foreign_col' },
            built_in: false,
            created_by: 'u-steward',
            updated_by: 'u-steward',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ]),
      ),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    await user.click(await screen.findByRole('checkbox', { name: /select column mrn/i }));
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkPresetSelect = within(bulkBar).getByLabelText(/apply preset to selected columns/i);
    await user.selectOptions(bulkPresetSelect, legacyPresetId);
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    // Open mrn's TransformPresetDrawer and confirm foreign_col was never stamped.
    const grid = screen.getByTestId('policy-column-grid');
    await user.click(within(grid).getByRole('button', { name: /configure parameters for mrn/i }));
    const drawer = screen.getByRole('dialog');
    const consistentSelect = within(drawer).getByLabelText(/^consistent with$/i);
    expect(consistentSelect).toHaveValue('');
    expect(within(drawer).queryByText(/foreign_col/i)).not.toBeInTheDocument();
  });

  it('restores focus to Undo on Discard draft, to Submit on Save draft success, and keeps focus on Save draft when save fails', async () => {
    const user = userEvent.setup();
    let failNextSave = true;

    server.use(
      http.post(`${API_BASE}/policies/${POLICY_CLINICAL}/versions`, () => {
        if (failNextSave) {
          failNextSave = false;
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Temporary save failure.' } },
            { status: 500 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const actionSelect = await screen.findByLabelText('Action for mrn');
    await user.selectOptions(actionSelect, 'redact');

    // 1. Discard draft unmounts itself and hands focus to the Undo button in the undo banner.
    const discardBtn = screen.getByRole('button', { name: /discard draft/i });
    discardBtn.focus();
    expect(discardBtn).toHaveFocus();
    await user.click(discardBtn);

    const undoBanner = await screen.findByTestId('policy-undo-banner');
    const undoBtn = within(undoBanner).getByRole('button', { name: /^undo$/i });
    expect(undoBtn).toHaveFocus();

    // Restore the draft so dirty is true again.
    await user.click(undoBtn);
    const saveBtn = await screen.findByRole('button', { name: /save as v\d+ \(draft\)/i });
    expect(saveBtn).toBeEnabled();

    // 2. Failed save keeps dirty=true and keeps focus on the Save button (no stale focus restore).
    saveBtn.focus();
    expect(saveBtn).toHaveFocus();
    await user.click(saveBtn);
    await screen.findByText(/temporary save failure\./i);
    expect(saveBtn).toBeEnabled();
    expect(saveBtn).toHaveFocus();

    // 3. Successful save disables the Save button and hands focus to Submit v{N} for Approval.
    await user.click(saveBtn);
    await waitFor(() => {
      expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
    });
    const submitBtn = screen.getByRole('button', { name: /submit v\d+ for approval/i });
    await waitFor(() => {
      expect(submitBtn).toHaveFocus();
    });
  });

  it('restores focus to Review & Apply when auto-opened RecommendedRulesDrawer closes and falls back to #main-content when recommendations clear', async () => {
    const user = userEvent.setup();
    let remainingRecommendations = 1;

    server.use(
      http.post(`${API_BASE}/policies/${POLICY_CLINICAL}/privacy-summary`, () =>
        HttpResponse.json({
          policy_id: POLICY_CLINICAL,
          snapshot_id: SNAP_CLINICAL_FULL,
          environment: 'lower-env',
          total_columns: 1,
          at_risk_columns: remainingRecommendations,
          protected_columns: remainingRecommendations === 0 ? 1 : 0,
          not_sensitive_columns: 0,
          at_risk_pct: remainingRecommendations === 0 ? 0 : 100,
          protected_pct: remainingRecommendations === 0 ? 100 : 0,
          not_sensitive_pct: 0,
          total_recommendations: remainingRecommendations,
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              total_columns: 1,
              at_risk_columns: remainingRecommendations,
              protected_columns: remainingRecommendations === 0 ? 1 : 0,
              at_risk_column_names: remainingRecommendations === 0 ? [] : ['mrn'],
            },
          ],
          recommendation_groups:
            remainingRecommendations === 0
              ? []
              : [
                  {
                    label: 'phi.direct',
                    column_count: 1,
                    recommended_action: 'redact',
                    v1_action: 'redact',
                    items: [
                      {
                        schema_name: 'dbo',
                        table_name: 'Patients',
                        table_ref: 'dbo.Patients',
                        column_name: 'mrn',
                        logical_type: 'utf8',
                        label: 'phi.direct',
                        label_source: 'approved',
                        current_action: 'tokenize',
                        recommended_action: 'redact',
                        v1_action: 'redact',
                        rationale: 'Direct PHI identifier.',
                        confidence_score: 0.99,
                        detector: 'mrn_pattern',
                      },
                    ],
                  },
                ],
        }),
      ),
    );

    window.history.replaceState(null, '', '/policies?panel=recommendations');
    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

      // Drawer auto-opens from initialPanel === 'recommendations' with no connected prior trigger.
      await screen.findByTestId('recommended-rules-drawer');

      // Pressing Escape restores focus to the PrivacyHubSummaryStrip Review & Apply button.
      await user.keyboard('{Escape}');
      await waitFor(() => {
        expect(screen.queryByTestId('recommended-rules-drawer')).not.toBeInTheDocument();
      });
      const reviewApplyBtn = screen.getByTestId('privacy-hub-review-apply-btn');
      expect(reviewApplyBtn).toHaveFocus();

      // Re-open, apply all recommendations so the trigger button unmounts, and verify fallback to #main-content.
      await user.click(reviewApplyBtn);
      await screen.findByTestId('recommended-rules-drawer');
      remainingRecommendations = 0;
      await user.click(screen.getByTestId('recommended-rules-apply-btn'));
      await waitFor(() => {
        expect(screen.queryByTestId('recommended-rules-drawer')).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(document.getElementById('main-content')).toHaveFocus();
      });
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  it('shows grid-level key loading and error banners with Retry recovery and manual key input fallback in All Columns view', async () => {
    const user = userEvent.setup();
    let failKeys = true;
    let releaseFirstKeys!: () => void;
    const firstKeysGate = new Promise<void>((resolve) => {
      releaseFirstKeys = resolve;
    });

    server.use(
      http.get(`${API_BASE}/keys`, async () => {
        if (failKeys) {
          await firstKeysGate;
          return HttpResponse.json({ error: 'keys service unavailable' }, { status: 503 });
        }
        return HttpResponse.json([
          {
            id: 'k-patient-1',
            name: 'patient-token-key',
            purpose: 'tokenization',
            version: 1,
            algorithm: 'hmac-sha256',
            created_at: '2026-01-01T00:00:00Z',
          },
        ]);
      }),
    );

    renderAppAs('casey.admin', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    await user.click(await screen.findByRole('button', { name: /^all columns$/i }));
    await screen.findByTestId('policy-all-columns-grid');

    // While /keys is loading: grid-level loading strip appears and no (unregistered) suffix renders.
    expect(await screen.findByTestId('policy-column-grid-keys-loading')).toHaveTextContent(
      'Loading tokenization keys…',
    );
    const mrnKeyWhileLoading = screen.getByLabelText('Key name for dbo.Patients.mrn');
    expect(mrnKeyWhileLoading.tagName).toBe('SELECT');
    expect(mrnKeyWhileLoading).toBeDisabled();
    expect(mrnKeyWhileLoading).toHaveValue('patient-token-key');
    expect(screen.queryByText(/\(unregistered\)/i)).not.toBeInTheDocument();

    // Release first /keys request with 503 -> warning banner with Retry and manual TextInput fallback.
    releaseFirstKeys();
    const errorBanner = await screen.findByTestId('policy-column-grid-keys-error');
    expect(errorBanner).toHaveTextContent('Could not load tokenization keys');
    const mrnKeyOnError = screen.getByLabelText('Key name for dbo.Patients.mrn');
    expect(mrnKeyOnError.tagName).toBe('INPUT');
    expect(mrnKeyOnError).toBeEnabled();
    expect(mrnKeyOnError).toHaveValue('patient-token-key');
    expect(screen.queryByText(/\(unregistered\)/i)).not.toBeInTheDocument();

    // Click Retry -> /keys succeeds, banner disappears, select renders registered key version.
    failKeys = false;
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('policy-column-grid-keys-error')).not.toBeInTheDocument();
    });
    const mrnKeyRecovered = screen.getByLabelText('Key name for dbo.Patients.mrn');
    expect(mrnKeyRecovered.tagName).toBe('SELECT');
    expect(mrnKeyRecovered).toBeEnabled();
    expect(
      within(mrnKeyRecovered).getByRole('option', { name: 'patient-token-key (v1)' }),
    ).toBeInTheDocument();
  });

  it('supports bulk preset selection, presets error retry, lower-env guardrails, mutual exclusion, and cross-table preset application in All Columns view', async () => {
    const user = userEvent.setup();
    let failPresets = true;
    server.use(
      http.get(`${API_BASE}/transform-presets`, () => {
        if (failPresets) {
          return HttpResponse.json({ error: 'presets temporarily unavailable' }, { status: 503 });
        }
        return HttpResponse.json([
          {
            id: 'preset-zip3',
            name: 'ZIP3 Safe Harbor',
            description: 'Generalize ZIP to 3 digits',
            action: 'generalize',
            key_name: null,
            transform_params: { prefix_len: 3 },
            built_in: true,
            created_by: 'system',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 'preset-dob-shift',
            name: 'HIPAA Safe Harbor DOB Shift',
            description: 'Consistent date shift',
            action: 'date_shift',
            key_name: 'patient-token-key',
            transform_params: { max_days: 30 },
            built_in: true,
            created_by: 'system',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ]);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    await user.click(await screen.findByRole('button', { name: /^all columns$/i }));
    const grid = await screen.findByTestId('policy-all-columns-grid');
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });

    // Presets query error surfaces Retry inside AllColumnsRuleEditor's BulkColumnActionBar.
    expect(await within(bulkBar).findByText('Could not load presets')).toBeInTheDocument();
    failPresets = false;
    await user.click(within(bulkBar).getByRole('button', { name: /retry/i }));
    const bulkPresetSelect = await within(bulkBar).findByLabelText(
      /apply preset to selected columns/i,
    );

    // Filter to patient_id across included tables (dbo.Patients and dbo.Encounters) and select both.
    await user.type(screen.getByLabelText(/^filter columns$/i), 'patient_id');
    await user.click(screen.getByLabelText(/included tables only/i));
    await user.click(within(grid).getByRole('checkbox', { name: /select all visible columns/i }));
    expect(within(bulkBar).getByText('2 selected')).toBeInTheDocument();

    const bulkClassificationSelect = within(bulkBar).getByLabelText(/bulk classification/i);
    const bulkActionSelect = within(bulkBar).getByLabelText(/bulk action/i);
    const applyButton = within(bulkBar).getByRole('button', { name: /^apply$/i });

    // Switch bulk classification to public -> ZIP3 Safe Harbor is enabled and selectable.
    await user.selectOptions(bulkClassificationSelect, 'public');
    const zip3Option = within(bulkPresetSelect).getByRole('option', { name: 'ZIP3 Safe Harbor' });
    expect(zip3Option).toBeEnabled();
    await user.selectOptions(bulkPresetSelect, (zip3Option as HTMLOptionElement).value);
    expect(applyButton).toBeEnabled();

    // Switch bulk classification to phi.direct -> active generalize preset becomes invalid:
    // preset select is aria-invalid, alert renders, and Apply is disabled.
    await user.selectOptions(bulkClassificationSelect, 'phi.direct');
    expect(bulkPresetSelect).toHaveAttribute('aria-invalid', 'true');
    expect(applyButton).toBeDisabled();
    expect(within(bulkBar).getByRole('alert')).toHaveTextContent(
      /blocked in lower-env: `generalize` is not allowed for phi\.direct/i,
    );
    expect(
      within(bulkPresetSelect).getByRole('option', {
        name: 'ZIP3 Safe Harbor (Blocked in lower-env)',
      }),
    ).toBeDisabled();

    // Selecting an explicit bulk action clears bulkPresetId (and vice versa).
    await user.selectOptions(bulkActionSelect, 'redact');
    expect(bulkPresetSelect).toHaveValue('__unchanged__');
    expect(bulkActionSelect).toHaveValue('redact');

    // Reset classification to Keep classification and pick a valid lower-env preset.
    await user.selectOptions(bulkClassificationSelect, '__unchanged__');
    const dobShiftOption = within(bulkPresetSelect).getByRole('option', {
      name: 'HIPAA Safe Harbor DOB Shift',
    });
    await user.selectOptions(bulkPresetSelect, (dobShiftOption as HTMLOptionElement).value);
    expect(bulkActionSelect).toHaveValue('__unchanged__');
    expect(applyButton).toBeEnabled();

    // Apply across both tables and verify both columns updated + multi-table undo banner announces preset name.
    await user.click(applyButton);
    expect(within(grid).getByLabelText('Action for dbo.Patients.patient_id')).toHaveValue(
      'date_shift',
    );
    expect(within(grid).getByLabelText('Action for dbo.Encounters.patient_id')).toHaveValue(
      'date_shift',
    );
    expect(
      within(grid).getByRole('button', {
        name: /configure parameters for dbo\.Patients\.patient_id/i,
      }),
    ).toHaveTextContent(/patient-token-key.*±30d/i);
    expect(
      within(grid).getByRole('button', {
        name: /configure parameters for dbo\.Encounters\.patient_id/i,
      }),
    ).toHaveTextContent(/patient-token-key.*±30d/i);
    expect(screen.getByTestId('policy-undo-banner')).toHaveTextContent(
      /applied preset "HIPAA Safe Harbor DOB Shift" to 2 columns across 2 tables/i,
    );
  });

  it('archives a dirty policy via Discard draft & archive without trapping navigation even when Show archived is enabled, and restores edits on failure', async () => {
    const user = userEvent.setup();
    const stewardId = '00000000-0000-4000-8001-000000000002';
    const clinicalId = '00000000-0000-4000-8008-000000000001';
    const prodPolicyId = '00000000-0000-4000-8008-000000000003';

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // 1. Make an edit on bound policy Lower-Env Clinical De-ID and try Discard draft & archive -> 409 restores edits.
    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_archive_fail');
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const boundArchiveRegion = screen.getByRole('region', {
      name: /archive policy confirmation/i,
    });
    expect(within(boundArchiveRegion).getByTestId('archive-dirty-warning')).toBeInTheDocument();
    expect(
      within(boundArchiveRegion).queryByRole('button', { name: /confirm archive/i }),
    ).not.toBeInTheDocument();
    expect(
      within(boundArchiveRegion).getByRole('button', { name: /save as v4 & archive/i }),
    ).toBeInTheDocument();
    await user.click(
      within(boundArchiveRegion).getByRole('button', { name: /discard draft & archive/i }),
    );

    expect(await within(boundArchiveRegion).findByRole('alert')).toHaveTextContent(
      /clinical-lowerenv-to-clickhouse/i,
    );
    // Edits are restored so the author does not lose work on archive failure.
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(loadPolicyDraft(stewardId, null, clinicalId)).not.toBeNull();

    // Discard edits cleanly so we can switch to the unbound policy.
    await user.click(screen.getByRole('button', { name: /^discard draft$/i }));
    expect(screen.queryByTestId('unsaved-changes-badge')).not.toBeInTheDocument();

    // 2. Enable Show archived, switch to unbound Analytics Prod Export, make it dirty, and Discard draft & archive.
    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(sidebar).getByRole('switch', { name: /show archived/i }));
    await user.click(within(sidebar).getByRole('button', { name: /analytics prod export/i }));
    await screen.findByRole('heading', { name: 'Analytics Prod Export' });

    const prodEntity = await screen.findByLabelText(/entity type/i);
    await user.clear(prodEntity);
    await user.type(prodEntity, 'encounter_dirty');
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const prodArchiveRegion = screen.getByRole('region', {
      name: /archive policy confirmation/i,
    });
    await user.click(
      within(prodArchiveRegion).getByRole('button', { name: /discard draft & archive/i }),
    );

    expect(await screen.findByTestId('policy-archived-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('unsaved-changes-badge')).not.toBeInTheDocument();
    expect(loadPolicyDraft(stewardId, null, prodPolicyId)).toBeNull();

    // Switching away must NOT open the dirty navigation guard modal.
    await user.click(within(sidebar).getByRole('button', { name: /lower-env clinical de-id/i }));
    expect(
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
  });

  it('archives a dirty policy via Save as vN & archive and aborts archive if save fails', async () => {
    const user = userEvent.setup();
    const stewardId = '00000000-0000-4000-8001-000000000002';
    const prodPolicyId = '00000000-0000-4000-8008-000000000003';

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(sidebar).getByRole('button', { name: /analytics prod export/i }));
    await screen.findByRole('heading', { name: 'Analytics Prod Export' });

    const prodEntity = await screen.findByLabelText(/entity type/i);
    await user.clear(prodEntity);
    await user.type(prodEntity, 'encounter_saved_before_archive');
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // 1. If saving the version fails, archive must be aborted and error shown inline.
    let archiveCalled = false;
    server.use(
      http.post(
        `${API_BASE}/policies/${prodPolicyId}/versions`,
        () =>
          HttpResponse.json(
            { error: { code: 'VALIDATION_ERROR', message: 'simulated version save failure' } },
            { status: 422 },
          ),
        { once: true },
      ),
      http.post(`${API_BASE}/policies/${prodPolicyId}/archive`, () => {
        archiveCalled = true;
        return HttpResponse.json({ error: 'should not be called' }, { status: 500 });
      }),
    );

    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const archiveRegion = screen.getByRole('region', { name: /archive policy confirmation/i });
    await user.click(within(archiveRegion).getByRole('button', { name: /save as v2 & archive/i }));
    expect(await within(archiveRegion).findByRole('alert')).toHaveTextContent(
      /simulated version save failure/i,
    );
    expect(archiveCalled).toBe(false);
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // 2. Restore normal handlers and retry Save as v2 & archive -> persists v2 and archives cleanly.
    server.resetHandlers();
    await user.click(within(archiveRegion).getByRole('button', { name: /save as v2 & archive/i }));

    await waitFor(() => {
      expect(
        within(sidebar).queryByRole('button', { name: /analytics prod export/i }),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      'Saved v2 and archived policy "Analytics Prod Export".',
    );
    expect(loadPolicyDraft(stewardId, null, prodPolicyId)).toBeNull();
  });

  it('ignores and purges stale sessionStorage drafts when reopening an archived policy', async () => {
    const user = userEvent.setup();
    const stewardId = '00000000-0000-4000-8001-000000000002';
    const archivedPolicyId = '44444444-4444-4444-4444-444444444404';

    savePolicyDraft(stewardId, null, {
      policyId: archivedPolicyId,
      policyName: 'Legacy Billing Masking',
      baseVersionId: 'ver-stale',
      baseVersionNumber: 1,
      draft: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [{ column: 'mrn', action: 'tokenize', classification: 'phi.direct' }],
            rows: [],
          },
        ],
      },
      updatedAt: '2026-12-20T10:00:00Z',
    });
    expect(loadPolicyDraft(stewardId, null, archivedPolicyId)).not.toBeNull();

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(sidebar).getByRole('switch', { name: /show archived/i }));
    await user.click(
      await within(sidebar).findByRole('button', { name: /legacy billing masking/i }),
    );

    expect(
      await screen.findByRole('heading', { name: 'Legacy Billing Masking' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('policy-archived-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('unsaved-changes-badge')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(loadPolicyDraft(stewardId, null, archivedPolicyId)).toBeNull();
    });

    // Switching back to another policy must not trigger a dirty guard modal.
    await user.click(within(sidebar).getByRole('button', { name: /lower-env clinical de-id/i }));
    expect(
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
  });

  it('clones a dirty policy with Carry unsaved edits to clone as draft using copy_rules: false and transfers the draft cleanly', async () => {
    const user = userEvent.setup();
    const stewardId = '00000000-0000-4000-8001-000000000002';
    const clinicalId = '00000000-0000-4000-8008-000000000001';

    let capturedCloneBody: Record<string, unknown> | null = null;
    server.use(
      http.post(`${API_BASE}/policies/${clinicalId}/clone`, async ({ request }) => {
        capturedCloneBody = (await request.clone().json()) as Record<string, unknown>;
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_carried');
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    const form = screen.getByRole('form', { name: /clone policy/i });
    const disposition = within(form).getByTestId('clone-draft-disposition');
    expect(within(disposition).getByText(/you have unsaved draft edits/i)).toBeInTheDocument();
    expect(
      within(disposition).getByRole('radio', { name: /carry unsaved edits to clone as draft/i }),
    ).toBeChecked();

    const nameInput = within(form).getByLabelText(/^new policy name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Clinical Carried Clone');
    await user.click(within(form).getByRole('button', { name: /^create clone$/i }));

    // Navigates directly to the new clone with NO dirty guard modal.
    expect(
      await screen.findByRole('heading', { name: 'Clinical Carried Clone' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
    expect(capturedCloneBody).toMatchObject({
      name: 'Clinical Carried Clone',
      copy_rules: false,
    });

    // Source policy draft is cleared; cloned policy opens with transferred edits ready to save as v1.
    expect(loadPolicyDraft(stewardId, null, clinicalId)).toBeNull();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save as v1 \(draft\)/i })).toBeEnabled();
    expect(await screen.findByLabelText(/entity type/i)).toHaveValue('patient_carried');
  });

  it('clones a dirty policy with Save as vN first, then clone vN and aborts clone if save fails', async () => {
    const user = userEvent.setup();
    const stewardId = '00000000-0000-4000-8001-000000000002';
    const clinicalId = '00000000-0000-4000-8008-000000000001';

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_save_first');
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    const form = screen.getByRole('form', { name: /clone policy/i });
    await user.click(within(form).getByRole('radio', { name: /save as v4 first, then clone v4/i }));
    const nameInput = within(form).getByLabelText(/^new policy name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Clinical Saved V4 Clone');

    // 1. Fail the version save -> clone must not fire and error renders inline.
    let cloneCalled = false;
    server.use(
      http.post(
        `${API_BASE}/policies/${clinicalId}/versions`,
        () =>
          HttpResponse.json(
            { error: { code: 'VALIDATION_ERROR', message: 'simulated v4 validation error' } },
            { status: 422 },
          ),
        { once: true },
      ),
      http.post(`${API_BASE}/policies/${clinicalId}/clone`, () => {
        cloneCalled = true;
        return HttpResponse.json({ error: 'should not be called' }, { status: 500 });
      }),
    );

    await user.click(within(form).getByRole('button', { name: /^create clone$/i }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      /simulated v4 validation error/i,
    );
    expect(cloneCalled).toBe(false);

    // 2. Restore handlers and retry -> saves v4, clones v4, navigates cleanly.
    server.resetHandlers();
    await user.click(within(form).getByRole('button', { name: /^create clone$/i }));

    expect(
      await screen.findByRole('heading', { name: 'Clinical Saved V4 Clone' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      'Saved v4 and cloned policy "Clinical Saved V4 Clone" with draft v1 rules.',
    );
    expect(loadPolicyDraft(stewardId, null, clinicalId)).toBeNull();
    expect(await screen.findByLabelText(/entity type/i)).toHaveValue('patient_save_first');
  });

  it('clones a dirty policy with Clone saved vN and keep edits here without navigating or firing the dirty guard', async () => {
    const user = userEvent.setup();

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_keep_here');
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    const form = screen.getByRole('form', { name: /clone policy/i });
    await user.click(
      within(form).getByRole('radio', { name: /clone saved v3 and keep edits here/i }),
    );
    const nameInput = within(form).getByLabelText(/^new policy name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Clinical Saved V3 Branch');
    await user.click(within(form).getByRole('button', { name: /^create clone$/i }));

    // Author remains on Lower-Env Clinical De-ID with edits intact and no dirty guard dialog.
    const statusRegion = screen.getByTestId('policy-status-region');
    await waitFor(() => {
      expect(statusRegion).toHaveTextContent(/cloned policy "Clinical Saved V3 Branch"/i);
    });
    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Lower-Env Clinical De-ID' })).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('patient_keep_here');

    // Status banner provides an "Open <cloned.name>" action button.
    expect(
      screen.getByRole('button', { name: 'Open Clinical Saved V3 Branch' }),
    ).toBeInTheDocument();
  });

  it('disables BulkColumnActionBar Apply and blocks bulk mutations in preserve_destination mode while preserving selection and staged inputs across mode switches', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const mrnSelectCheckbox = await screen.findByRole('checkbox', { name: /select column mrn/i });
    const mrnAllowCheckbox = screen.getByRole('checkbox', { name: /allow column mrn/i });
    const mrnActionSelect = screen.getByLabelText<HTMLSelectElement>('Action for mrn');
    const initialMrnAction = mrnActionSelect.value;
    expect(mrnAllowCheckbox).toBeChecked();

    await user.click(mrnSelectCheckbox);
    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkClassificationSelect = within(bulkBar).getByLabelText(/bulk classification/i);
    const bulkActionSelect = within(bulkBar).getByLabelText(/bulk action/i);
    const bulkPresetSelect = within(bulkBar).getByLabelText(/apply preset to selected columns/i);
    const allowBtn = within(bulkBar).getByRole('button', { name: /^allow$/i });
    const denyBtn = within(bulkBar).getByRole('button', { name: /^deny$/i });
    const applyBtn = within(bulkBar).getByRole('button', { name: /^apply$/i });

    await user.selectOptions(bulkClassificationSelect, 'phi.direct');
    await user.selectOptions(bulkActionSelect, 'redact');
    expect(applyBtn).toBeEnabled();

    // Switch table mode to preserve_destination: every BulkColumnActionBar control locks immediately.
    const modeSelect = screen.getByRole('combobox', { name: /table mode for dbo\.patients/i });
    await user.selectOptions(modeSelect, 'preserve_destination');

    expect(allowBtn).toBeDisabled();
    expect(denyBtn).toBeDisabled();
    expect(bulkClassificationSelect).toBeDisabled();
    expect(bulkActionSelect).toBeDisabled();
    expect(bulkPresetSelect).toBeDisabled();
    expect(applyBtn).toBeDisabled();

    // Saved column rule stays unchanged even if bulk buttons receive click events.
    fireEvent.click(applyBtn);
    fireEvent.click(denyBtn);
    fireEvent.click(allowBtn);
    expect(mrnActionSelect).toHaveValue(initialMrnAction);
    expect(mrnAllowCheckbox).toBeChecked();

    // Switching back to de_identify restores Apply with prior selection and staged choices intact.
    await user.selectOptions(modeSelect, 'de_identify');
    expect(within(bulkBar).getByText('1 selected')).toBeInTheDocument();
    expect(mrnSelectCheckbox).toBeChecked();
    expect(bulkClassificationSelect).toHaveValue('phi.direct');
    expect(bulkActionSelect).toHaveValue('redact');
    expect(applyBtn).toBeEnabled();

    await user.click(applyBtn);
    expect(mrnActionSelect).toHaveValue('redact');
  });

  it('preserves saved v1 rules across a 409 clone retry from a dirty v0 policy', async () => {
    const user = userEvent.setup();

    let versionSaveCalls = 0;
    const cloneBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post(`${API_BASE}/policies/:id/versions`, () => {
        versionSaveCalls += 1;
        return undefined;
      }),
      http.post(`${API_BASE}/policies/:id/clone`, async ({ request }) => {
        cloneBodies.push((await request.clone().json()) as Record<string, unknown>);
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // Create a brand-new v0 policy.
    await user.click(screen.getByRole('button', { name: /new policy/i }));
    const createForm = screen.getByRole('form', { name: /create policy/i });
    await within(createForm).findByRole('option', { name: 'claims-postgres' });
    await user.type(within(createForm).getByLabelText(/^name$/i), 'V0 Source Policy');
    await user.click(within(createForm).getByRole('button', { name: /^create policy$/i }));
    expect(await screen.findByRole('heading', { name: 'V0 Source Policy' })).toBeInTheDocument();

    // Edit rules on the v0 policy so it enters dirty state.
    await user.click(await screen.findByRole('switch', { name: /include table dbo\.Patients/i }));
    await user.click(await screen.findByRole('checkbox', { name: /allow column patient_id/i }));
    const rowRulesSection = await screen.findByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'V0_CLONE_RETRY'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // Open Clone panel and choose Save as v1 first, then clone v1.
    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    const cloneForm = screen.getByRole('form', { name: /clone policy/i });
    await user.click(
      within(cloneForm).getByRole('radio', { name: /save as v1 first, then clone v1/i }),
    );

    // Submit with an existing active policy name to trigger HTTP 409 conflict on clone.
    const nameInput = within(cloneForm).getByLabelText(/^new policy name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Lower-Env Clinical De-ID');
    await user.click(within(cloneForm).getByRole('button', { name: /^create clone$/i }));

    // Save succeeded once, clone failed with 409, panel stays open with saved-v1 note and checked copy-rules box.
    expect(await within(cloneForm).findByRole('alert')).toHaveTextContent(/already exists/i);
    expect(versionSaveCalls).toBe(1);
    expect(cloneBodies).toHaveLength(1);
    expect(cloneBodies[0]).toMatchObject({
      name: 'Lower-Env Clinical De-ID',
      copy_rules: true,
      source_version: 1,
    });

    const savedNote = within(cloneForm).getByTestId('clone-saved-version-note');
    expect(savedNote).toHaveTextContent(/draft v1 was saved on "V0 Source Policy"/i);
    const copyCheckbox = within(cloneForm).getByRole('checkbox', {
      name: /copy v1 allow-list and column rules as draft v1/i,
    });
    expect(copyCheckbox).toBeChecked();

    // Rename and retry -> sends copy_rules: true and source_version: 1 without saving a second version.
    await user.clear(nameInput);
    await user.type(nameInput, 'V0 Retried Clone');
    await user.click(within(cloneForm).getByRole('button', { name: /^create clone$/i }));

    expect(await screen.findByRole('heading', { name: 'V0 Retried Clone' })).toBeInTheDocument();
    expect(versionSaveCalls).toBe(1);
    expect(cloneBodies).toHaveLength(2);
    expect(cloneBodies[1]).toMatchObject({
      name: 'V0 Retried Clone',
      copy_rules: true,
      source_version: 1,
    });
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      'Cloned policy "V0 Retried Clone" with draft v1 rules.',
    );
    expect(
      await screen.findByText(/exclude when facility_code = 'V0_CLONE_RETRY'/i),
    ).toBeInTheDocument();
  });

  it('allows unchecking copy-rules before retrying a failed v0 save-first clone to create an empty v0 clone', async () => {
    const user = userEvent.setup();

    let versionSaveCalls = 0;
    const cloneBodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post(`${API_BASE}/policies/:id/versions`, () => {
        versionSaveCalls += 1;
        return undefined;
      }),
      http.post(`${API_BASE}/policies/:id/clone`, async ({ request }) => {
        cloneBodies.push((await request.clone().json()) as Record<string, unknown>);
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    await user.click(screen.getByRole('button', { name: /new policy/i }));
    const createForm = screen.getByRole('form', { name: /create policy/i });
    await within(createForm).findByRole('option', { name: 'claims-postgres' });
    await user.type(within(createForm).getByLabelText(/^name$/i), 'V0 Opt Out Source');
    await user.click(within(createForm).getByRole('button', { name: /^create policy$/i }));
    expect(await screen.findByRole('heading', { name: 'V0 Opt Out Source' })).toBeInTheDocument();

    await user.click(await screen.findByRole('switch', { name: /include table dbo\.Patients/i }));
    await user.click(await screen.findByRole('checkbox', { name: /allow column patient_id/i }));
    const rowRulesSection = await screen.findByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'V0_OPT_OUT'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    const cloneForm = screen.getByRole('form', { name: /clone policy/i });
    await user.click(
      within(cloneForm).getByRole('radio', { name: /save as v1 first, then clone v1/i }),
    );
    const nameInput = within(cloneForm).getByLabelText(/^new policy name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Lower-Env Clinical De-ID');
    await user.click(within(cloneForm).getByRole('button', { name: /^create clone$/i }));

    expect(await within(cloneForm).findByRole('alert')).toHaveTextContent(/already exists/i);

    const copyCheckbox = within(cloneForm).getByRole('checkbox', {
      name: /copy v1 allow-list and column rules as draft v1/i,
    });
    expect(copyCheckbox).toBeChecked();
    await user.click(copyCheckbox);
    expect(copyCheckbox).not.toBeChecked();

    await user.clear(nameInput);
    await user.type(nameInput, 'V0 Empty Retry Clone');
    await user.click(within(cloneForm).getByRole('button', { name: /^create clone$/i }));

    expect(
      await screen.findByRole('heading', { name: 'V0 Empty Retry Clone' }),
    ).toBeInTheDocument();
    expect(versionSaveCalls).toBe(1);
    expect(cloneBodies).toHaveLength(2);
    expect(cloneBodies[1]).toMatchObject({
      name: 'V0 Empty Retry Clone',
      copy_rules: false,
    });
    expect(cloneBodies[1]).not.toHaveProperty('source_version');
    expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
      'Cloned policy "V0 Empty Retry Clone".',
    );
  });

  it('clears clone saved-version retry state when canceling or making new unsaved edits after a failed v0 save-first clone', async () => {
    const user = userEvent.setup();

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    await user.click(screen.getByRole('button', { name: /new policy/i }));
    const createForm = screen.getByRole('form', { name: /create policy/i });
    await within(createForm).findByRole('option', { name: 'claims-postgres' });
    await user.type(within(createForm).getByLabelText(/^name$/i), 'V0 Cancel And Reedit');
    await user.click(within(createForm).getByRole('button', { name: /^create policy$/i }));
    expect(
      await screen.findByRole('heading', { name: 'V0 Cancel And Reedit' }),
    ).toBeInTheDocument();

    await user.click(await screen.findByRole('switch', { name: /include table dbo\.Patients/i }));
    await user.click(await screen.findByRole('checkbox', { name: /allow column patient_id/i }));
    const rowRulesSection = await screen.findByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'V0_RESET_1'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    // Trigger save_first -> 409 conflict.
    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    let cloneForm = screen.getByRole('form', { name: /clone policy/i });
    await user.click(
      within(cloneForm).getByRole('radio', { name: /save as v1 first, then clone v1/i }),
    );
    const nameInput = within(cloneForm).getByLabelText(/^new policy name$/i);
    await user.clear(nameInput);
    await user.type(nameInput, 'Lower-Env Clinical De-ID');
    await user.click(within(cloneForm).getByRole('button', { name: /^create clone$/i }));

    expect(await within(cloneForm).findByRole('alert')).toHaveTextContent(/already exists/i);
    expect(within(cloneForm).getByTestId('clone-saved-version-note')).toBeInTheDocument();

    // 1. Making new unsaved edits while the clone panel is open returns to dirty draft mode and clears the saved-version note.
    const refreshedRowRules = await screen.findByRole('region', { name: /row rules/i });
    await user.type(
      within(refreshedRowRules).getByLabelText(/row rule expression/i),
      "facility_code = 'V0_RESET_2'",
    );
    await user.click(within(refreshedRowRules).getByRole('button', { name: /^add rule$/i }));
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(within(cloneForm).queryByTestId('clone-saved-version-note')).not.toBeInTheDocument();
    expect(within(cloneForm).getByTestId('clone-draft-disposition')).toBeInTheDocument();

    // 2. Save as v2 first -> 409 conflict, then Cancel -> reopening starts clean without the retry note.
    await user.click(
      within(cloneForm).getByRole('radio', { name: /save as v2 first, then clone v2/i }),
    );
    await user.click(within(cloneForm).getByRole('button', { name: /^create clone$/i }));
    expect(await within(cloneForm).findByTestId('clone-saved-version-note')).toHaveTextContent(
      /draft v2 was saved on "V0 Cancel And Reedit"/i,
    );

    await user.click(within(cloneForm).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('form', { name: /clone policy/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    cloneForm = screen.getByRole('form', { name: /clone policy/i });
    expect(within(cloneForm).queryByTestId('clone-saved-version-note')).not.toBeInTheDocument();
    expect(
      within(cloneForm).getByRole('checkbox', {
        name: /copy v2 allow-list and column rules as draft v1/i,
      }),
    ).toBeChecked();
  });
});

describe('BulkColumnActionBar', () => {
  const noop = () => {};

  function getResolvedDescribedByIds(element: HTMLElement): string[] {
    const raw = element.getAttribute('aria-describedby');
    if (!raw) return [];
    const ids = raw.trim().split(/\s+/).filter(Boolean);
    for (const id of ids) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    return ids;
  }

  function renderBulkBar(
    overrides: Partial<Parameters<typeof BulkColumnActionBar>[0]> = {},
  ): ReturnType<typeof render> {
    return render(
      <BulkColumnActionBar
        editable
        selectedCount={2}
        bulkClassification="__unchanged__"
        onChangeBulkClassification={noop}
        bulkAction="tokenize"
        onChangeBulkAction={noop}
        bulkKeyName=""
        onChangeBulkKeyName={noop}
        canApplyBulkAttributes
        forbiddenActions={['keep', 'generalize']}
        bulkAlertMessage={null}
        onBulkAllow={noop}
        onBulkDeny={noop}
        onBulkApply={noop}
        {...overrides}
      />,
    );
  }

  it('links only the informational guardrail hint when action is allowed and no bulk alert is present', () => {
    renderBulkBar({
      bulkAction: 'tokenize',
      forbiddenActions: ['keep', 'generalize'],
      bulkAlertMessage: null,
    });

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkActionSelect = within(bulkBar).getByLabelText(/bulk action/i);
    const hint = within(bulkBar).getByText(/blocked in lower-env: keep, generalize/i);

    expect(bulkActionSelect).not.toHaveAttribute('aria-invalid');
    expect(within(bulkBar).queryByRole('alert')).not.toBeInTheDocument();
    expect(hint.id).not.toBe('');
    expect(getResolvedDescribedByIds(bulkActionSelect)).toEqual([hint.id]);
  });

  it('omits aria-describedby when no guardrail notice or bulk alert is rendered', () => {
    renderBulkBar({
      bulkAction: 'tokenize',
      forbiddenActions: [],
      bulkAlertMessage: null,
    });

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkActionSelect = within(bulkBar).getByLabelText(/bulk action/i);

    expect(bulkActionSelect).not.toHaveAttribute('aria-invalid');
    expect(bulkActionSelect).not.toHaveAttribute('aria-describedby');
    expect(within(bulkBar).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('links both the bulk alert and informational guardrail hint when action is allowed and bulkAlertMessage is set', () => {
    renderBulkBar({
      bulkAction: 'tokenize',
      forbiddenActions: ['keep', 'generalize'],
      bulkAlertMessage: 'Preset is blocked in lower-env.',
    });

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkActionSelect = within(bulkBar).getByLabelText(/bulk action/i);
    const alert = within(bulkBar).getByRole('alert');
    const hint = within(bulkBar).getByText(/blocked in lower-env: keep, generalize/i);

    expect(bulkActionSelect).not.toHaveAttribute('aria-invalid');
    expect(alert).toHaveTextContent('Preset is blocked in lower-env.');
    expect(alert.id).not.toBe('');
    expect(hint.id).not.toBe('');
    expect(getResolvedDescribedByIds(bulkActionSelect)).toEqual([alert.id, hint.id]);
  });

  it('links the guardrail alert and marks select invalid when action is forbidden and no bulk alert is present', () => {
    renderBulkBar({
      bulkAction: 'keep',
      forbiddenActions: ['keep', 'generalize'],
      bulkAlertMessage: null,
    });

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkActionSelect = within(bulkBar).getByLabelText(/bulk action/i);
    const alert = within(bulkBar).getByRole('alert');

    expect(bulkActionSelect).toHaveAttribute('aria-invalid', 'true');
    expect(alert).toHaveTextContent(/blocked in lower-env: keep, generalize/i);
    expect(alert.id).not.toBe('');
    expect(getResolvedDescribedByIds(bulkActionSelect)).toEqual([alert.id]);
  });

  it('links only bulkAlertMessage and preserves aria-invalid without dangling IDs when action is forbidden and bulkAlertMessage is set', () => {
    renderBulkBar({
      bulkAction: 'keep',
      forbiddenActions: ['keep', 'generalize'],
      bulkAlertMessage: 'Preset is blocked in lower-env.',
    });

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const bulkActionSelect = within(bulkBar).getByLabelText(/bulk action/i);
    const alert = within(bulkBar).getByRole('alert');
    expect(alert).toHaveTextContent('Preset is blocked in lower-env.');
    expect(alert.id).not.toBe('');
    expect(
      within(bulkBar).queryByText(/blocked in lower-env: keep, generalize/i),
    ).not.toBeInTheDocument();
    expect(bulkActionSelect).toHaveAttribute('aria-invalid', 'true');
    expect(getResolvedDescribedByIds(bulkActionSelect)).toEqual([alert.id]);
  });

  it('disables Apply and all other controls when editable is false even if canApplyBulkAttributes is true', async () => {
    const user = userEvent.setup();
    const onBulkApply = vi.fn();
    const onBulkAllow = vi.fn();
    const onBulkDeny = vi.fn();
    renderBulkBar({
      editable: false,
      canApplyBulkAttributes: true,
      bulkAction: 'tokenize',
      onBulkApply,
      onBulkAllow,
      onBulkDeny,
    });

    const bulkBar = screen.getByRole('region', { name: /bulk column actions/i });
    const allowBtn = within(bulkBar).getByRole('button', { name: /^allow$/i });
    const denyBtn = within(bulkBar).getByRole('button', { name: /^deny$/i });
    const applyBtn = within(bulkBar).getByRole('button', { name: /^apply$/i });
    const classificationSelect = within(bulkBar).getByLabelText(/bulk classification/i);
    const actionSelect = within(bulkBar).getByLabelText(/bulk action/i);
    const keyInput = within(bulkBar).getByLabelText(/bulk key name/i);

    expect(allowBtn).toBeDisabled();
    expect(denyBtn).toBeDisabled();
    expect(classificationSelect).toBeDisabled();
    expect(actionSelect).toBeDisabled();
    expect(keyInput).toBeDisabled();
    expect(applyBtn).toBeDisabled();

    await user.click(applyBtn);
    await user.click(allowBtn);
    await user.click(denyBtn);
    expect(onBulkApply).not.toHaveBeenCalled();
    expect(onBulkAllow).not.toHaveBeenCalled();
    expect(onBulkDeny).not.toHaveBeenCalled();
  });
});

describe('PolicyEditorScreen submission locks and re-entry protection', () => {
  it('blocks duplicate CreatePolicyForm submissions on repeated Enter presses and allows retry after failure', async () => {
    const user = userEvent.setup();
    let createCalls = 0;
    let resolveFirst: () => void = () => {};
    server.use(
      http.post(`${API_BASE}/policies`, async ({ request }) => {
        createCalls += 1;
        const body = (await request.json()) as {
          name: string;
          description: string;
          environment: 'lower-env' | 'prod-analytics';
          target_mode: 'raw' | 'lake';
          connection_id: string;
          sink_id: string;
        };
        if (createCalls === 1) {
          await new Promise<void>((resolve) => {
            resolveFirst = resolve;
          });
          return HttpResponse.json(
            { error: { code: 'INTERNAL', message: 'temporary policy create failure' } },
            { status: 500 },
          );
        }
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8008-000000000099',
            name: body.name,
            description: body.description,
            environment: body.environment,
            target_mode: body.target_mode,
            connection_id: body.connection_id,
            sink_id: body.sink_id,
            latest_version: 0,
            approved_version: null,
            archived_at: null,
            created_at: '2026-12-26T00:00:00Z',
            updated_at: '2026-12-26T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /new policy/i }));

    const form = screen.getByRole('form', { name: /create policy/i });
    const nameInput = within(form).getByLabelText(/^name$/i);
    await user.type(nameInput, 'Single Flight Policy');

    await user.keyboard('{Enter}{Enter}');
    fireEvent.submit(form);

    const submitBtn = await within(form).findByRole('button', { name: /creating…/i });
    expect(createCalls).toBe(1);
    expect(submitBtn).not.toBeDisabled();
    expect(submitBtn).toHaveAttribute('aria-disabled', 'true');
    expect(submitBtn).toHaveAttribute('aria-busy', 'true');

    resolveFirst();
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      /temporary policy create failure/i,
    );

    // Retry after failure must succeed cleanly.
    await user.click(within(form).getByRole('button', { name: /^create policy$/i }));
    await waitFor(() => expect(createCalls).toBe(2));
  });

  it('blocks duplicate Edit policy details submissions, disables Cancel while pending, and re-enables Cancel on settle', async () => {
    const user = userEvent.setup();
    let patchCalls = 0;
    let resolvePatch: () => void = () => {};
    server.use(
      http.patch(`${API_BASE}/policies/${POLICY_CLINICAL}`, async () => {
        patchCalls += 1;
        await new Promise<void>((resolve) => {
          resolvePatch = resolve;
        });
        return HttpResponse.json(
          { error: { code: 'INTERNAL', message: 'simulated details save error' } },
          { status: 500 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(screen.getByRole('button', { name: /edit details/i }));

    const form = screen.getByRole('form', { name: /edit policy details/i });
    const nameInput = within(form).getByLabelText(/policy name/i);
    const cancelBtn = within(form).getByRole('button', { name: /^cancel$/i });
    expect(cancelBtn).toBeEnabled();

    await user.type(nameInput, ' v2');
    await user.keyboard('{Enter}{Enter}');
    fireEvent.submit(form);

    const saveBtn = await within(form).findByRole('button', { name: /saving…/i });
    expect(patchCalls).toBe(1);
    expect(saveBtn).not.toBeDisabled();
    expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
    expect(saveBtn).toHaveAttribute('aria-busy', 'true');
    expect(cancelBtn).toBeDisabled();

    resolvePatch();
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      /simulated details save error/i,
    );
    expect(cancelBtn).toBeEnabled();
  });

  it('guards multi-step save_first clone mode under one lock across both version save and clone phases', async () => {
    const user = userEvent.setup();
    const stewardId = '00000000-0000-4000-8001-000000000002';
    let versionCalls = 0;
    let cloneCalls = 0;
    let resolveVersion: () => void = () => {};
    let resolveClone: () => void = () => {};

    server.use(
      http.post(`${API_BASE}/policies/${POLICY_CLINICAL}/versions`, async ({ request }) => {
        versionCalls += 1;
        const body = (await request.json()) as Record<string, unknown>;
        await new Promise<void>((resolve) => {
          resolveVersion = resolve;
        });
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000044',
            policy_id: POLICY_CLINICAL,
            version: 4,
            state: 'draft',
            definition: body,
            created_by: stewardId,
            created_at: '2026-12-26T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.post(`${API_BASE}/policies/${POLICY_CLINICAL}/clone`, async ({ request }) => {
        cloneCalls += 1;
        const body = (await request.json()) as {
          name: string;
          description?: string;
          environment?: 'lower-env' | 'prod-analytics';
          sink_id?: string;
        };
        await new Promise<void>((resolve) => {
          resolveClone = resolve;
        });
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8008-000000000088',
            name: body.name,
            description: body.description ?? '',
            environment: body.environment ?? 'lower-env',
            target_mode: 'raw',
            connection_id: CONN_CLINICAL,
            sink_id: body.sink_id ?? SINK_ICEBERG,
            latest_version: 1,
            approved_version: null,
            archived_at: null,
            created_at: '2026-12-26T00:00:00Z',
            updated_at: '2026-12-26T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_locked_clone');
    expect(await screen.findByTestId('unsaved-changes-badge')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^clone$/i }));
    const form = screen.getByRole('form', { name: /clone policy/i });
    await user.click(within(form).getByRole('radio', { name: /save as v4 first, then clone v4/i }));
    const cloneNameInput = within(form).getByLabelText(/^new policy name$/i);
    await user.clear(cloneNameInput);
    await user.type(cloneNameInput, 'Locked Save First Clone');

    // Repeated Enter while version save is in flight must not issue a second version save.
    await user.keyboard('{Enter}{Enter}');
    fireEvent.submit(form);
    await waitFor(() => expect(versionCalls).toBe(1));
    expect(cloneCalls).toBe(0);

    // Resolve version save -> clone phase starts; repeated Enter must not re-run version save or clone.
    resolveVersion();
    await waitFor(() => expect(cloneCalls).toBe(1));
    await user.keyboard('{Enter}');
    fireEvent.submit(form);
    expect(versionCalls).toBe(1);
    expect(cloneCalls).toBe(1);

    resolveClone();
    await waitFor(() => {
      expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
        /saved v4 and cloned policy "Locked Save First Clone"/i,
      );
    });
  });

  it('blocks duplicate saveVersion, submitForApproval, save-then-archive, and restorePolicy mutations and preserves focus', async () => {
    const user = userEvent.setup();
    const stewardId = '00000000-0000-4000-8001-000000000002';
    let saveCalls = 0;
    let resolveSave: () => void = () => {};
    let submitCalls = 0;
    let resolveSubmit: () => void = () => {};
    let archiveVersionCalls = 0;
    let resolveArchiveVersion: () => void = () => {};
    let archiveCalls = 0;
    let resolveArchive: () => void = () => {};
    let restoreCalls = 0;
    let resolveRestore: () => void = () => {};

    const prodPolicyId = '00000000-0000-4000-8008-000000000003';
    const legacyPolicyId = '44444444-4444-4444-4444-444444444404';

    server.use(
      http.post(`${API_BASE}/policies/${POLICY_CLINICAL}/versions`, async ({ request }) => {
        saveCalls += 1;
        const body = (await request.json()) as Record<string, unknown>;
        await new Promise<void>((resolve) => {
          resolveSave = resolve;
        });
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000045',
            policy_id: POLICY_CLINICAL,
            version: 4,
            state: 'draft',
            definition: body,
            created_by: stewardId,
            created_at: '2026-12-26T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.post(`${API_BASE}/policies/${prodPolicyId}/versions/:v/submit`, async ({ params }) => {
        submitCalls += 1;
        await new Promise<void>((resolve) => {
          resolveSubmit = resolve;
        });
        return HttpResponse.json({
          id: '00000000-0000-4000-8009-000000000021',
          policy_id: prodPolicyId,
          version: Number(params.v),
          state: 'in_review',
          definition: { tables: [] },
          created_by: stewardId,
          created_at: '2026-12-26T00:00:00Z',
        });
      }),
      http.post(`${API_BASE}/policies/${prodPolicyId}/versions`, async ({ request }) => {
        archiveVersionCalls += 1;
        const body = (await request.json()) as Record<string, unknown>;
        await new Promise<void>((resolve) => {
          resolveArchiveVersion = resolve;
        });
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000022',
            policy_id: prodPolicyId,
            version: 2,
            state: 'draft',
            definition: body,
            created_by: stewardId,
            created_at: '2026-12-26T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.post(`${API_BASE}/policies/${prodPolicyId}/archive`, async () => {
        archiveCalls += 1;
        await new Promise<void>((resolve) => {
          resolveArchive = resolve;
        });
        return HttpResponse.json({
          id: prodPolicyId,
          name: 'Analytics Prod Export',
          description: '',
          environment: 'prod-analytics',
          target_mode: 'lake',
          connection_id: CONN_CLAIMS,
          sink_id: SINK_ICEBERG,
          latest_version: 2,
          approved_version: null,
          archived_at: '2026-12-26T00:00:00Z',
          created_at: '2026-12-26T00:00:00Z',
          updated_at: '2026-12-26T00:00:00Z',
        });
      }),
      http.post(`${API_BASE}/policies/${legacyPolicyId}/restore`, async () => {
        restoreCalls += 1;
        await new Promise<void>((resolve) => {
          resolveRestore = resolve;
        });
        return HttpResponse.json({
          id: legacyPolicyId,
          name: 'Legacy Billing Masking',
          description: '',
          environment: 'lower-env',
          target_mode: 'raw',
          connection_id: CONN_CLAIMS,
          sink_id: SINK_ICEBERG,
          latest_version: 1,
          approved_version: 1,
          archived_at: null,
          created_at: '2026-12-26T00:00:00Z',
          updated_at: '2026-12-26T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // 1. Save version: rapid Enter presses issue a single POST /versions and preserve focus.
    const entityInput = await screen.findByLabelText(/entity type/i);
    await user.clear(entityInput);
    await user.type(entityInput, 'patient_single_save');
    const saveBtn = screen.getByRole('button', { name: /save as v4 \(draft\)/i });
    saveBtn.focus();
    await user.keyboard('{Enter}{Enter}');
    await waitFor(() => expect(saveCalls).toBe(1));
    expect(saveBtn).toHaveFocus();
    expect(saveBtn).not.toBeDisabled();
    expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
    expect(saveBtn).toHaveAttribute('aria-busy', 'true');
    resolveSave();
    await waitFor(() => expect(saveBtn).not.toHaveAttribute('aria-busy'));

    // 2. Submit for approval: rapid clicks on confirm submit issue a single POST /submit.
    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    await user.click(within(sidebar).getByRole('button', { name: /analytics prod export/i }));
    await screen.findByRole('heading', { name: 'Analytics Prod Export' });
    await user.click(await screen.findByRole('button', { name: /submit v1 for approval/i }));
    const dialog = await screen.findByRole('dialog');
    const confirmSubmitBtn = within(dialog).getByRole('button', { name: /confirm & submit v1/i });
    confirmSubmitBtn.focus();
    await user.keyboard('{Enter}{Enter}');
    await waitFor(() => expect(submitCalls).toBe(1));
    expect(confirmSubmitBtn).toHaveFocus();
    resolveSubmit();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // 3. Save-then-archive: rapid clicks across both save and archive phases issue 1 save + 1 archive.
    const prodEntity = await screen.findByLabelText(/entity type/i);
    await user.clear(prodEntity);
    await user.type(prodEntity, 'claim_archive_lock');
    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const archiveRegion = screen.getByRole('region', { name: /archive policy confirmation/i });
    const saveAndArchiveBtn = within(archiveRegion).getByRole('button', {
      name: /save as v2 & archive/i,
    });
    saveAndArchiveBtn.focus();
    await user.keyboard('{Enter}{Enter}');
    await waitFor(() => expect(archiveVersionCalls).toBe(1));
    expect(archiveCalls).toBe(0);

    resolveArchiveVersion();
    await waitFor(() => expect(archiveCalls).toBe(1));
    await user.keyboard('{Enter}');
    expect(archiveVersionCalls).toBe(1);
    expect(archiveCalls).toBe(1);
    resolveArchive();
    await waitFor(() =>
      expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
        /saved v2 and archived policy "Analytics Prod Export"/i,
      ),
    );

    // 4. Restore policy: rapid Enter presses issue a single POST /restore and preserve focus.
    await user.click(within(sidebar).getByRole('switch', { name: /show archived/i }));
    await user.click(
      await within(sidebar).findByRole('button', { name: /legacy billing masking/i }),
    );
    await screen.findByRole('heading', { name: 'Legacy Billing Masking' });
    const restoreBtn = screen.getByRole('button', { name: /^restore$/i });
    restoreBtn.focus();
    await user.keyboard('{Enter}{Enter}');
    await waitFor(() => expect(restoreCalls).toBe(1));
    expect(restoreBtn).toHaveFocus();
    expect(restoreBtn).not.toBeDisabled();
    expect(restoreBtn).toHaveAttribute('aria-disabled', 'true');
    expect(restoreBtn).toHaveAttribute('aria-busy', 'true');
    resolveRestore();
    await waitFor(() =>
      expect(screen.getByText(/restored policy "Legacy Billing Masking"/i)).toBeInTheDocument(),
    );
  });

  it('does not dynamically import inactive drawers, dialogs, diff table, preview panel, or subsetting body on initial load when subsetting is disabled', async () => {
    resetAllLazyLoaders();
    const loadedIds: string[] = [];
    setLazyImportInterceptor((id, importer) => {
      if (id) {
        loadedIds.push(id);
      }
      return importer();
    });

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    const forbiddenInitialIds = [
      'column-preview-drawer',
      'incremental-table-mode-config',
      'template-editor-drawer',
      'transform-preset-drawer',
      'policy-diff-table',
      'policy-version-history-drawer',
      'policy-virtual-foreign-keys-modal',
      'pre-submit-diff-dialog',
      'recommended-rules-drawer',
      'table-preview-panel',
      'subsetting-panel-body',
    ];
    for (const lazyId of forbiddenInitialIds) {
      expect(loadedIds).not.toContain(lazyId);
    }
  });

  it('does not statically import IncrementalTableModeConfig in PolicyEditorScreen', () => {
    const screenSource = readFileSync(
      resolve(process.cwd(), 'src/screens/PolicyEditorScreen.tsx'),
      'utf8',
    );
    const staticImportRe = /^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"];?/gm;
    const staticSpecifiers = Array.from(screenSource.matchAll(staticImportRe), (m) => m[1]);

    expect(staticSpecifiers).not.toContain('../components/IncrementalTableModeConfig');
    expect(staticSpecifiers).toContain('../lib/incrementalTableMode');
  });

  it('lazy-loads IncrementalTableModeConfig on incremental mode switch, isolates chunk failures in ErrorBoundary, preserves unsaved edits, and recovers on retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    resetAllLazyLoaders();
    const user = userEvent.setup();

    let mode: 'pending' | 'fail' | 'pass' = 'pending';
    let attempts = 0;
    let resolvePending: (() => void) | null = null;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'incremental-table-mode-config') {
        attempts += 1;
        if (mode === 'pending') {
          return new Promise((resolvePromise, rejectPromise) => {
            resolvePending = () => {
              void importer().then(resolvePromise, rejectPromise);
            };
          });
        }
        if (mode === 'fail') {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: IncrementalTableModeConfig-err123.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');
    expect(attempts).toBe(0);

    // Make an unsaved edit before switching a table to incremental mode.
    const entityType = await screen.findByLabelText(/entity type/i);
    await user.clear(entityType);
    await user.type(entityType, 'unsaved_incremental_chunk_entity');
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // Switch the active table to incremental mode while the chunk is pending.
    const modeSelect = await screen.findByLabelText(/^Table mode for /i);
    await user.selectOptions(modeSelect, 'incremental');

    // Header badge evaluates synchronously via extracted helpers while the lazy panel shows LoadingStatus.
    expect(screen.getByTestId('table-mode-watermark-badge')).toBeInTheDocument();
    expect(screen.getByText('Loading incremental configuration…')).toBeInTheDocument();
    expect(attempts).toBe(1);

    // Resolve the chunk and confirm the full panel renders cleanly.
    mode = 'pass';
    resolvePending!();
    expect(await screen.findByRole('combobox', { name: /watermark column/i })).toBeInTheDocument();

    // Now simulate a chunk failure on a fresh loader state: switch back, reset, and re-enter incremental mode.
    await user.selectOptions(modeSelect, 'de_identify');
    resetAllLazyLoaders();
    attempts = 0;
    mode = 'fail';

    await user.selectOptions(modeSelect, 'incremental');

    const alert = await screen.findByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent('Unable to load incremental configuration.');
    expect(alert).toHaveTextContent(/could not be loaded after a brief network interruption/i);
    expect(alert).not.toHaveTextContent('IncrementalTableModeConfig-err123.js');

    // Unsaved edits remain intact.
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('unsaved_incremental_chunk_entity');

    // Clicking Try again calls IncrementalTableModeConfig.reset() and recovers cleanly.
    mode = 'pass';
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('combobox', { name: /watermark column/i })).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('unsaved_incremental_chunk_entity');
  });

  it('isolates lazy drawer chunk failures in DialogErrorBoundary, preserves unsaved policy edits, and recovers on retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    resetAllLazyLoaders();
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'policy-version-history-drawer') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: PolicyVersionHistoryDrawer-err123.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // Make an unsaved edit before triggering a lazy drawer chunk failure.
    const entityType = await screen.findByLabelText(/entity type/i);
    await user.clear(entityType);
    await user.type(entityType, 'unsaved_chunk_guard_entity');
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();

    // Open Version History while its chunk is failing -> DialogErrorBoundary catches the error.
    await user.click(screen.getByRole('button', { name: /version history/i }));
    const recoveryDialog = await screen.findByRole('dialog', {
      name: /unable to open version history/i,
    });
    const alert = within(recoveryDialog).getByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent(
      /could not be loaded after a brief network interruption\. Your unsaved policy edits are still intact\./i,
    );
    expect(alert).not.toHaveTextContent('PolicyVersionHistoryDrawer-err123.js');

    // Unsaved edits remain intact underneath the recovery modal.
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('unsaved_chunk_guard_entity');

    // Once connectivity recovers, clicking Try again calls .reset() and opens the drawer cleanly.
    shouldFailChunk = false;
    await user.click(within(recoveryDialog).getByRole('button', { name: 'Try again' }));

    const drawer = await screen.findByRole('dialog', { name: /version history/i });
    expect(await within(drawer).findByTestId('version-history-item-v3')).toBeInTheDocument();
    expect(screen.getByTestId('unsaved-changes-badge')).toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toHaveValue('unsaved_chunk_guard_entity');
  });

  it('shows an accessible, Escape-dismissible loading dialog while lazy overlays load and restores focus on dismiss', async () => {
    resetAllLazyLoaders();
    const user = userEvent.setup();

    let blockHistory = true;
    let resolveHistory: (() => void) | null = null;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'policy-version-history-drawer' && blockHistory) {
        return new Promise((resolve, reject) => {
          resolveHistory = () => {
            void importer().then(resolve, reject);
          };
        });
      }
      return importer();
    });

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    const historyBtn = screen.getByRole('button', { name: /version history/i });
    await user.click(historyBtn);

    const loadingDialog = await screen.findByRole('dialog', { name: 'Opening drawer' });
    expect(within(loadingDialog).getByRole('status')).toHaveTextContent('Loading version history…');
    expect(within(loadingDialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();

    // Pressing Escape dismisses the loading dialog and restores focus to the trigger button.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(historyBtn).toHaveFocus();

    // Once the chunk resolves, reopening renders the real drawer cleanly.
    blockHistory = false;
    resolveHistory!();
    await user.click(historyBtn);
    const drawer = await screen.findByRole('dialog', { name: /version history/i });
    expect(await within(drawer).findByTestId('version-history-item-v3')).toBeInTheDocument();
  });

  it('restores focus to trigger buttons when dismissing DialogErrorBoundary for ColumnPreviewDrawer, PolicyVersionHistoryDrawer, and PolicyVirtualForeignKeysModal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    resetAllLazyLoaders();
    const user = userEvent.setup();

    const failingIds = new Set([
      'column-preview-drawer',
      'policy-version-history-drawer',
      'policy-virtual-foreign-keys-modal',
    ]);
    setLazyImportInterceptor((id, importer) => {
      if (id && failingIds.has(id)) {
        return Promise.reject(
          new TypeError(`Failed to fetch dynamically imported module: ${id}.js`),
        );
      }
      return importer();
    });

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // 1. Version History trigger
    const historyBtn = screen.getByRole('button', { name: /version history/i });
    await user.click(historyBtn);
    const historyRecovery = await screen.findByRole('dialog', {
      name: /unable to open version history/i,
    });
    await user.click(within(historyRecovery).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(historyBtn).toHaveFocus();

    // 2. Virtual Foreign Keys toolbar trigger
    const virtualFksBtn = screen.getByRole('button', { name: /foreign keys/i });
    await user.click(virtualFksBtn);
    const virtualFksRecovery = await screen.findByRole('dialog', {
      name: /unable to open virtual foreign keys/i,
    });
    await user.click(within(virtualFksRecovery).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(virtualFksBtn).toHaveFocus();

    // 3. Column Preview trigger
    const previewBtn = await screen.findByRole('button', { name: /^preview mrn$/i });
    await user.click(previewBtn);
    const previewRecovery = await screen.findByRole('dialog', {
      name: /unable to open column preview/i,
    });
    await user.click(within(previewRecovery).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(previewBtn).toHaveFocus();
  });
});

describe('PolicyVersionEditor inline disclosure focus and aria-controls', () => {
  it('exposes aria-controls on open Edit details, Clone, and Archive triggers and restores focus on Cancel, Escape, and panel switching', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const editBtn = screen.getByRole('button', { name: /^edit details$/i });
    const cloneBtn = screen.getByRole('button', { name: /^clone$/i });
    const archiveBtn = screen.getByRole('button', { name: /^archive$/i });

    // Closed triggers must not set aria-controls to unmounted panels.
    expect(editBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editBtn).not.toHaveAttribute('aria-controls');
    expect(cloneBtn).toHaveAttribute('aria-expanded', 'false');
    expect(cloneBtn).not.toHaveAttribute('aria-controls');
    expect(archiveBtn).toHaveAttribute('aria-expanded', 'false');
    expect(archiveBtn).not.toHaveAttribute('aria-controls');

    // Open Edit details: exposes matching aria-controls and focuses Policy name input.
    await user.click(editBtn);
    expect(editBtn).toHaveAttribute('aria-expanded', 'true');
    const editPanelId = editBtn.getAttribute('aria-controls');
    expect(editPanelId).toBeTruthy();
    const editPanel = document.getElementById(editPanelId!);
    expect(editPanel).not.toBeNull();
    expect(
      within(editPanel!).getByRole('form', { name: /edit policy details/i }),
    ).toBeInTheDocument();
    expect(within(editPanel!).getByLabelText(/policy name/i)).toHaveFocus();

    // Switching directly to Clone moves focus into Clone without Edit stealing focus back.
    await user.click(cloneBtn);
    expect(editBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editBtn).not.toHaveAttribute('aria-controls');
    expect(cloneBtn).toHaveAttribute('aria-expanded', 'true');
    const clonePanelId = cloneBtn.getAttribute('aria-controls');
    expect(clonePanelId).toBeTruthy();
    const clonePanel = document.getElementById(clonePanelId!);
    expect(clonePanel).not.toBeNull();
    expect(within(clonePanel!).getByRole('form', { name: /clone policy/i })).toBeInTheDocument();
    expect(within(clonePanel!).getByLabelText(/new policy name/i)).toHaveFocus();

    // Switching directly to Archive moves focus into Archive (Cancel button).
    await user.click(archiveBtn);
    expect(cloneBtn).toHaveAttribute('aria-expanded', 'false');
    expect(cloneBtn).not.toHaveAttribute('aria-controls');
    expect(archiveBtn).toHaveAttribute('aria-expanded', 'true');
    const archivePanelId = archiveBtn.getAttribute('aria-controls');
    expect(archivePanelId).toBeTruthy();
    const archivePanel = document.getElementById(archivePanelId!);
    expect(archivePanel).not.toBeNull();
    const archiveRegion = within(archivePanel!).getByRole('region', {
      name: /archive policy confirmation/i,
    });
    expect(within(archiveRegion).getByRole('button', { name: /^cancel$/i })).toHaveFocus();

    // Escape closes Archive and returns focus to Archive trigger.
    await user.keyboard('{Escape}');
    expect(archiveBtn).toHaveAttribute('aria-expanded', 'false');
    expect(archiveBtn).not.toHaveAttribute('aria-controls');
    expect(archiveBtn).toHaveFocus();

    // Cancel closes Edit details and returns focus to Edit details trigger.
    await user.click(editBtn);
    const reopenedEditForm = screen.getByRole('form', { name: /edit policy details/i });
    await user.click(within(reopenedEditForm).getByRole('button', { name: /^cancel$/i }));
    expect(editBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editBtn).toHaveFocus();

    // Escape closes Clone and returns focus to Clone trigger.
    await user.click(cloneBtn);
    expect(screen.getByRole('form', { name: /clone policy/i })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(cloneBtn).toHaveAttribute('aria-expanded', 'false');
    expect(cloneBtn).toHaveFocus();

    // Cancel closes Archive and returns focus to Archive trigger.
    await user.click(archiveBtn);
    const reopenedArchiveRegion = screen.getByRole('region', {
      name: /archive policy confirmation/i,
    });
    await user.click(within(reopenedArchiveRegion).getByRole('button', { name: /^cancel$/i }));
    expect(archiveBtn).toHaveAttribute('aria-expanded', 'false');
    expect(archiveBtn).toHaveFocus();
  });

  it('guards Escape while Save details is pending, preserves focus on error, and restores focus on Save details and Clone', async () => {
    const user = userEvent.setup();
    let patchAttempts = 0;
    let resolvePatch: () => void = () => {};

    server.use(
      http.patch(`${API_BASE}/policies/${POLICY_CLINICAL}`, async ({ request }) => {
        patchAttempts += 1;
        const body = (await request.json()) as { name?: string; description?: string };
        if (patchAttempts === 1) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Temporary conflict saving policy details.' } },
            { status: 500 },
          );
        }
        await new Promise<void>((resolve) => {
          resolvePatch = resolve;
        });
        return HttpResponse.json({
          id: POLICY_CLINICAL,
          name: body.name ?? 'Lower-Env Clinical De-ID',
          description: body.description ?? '',
          environment: 'lower-env',
          target_mode: 'raw',
          connection_id: CONN_CLAIMS,
          sink_id: SINK_ICEBERG,
          latest_version: 3,
          approved_version: 2,
          archived_at: null,
          created_at: '2026-12-26T00:00:00Z',
          updated_at: '2026-12-26T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const editBtn = screen.getByRole('button', { name: /^edit details$/i });
    await user.click(editBtn);
    const editForm = screen.getByRole('form', { name: /edit policy details/i });

    // Failed Save details keeps panel mounted and focus preserved (not body).
    await user.click(within(editForm).getByRole('button', { name: /save details/i }));
    await waitFor(() =>
      expect(screen.getByText(/temporary conflict saving policy details/i)).toBeInTheDocument(),
    );
    expect(editBtn).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).not.toBe(document.body);

    // Pending Save details ignores Escape until mutation settles, then restores focus to Edit details.
    await user.click(within(editForm).getByRole('button', { name: /save details/i }));
    await waitFor(() => expect(patchAttempts).toBe(2));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('form', { name: /edit policy details/i })).toBeInTheDocument();

    resolvePatch();
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: /edit policy details/i })).not.toBeInTheDocument(),
    );
    expect(editBtn).toHaveAttribute('aria-expanded', 'false');
    expect(editBtn).toHaveFocus();

    // Clean Clone switches policies and restores focus to Policies heading (never document.body).
    const cloneBtn = screen.getByRole('button', { name: /^clone$/i });
    await user.click(cloneBtn);
    const cloneForm = screen.getByRole('form', { name: /clone policy/i });
    const cloneNameInput = within(cloneForm).getByLabelText(/new policy name/i);
    await user.clear(cloneNameInput);
    await user.type(cloneNameInput, 'Clinical De-ID Keyboard Clone');
    await user.click(within(cloneForm).getByRole('button', { name: /create clone/i }));

    await screen.findByRole('heading', { name: 'Clinical De-ID Keyboard Clone' });
    const policiesHeading = screen.getByRole('heading', { name: /^policies$/i });
    expect(policiesHeading).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('restores focus after Archive (Show archived off and on) and Restore, and preserves focus on Archive/Restore failure', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const sidebar = screen.getByRole('complementary', { name: /^policies$/i });
    const policiesHeading = within(sidebar).getByRole('heading', { name: /^policies$/i });

    // 1. Archive failure on bound policy keeps panel mounted and focus preserved.
    const clinicalArchiveBtn = screen.getByRole('button', { name: /^archive$/i });
    await user.click(clinicalArchiveBtn);
    const clinicalArchiveRegion = screen.getByRole('region', {
      name: /archive policy confirmation/i,
    });
    await user.click(
      within(clinicalArchiveRegion).getByRole('button', { name: /confirm archive/i }),
    );
    expect(await within(clinicalArchiveRegion).findByRole('alert')).toHaveTextContent(
      /clinical-lowerenv-to-clickhouse/i,
    );
    expect(clinicalArchiveBtn).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).not.toBe(document.body);

    // 2. Archive with Show archived OFF hides Analytics Prod Export and restores focus to Policies heading.
    await user.click(within(sidebar).getByRole('button', { name: /analytics prod export/i }));
    await screen.findByRole('heading', { name: 'Analytics Prod Export' });
    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const archiveRegion = screen.getByRole('region', { name: /archive policy confirmation/i });
    await user.click(within(archiveRegion).getByRole('button', { name: /confirm archive/i }));

    await waitFor(() =>
      expect(screen.getByTestId('policy-status-region')).toHaveTextContent(
        /archived policy "Analytics Prod Export"/i,
      ),
    );
    expect(policiesHeading).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);

    // 3. Enable Show archived, select Analytics Prod Export, restore it, then archive again with Show archived ON.
    await user.click(within(sidebar).getByRole('switch', { name: /show archived/i }));
    await user.click(
      await within(sidebar).findByRole('button', { name: /analytics prod export/i }),
    );
    await screen.findByRole('heading', { name: 'Analytics Prod Export' });
    const initialRestoreBtn = screen.getByRole('button', { name: /^restore$/i });
    await user.click(initialRestoreBtn);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^restore$/i })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: /^edit details$/i })).toHaveFocus();

    // Archive with Show archived ON keeps policy mounted and moves focus to Restore button.
    await user.click(screen.getByRole('button', { name: /^archive$/i }));
    const prodArchiveRegion = screen.getByRole('region', { name: /archive policy confirmation/i });
    await user.click(within(prodArchiveRegion).getByRole('button', { name: /confirm archive/i }));

    await waitFor(() => expect(screen.getByTestId('policy-archived-banner')).toBeInTheDocument());
    const restoreBtn = screen.getByRole('button', { name: /^restore$/i });
    expect(restoreBtn).toHaveFocus();

    // Archived Clone trigger also exposes aria-controls and restores focus on Escape.
    const archivedCloneBtn = screen.getByRole('button', { name: /^clone$/i });
    expect(archivedCloneBtn).not.toHaveAttribute('aria-controls');
    await user.click(archivedCloneBtn);
    const archivedClonePanelId = archivedCloneBtn.getAttribute('aria-controls');
    expect(archivedClonePanelId).toBeTruthy();
    expect(document.getElementById(archivedClonePanelId!)).not.toBeNull();
    await user.keyboard('{Escape}');
    expect(archivedCloneBtn).toHaveFocus();

    // 4. Restore failure keeps Restore button mounted with focus preserved.
    server.use(
      http.post(
        `${API_BASE}/policies/:id/restore`,
        () =>
          HttpResponse.json(
            { error: { code: 'internal', message: 'Restore temporarily unavailable.' } },
            { status: 500 },
          ),
        { once: true },
      ),
    );

    restoreBtn.focus();
    await user.click(restoreBtn);
    await waitFor(() =>
      expect(screen.getByTestId('policy-status-alert')).toHaveTextContent(
        /restore temporarily unavailable/i,
      ),
    );
    expect(restoreBtn).toBeInTheDocument();
    expect(restoreBtn).toHaveFocus();

    // 5. Restore success unmounts Restore and moves focus to Edit details button.
    await user.click(restoreBtn);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^restore$/i })).not.toBeInTheDocument(),
    );
    const restoredEditBtn = screen.getByRole('button', { name: /^edit details$/i });
    expect(restoredEditBtn).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });
});

describe('PolicyEditorScreen virtual FK scoping and orphan warnings', () => {
  it('scopes virtual FK selectors to included policy tables, warns on orphan when unchecking a referenced table, and clears the warning when removing affected edges', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // Open Virtual Foreign Keys modal and add a valid edge between two included tables.
    await user.click(screen.getByRole('button', { name: /foreign keys/i }));
    const dialog = await screen.findByTestId('policy-virtual-fks-modal');

    const childTableSelect = within(dialog).getByLabelText('Child table (referencing)');
    const childOptions = within(childTableSelect)
      .getAllByRole('option')
      .map((opt) => (opt as HTMLOptionElement).value);
    expect(childOptions).toContain('dbo.Encounters');
    expect(childOptions).toContain('dbo.Patients');
    expect(childOptions).not.toContain('dbo.WideClinicalRegistry');

    await user.type(within(dialog).getByLabelText('Edge name'), 'vfk_encounters_patient');
    await user.selectOptions(childTableSelect, 'dbo.Encounters');
    await user.selectOptions(within(dialog).getByLabelText('Child column'), 'patient_id');
    await user.selectOptions(
      within(dialog).getByLabelText('Parent table (referenced PK)'),
      'dbo.Patients',
    );
    await user.selectOptions(within(dialog).getByLabelText('Parent column'), 'patient_id');
    await user.click(within(dialog).getByRole('button', { name: 'Add virtual foreign key' }));

    expect(within(dialog).getByRole('status')).toHaveTextContent(
      /Added virtual foreign key "vfk_encounters_patient"/i,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      expect(screen.queryByTestId('policy-virtual-fks-modal')).not.toBeInTheDocument(),
    );

    // Uncheck dbo.Encounters -> orphan warning banner appears immediately without silently deleting the edge.
    const encountersSwitch = screen.getByRole('switch', { name: 'Include table dbo.Encounters' });
    await user.click(encountersSwitch);

    const banner = await screen.findByTestId('orphaned-virtual-fks-banner');
    expect(banner).toHaveTextContent(/orphaned virtual foreign key will block policy save/i);
    expect(banner).toHaveTextContent('dbo.Encounters');

    // Re-open the modal from the banner -> orphaned edge is preserved with an amber badge naming dbo.Encounters.
    await user.click(within(banner).getByRole('button', { name: /open virtual foreign keys/i }));
    const reopenedDialog = await screen.findByTestId('policy-virtual-fks-modal');
    expect(within(reopenedDialog).getByTestId('vfk-orphan-badge')).toHaveTextContent(
      'Not in policy: dbo.Encounters',
    );
    await user.click(within(reopenedDialog).getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      expect(screen.queryByTestId('policy-virtual-fks-modal')).not.toBeInTheDocument(),
    );

    // Remove the affected edge directly from the warning banner -> banner clears.
    await user.click(
      within(screen.getByTestId('orphaned-virtual-fks-banner')).getByRole('button', {
        name: /remove affected edge/i,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('orphaned-virtual-fks-banner')).not.toBeInTheDocument(),
    );
  });
});

describe('PolicyEditorScreen output_name conflict detection and row height expansion', () => {
  it('flags collisions against filtered-out sibling columns in All Columns view and expands row height to >= 88px', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // Switch to All Columns mode.
    await user.click(screen.getByRole('button', { name: 'All Columns' }));
    await screen.findByTestId('policy-all-columns-grid');

    // Filter to a single column ("mrn") in dbo.Patients so sibling column "patient_id" is filtered out.
    const tableFilterInput = screen.getByLabelText('Filter by table name');
    await user.type(tableFilterInput, 'Patients');
    const colFilterInput = screen.getByLabelText('Filter columns');
    await user.type(colFilterInput, 'mrn');

    expect(screen.queryByLabelText('Output name for dbo.Patients.patient_id')).toBeNull();
    const mrnOutputInput = screen.getByLabelText<HTMLInputElement>(
      'Output name for dbo.Patients.mrn',
    );

    // Alias mrn to PATIENT_ID (case-insensitive collision with filtered-out dbo.Patients.patient_id).
    fireEvent.change(mrnOutputInput, { target: { value: 'PATIENT_ID' } });

    const conflictEl = await screen.findByTestId('output-name-conflict-dbo.Patients-mrn');
    expect(conflictEl).toHaveTextContent('Duplicate output name "PATIENT_ID"');
    expect(mrnOutputInput).toHaveAttribute('aria-invalid', 'true');

    const mrnRow = mrnOutputInput.closest('[role="row"]') as HTMLElement;
    expect(parseInt(mrnRow.style.minHeight, 10)).toBeGreaterThanOrEqual(88);

    // Clearing the colliding alias removes the error.
    await user.click(
      screen.getByRole('button', { name: 'Reset output name for dbo.Patients.mrn' }),
    );
    expect(screen.queryByTestId('output-name-conflict-dbo.Patients-mrn')).toBeNull();
    expect(mrnOutputInput).not.toHaveAttribute('aria-invalid');
  });

  it('supports selecting full_refresh_append, renders Append badge and metadata callout, and filters via Full refresh append chip', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const modeSelect = screen.getByRole('combobox', { name: /table mode for dbo\.patients/i });
    await user.selectOptions(modeSelect, 'full_refresh_append');

    expect(screen.getByTestId('table-mode-full-refresh-append-badge')).toHaveTextContent(
      'Appends snapshot each run',
    );
    const notice = screen.getByTestId('full-refresh-append-notice');
    expect(notice).toHaveTextContent('_unbak_run_id');
    expect(notice).toHaveTextContent('_unbak_extracted_at');

    // Table list renders the Append badge for dbo.Patients.
    expect(screen.getByText('Append')).toBeInTheDocument();

    // Filter chip filters to full_refresh_append tables.
    const filterChip = screen.getByRole('button', { name: /^full refresh append$/i });
    await user.click(filterChip);
    expect(screen.getByRole('button', { name: 'dbo.Patients' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'dbo.Encounters' })).not.toBeInTheDocument();
  });

  it('blocks saving drafts when character_substitution or integer_key has a blank key_name and allows repairing once a key is chosen', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // Switch to All Columns mode so the inline Key name column is visible.
    await user.click(screen.getByRole('button', { name: 'All Columns' }));
    await screen.findByTestId('policy-all-columns-grid');

    const tableFilterInput = screen.getByLabelText('Filter by table name');
    await user.type(tableFilterInput, 'Patients');
    const colFilterInput = screen.getByLabelText('Filter columns');
    await user.type(colFilterInput, 'mrn');

    const actionSelect = screen.getByRole('combobox', {
      name: /action for dbo\.patients\.mrn/i,
    });
    await user.selectOptions(actionSelect, 'character_substitution');

    // Clear the key name if pre-populated, then verify the key control is invalid and Save is blocked.
    const keyControl = screen.getByLabelText<HTMLSelectElement | HTMLInputElement>(
      'Key name for dbo.Patients.mrn',
    );
    if (keyControl.tagName === 'SELECT') {
      await user.selectOptions(keyControl, '');
    } else {
      await user.clear(keyControl);
    }

    expect(keyControl).toHaveAttribute('aria-invalid', 'true');
    const saveBtn = screen.getByRole('button', { name: /save as v4 \(draft\)/i });
    expect(saveBtn).toHaveAttribute('aria-disabled', 'true');

    // Selecting or typing a key clears aria-invalid and re-enables Save as draft.
    if (keyControl.tagName === 'SELECT') {
      await waitFor(() => {
        expect(within(keyControl).getAllByRole('option').length).toBeGreaterThan(1);
      });
      const firstKey = within(keyControl)
        .getAllByRole('option')
        .find((opt) => (opt as HTMLOptionElement).value !== '') as HTMLOptionElement;
      await user.selectOptions(keyControl, firstKey.value);
    } else {
      await user.type(keyControl, 'patient-token-key');
    }

    expect(keyControl).not.toHaveAttribute('aria-invalid');
    expect(saveBtn).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('blocks saving drafts when any table has an invalid where_filter, focuses the first invalid filter, and allows saving once valid', async () => {
    const user = userEvent.setup();
    let versionPostCalls = 0;

    server.use(
      http.post(`${API_BASE}/policies/:id/versions`, async ({ params, request }) => {
        versionPostCalls += 1;
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000099',
            policy_id: String(params.id),
            version: 4,
            state: 'draft',
            definition: body,
            created_by: 'u-steward',
            created_at: '2026-12-31T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // Enter an invalid where_filter on dbo.Patients (unknown column).
    const patientsFilterInput = await screen.findByLabelText(
      /SQL WHERE predicate for dbo\.Patients/i,
    );
    fireEvent.change(patientsFilterInput, { target: { value: "ghost_col = 'active'" } });
    expect(screen.getByTestId('table-filter-error-banner')).toHaveTextContent(
      /Unknown column "ghost_col" in dbo\.Patients\./i,
    );

    // Switch to another table (dbo.Encounters) and click Save as v4 (draft).
    await user.click(screen.getByRole('button', { name: 'dbo.Encounters' }));
    await screen.findByLabelText(/SQL WHERE predicate for dbo\.Encounters/i);

    const saveBtn = screen.getByRole('button', { name: /save as v4 \(draft\)/i });
    await user.click(saveBtn);

    // Save must be blocked, surface an inline error, switch back to dbo.Patients, and focus its filter input.
    await waitFor(() => {
      expect(screen.getByTestId('policy-status-alert')).toHaveTextContent(
        /Invalid table filter for dbo\.Patients: Unknown column "ghost_col" in dbo\.Patients\./i,
      );
    });
    expect(versionPostCalls).toBe(0);
    const refocusedInput = await screen.findByLabelText(/SQL WHERE predicate for dbo\.Patients/i);
    await waitFor(() => {
      expect(refocusedInput).toHaveFocus();
    });

    // Replace with a JS-only lookahead RLIKE pattern: server validation must also block save.
    fireEvent.change(refocusedInput, { target: { value: "mrn RLIKE '(?=foo)bar'" } });
    await user.click(saveBtn);
    await waitFor(() => {
      expect(
        screen.getByText(/Invalid table filter for dbo\.Patients:.*look-around/i),
      ).toBeInTheDocument();
    });
    expect(versionPostCalls).toBe(0);

    // Fix to a valid Rust inline-flag RLIKE pattern: save now succeeds.
    fireEvent.change(refocusedInput, { target: { value: "mrn RLIKE '(?i)^MRN-[0-9]+$'" } });
    await user.click(saveBtn);
    await waitFor(() => {
      expect(versionPostCalls).toBe(1);
    });
  });

  it('classifies HTTP 429, 403, 413, 503, and network errors from predicate validation during save', async () => {
    const user = userEvent.setup();
    let versionPostCalls = 0;
    let nextValidateResponse: () => Response = () =>
      HttpResponse.json(
        {
          error: {
            code: 'too_many_requests',
            message: 'predicate validation concurrency limit reached; retry shortly',
          },
        },
        { status: 429 },
      );

    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, () => nextValidateResponse()),
      http.post(`${API_BASE}/policies/:id/versions`, async ({ params, request }) => {
        versionPostCalls += 1;
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000100',
            policy_id: String(params.id),
            version: 4,
            state: 'draft',
            definition: body,
            created_by: 'u-steward',
            created_at: '2026-12-31T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    const patientsFilterInput = await screen.findByLabelText(
      /SQL WHERE predicate for dbo\.Patients/i,
    );
    fireEvent.change(patientsFilterInput, { target: { value: "mrn RLIKE '(?i)^MRN-[0-9]+$'" } });

    // Switch to another table so we also verify table selection + focus restoration on save failure.
    await user.click(screen.getByRole('button', { name: 'dbo.Encounters' }));
    await screen.findByLabelText(/SQL WHERE predicate for dbo\.Encounters/i);

    const saveBtn = screen.getByRole('button', { name: /save as v4 \(draft\)/i });

    // 1. HTTP 429: shows throttling/busy retry copy, NOT unreachable copy, and restores focus.
    await user.click(saveBtn);
    await waitFor(() => {
      const alert = screen.getByTestId('policy-status-alert');
      expect(alert).toHaveTextContent(
        /Predicate validation for dbo\.Patients is temporarily busy\. Retry shortly before saving\./i,
      );
      expect(alert).not.toHaveTextContent(/unreachable/i);
    });
    expect(versionPostCalls).toBe(0);
    const refocusedInput = await screen.findByLabelText(/SQL WHERE predicate for dbo\.Patients/i);
    await waitFor(() => {
      expect(refocusedInput).toHaveFocus();
    });

    // 2. HTTP 403: surfaces server permission message with table context.
    nextValidateResponse = () =>
      HttpResponse.json(
        { error: { code: 'forbidden', message: 'Endpoint requires permission `catalog:read`.' } },
        { status: 403 },
      );
    await user.click(saveBtn);
    await waitFor(() => {
      expect(screen.getByTestId('policy-status-alert')).toHaveTextContent(
        /Could not validate RLIKE table filter for dbo\.Patients: Endpoint requires permission `catalog:read`\./i,
      );
    });
    expect(versionPostCalls).toBe(0);

    // 3. HTTP 413: surfaces server payload error with table context.
    nextValidateResponse = () =>
      HttpResponse.json(
        {
          error: {
            code: 'payload_too_large',
            message: 'Predicate request exceeds the 64 KiB body limit.',
          },
        },
        { status: 413 },
      );
    await user.click(saveBtn);
    await waitFor(() => {
      expect(screen.getByTestId('policy-status-alert')).toHaveTextContent(
        /Could not validate RLIKE table filter for dbo\.Patients: Predicate request exceeds the 64 KiB body limit\./i,
      );
    });
    expect(versionPostCalls).toBe(0);

    // 4. HTTP 503: preserves unreachable-endpoint fallback message.
    nextValidateResponse = () =>
      HttpResponse.json(
        { error: { code: 'SERVER_UNREACHABLE', message: 'Service unavailable' } },
        { status: 503 },
      );
    await user.click(saveBtn);
    await waitFor(() => {
      expect(screen.getByTestId('policy-status-alert')).toHaveTextContent(
        /Could not verify RLIKE table filter for dbo\.Patients because the validation endpoint is unreachable\. Try again before saving\./i,
      );
    });
    expect(versionPostCalls).toBe(0);

    // 5. Network failure: preserves unreachable-endpoint fallback message.
    nextValidateResponse = () => HttpResponse.error();
    await user.click(saveBtn);
    await waitFor(() => {
      expect(screen.getByTestId('policy-status-alert')).toHaveTextContent(
        /Could not verify RLIKE table filter for dbo\.Patients because the validation endpoint is unreachable\. Try again before saving\./i,
      );
    });
    expect(versionPostCalls).toBe(0);
  });

  it('clears incompatible filters and incremental settings on bulk mode switch, reports counts, restores on Undo, and saves cleanly', async () => {
    const user = userEvent.setup();
    const savedDefinitions: Array<{
      tables?: Array<{
        schema_name: string;
        table_name: string;
        mode?: string;
        where_filter?: string | null;
        incremental?: unknown;
      }>;
    }> = [];

    server.use(
      http.post(`${API_BASE}/policies/:id/versions`, async ({ params, request }) => {
        const body = (await request.json()) as {
          definition?: {
            tables?: Array<{
              schema_name: string;
              table_name: string;
              mode?: string;
              where_filter?: string | null;
              incremental?: unknown;
            }>;
          };
        };
        savedDefinitions.push(body.definition ?? {});
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000101',
            policy_id: String(params.id),
            version: 4,
            state: 'draft',
            definition: body.definition ?? {},
            created_by: 'u-steward',
            created_at: '2026-12-31T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // Configure dbo.Patients with both a where_filter and incremental mode.
    const patientsFilterInput = await screen.findByLabelText(
      /SQL WHERE predicate for dbo\.Patients/i,
    );
    fireEvent.change(patientsFilterInput, { target: { value: 'mrn IS NOT NULL' } });
    await user.selectOptions(screen.getByLabelText(/table mode for dbo\.Patients/i), 'incremental');
    expect(screen.getByTestId('table-mode-watermark-badge')).toBeInTheDocument();

    // Configure dbo.Encounters with a where_filter.
    const tableList = screen.getByRole('region', { name: /table allow-list/i });
    await user.click(within(tableList).getByRole('button', { name: 'dbo.Encounters' }));
    const encountersFilterInput = await screen.findByLabelText(
      /SQL WHERE predicate for dbo\.Encounters/i,
    );
    fireEvent.change(encountersFilterInput, { target: { value: 'encounter_id IS NOT NULL' } });

    // Select both included dbo tables and bulk-apply Preserve destination.
    await user.click(
      within(tableList).getByRole('checkbox', { name: /select all tables in schema dbo/i }),
    );
    const bulkBar = within(tableList).getByRole('region', { name: /bulk table actions/i });
    await user.selectOptions(
      within(bulkBar).getByLabelText(/bulk table mode/i),
      'preserve_destination',
    );
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));

    const expectedPreserveUndo =
      'Set 2 tables to Preserve destination. Cleared 2 table filters and 1 incremental setting.';
    const undoBanner = screen.getByTestId('policy-undo-banner');
    expect(undoBanner).toHaveTextContent(expectedPreserveUndo);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(expectedPreserveUndo);

    // TableFilterPanel and stale-filter notice stay hidden when cleanup succeeded.
    expect(
      screen.queryByLabelText(/SQL WHERE predicate for dbo\.Encounters/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('stale-table-filter-notice')).not.toBeInTheDocument();

    // Clicking Undo restores previous modes, where_filter values, and incremental config.
    await user.click(within(undoBanner).getByRole('button', { name: /^undo$/i }));
    expect(await screen.findByLabelText(/SQL WHERE predicate for dbo\.Encounters/i)).toHaveValue(
      'encounter_id IS NOT NULL',
    );

    await user.click(within(tableList).getByRole('button', { name: 'dbo.Patients' }));
    expect(screen.getByLabelText(/table mode for dbo\.Patients/i)).toHaveValue('incremental');
    expect(screen.getByTestId('table-mode-watermark-badge')).toBeInTheDocument();
    expect(await screen.findByLabelText(/SQL WHERE predicate for dbo\.Patients/i)).toHaveValue(
      'mrn IS NOT NULL',
    );

    // Bulk-apply Truncate and save immediately without validation errors.
    await user.selectOptions(within(bulkBar).getByLabelText(/bulk table mode/i), 'truncate');
    await user.click(within(bulkBar).getByRole('button', { name: /^apply$/i }));
    expect(screen.getByTestId('policy-undo-banner')).toHaveTextContent(
      'Set 2 tables to Truncate. Cleared 2 table filters and 1 incremental setting.',
    );

    await user.click(screen.getByRole('button', { name: /save as v4 \(draft\)/i }));
    await waitFor(() => {
      expect(savedDefinitions).toHaveLength(1);
    });
    const savedTables = savedDefinitions[0]?.tables ?? [];
    const savedPatients = savedTables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
    );
    const savedEncounters = savedTables.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Encounters',
    );
    expect(savedPatients?.mode).toBe('truncate');
    expect(savedPatients?.where_filter).toBeUndefined();
    expect(savedPatients?.incremental).toBeUndefined();
    expect(savedEncounters?.mode).toBe('truncate');
    expect(savedEncounters?.where_filter).toBeUndefined();
    expect(savedEncounters?.incremental).toBeUndefined();
  });

  it('reports human-readable mode labels on stale where_filter save blocks and recovers inline via Clear table filter', async () => {
    const user = userEvent.setup();
    const steward = MOCK_USERS.find((u) => u.username === 'alex.steward');
    expect(steward).toBeDefined();
    const savedDefinitions: Array<{
      tables?: Array<{
        schema_name: string;
        table_name: string;
        mode?: string;
        where_filter?: string | null;
      }>;
    }> = [];

    server.use(
      http.post(`${API_BASE}/policies/:id/versions`, async ({ params, request }) => {
        const body = (await request.json()) as {
          definition?: {
            tables?: Array<{
              schema_name: string;
              table_name: string;
              mode?: string;
              where_filter?: string | null;
            }>;
          };
        };
        savedDefinitions.push(body.definition ?? {});
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000102',
            policy_id: String(params.id),
            version: 4,
            state: 'draft',
            definition: body.definition ?? {},
            created_by: 'u-steward',
            created_at: '2026-12-31T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    // Seed a draft where a Preserve destination table still carries a stale where_filter.
    savePolicyDraft(steward!.id, null, {
      policyId: POLICY_CLINICAL,
      policyName: 'Lower-Env Clinical De-ID',
      baseVersionId: 'ver-clin-3',
      baseVersionNumber: 3,
      draft: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            mode: 'preserve_destination',
            where_filter: 'mrn IS NOT NULL',
            columns: [
              {
                column: 'mrn',
                action: 'tokenize',
                classification: 'phi.direct',
                key_name: 'patient-token-key',
              },
            ],
            rows: [],
          },
          {
            schema_name: 'dbo',
            table_name: 'Encounters',
            mode: 'de_identify',
            columns: [{ column: 'encounter_id', action: 'keep', classification: 'public' }],
            rows: [],
          },
        ],
      },
      updatedAt: '2026-12-31T00:00:00Z',
    });

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const tableList = await screen.findByRole('region', { name: /table allow-list/i });
    const encountersBtn = await within(tableList).findByRole('button', { name: 'dbo.Encounters' });

    // Select a different table before saving so we also verify auto-selection on save failure.
    await user.click(encountersBtn);
    await screen.findByLabelText(/SQL WHERE predicate for dbo\.Encounters/i);

    const saveBtn = screen.getByRole('button', { name: /save as v4 \(draft\)/i });
    await user.click(saveBtn);

    // Save is blocked with the human-readable mode label and selects dbo.Patients.
    await waitFor(() => {
      const alert = screen.getByTestId('policy-status-alert');
      expect(alert).toHaveTextContent(
        'Table dbo.Patients cannot set a table filter when mode is "Preserve destination".',
      );
      expect(alert).not.toHaveTextContent('preserve_destination');
    });
    expect(savedDefinitions).toHaveLength(0);

    // Table detail displays the inline stale filter recovery notice while keeping TableFilterPanel hidden.
    const staleNotice = await screen.findByTestId('stale-table-filter-notice');
    expect(staleNotice).toHaveTextContent(/Preserve destination mode does not emit source rows/i);
    expect(staleNotice).toHaveTextContent('mrn IS NOT NULL');
    expect(
      screen.queryByLabelText(/SQL WHERE predicate for dbo\.Patients/i),
    ).not.toBeInTheDocument();

    // Clicking Clear table filter removes the stale filter without changing table mode.
    await user.click(within(staleNotice).getByRole('button', { name: /^clear table filter$/i }));
    expect(screen.queryByTestId('stale-table-filter-notice')).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText(/SQL WHERE predicate for dbo\.Patients/i),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText(/table mode for dbo\.Patients/i)).toHaveValue(
      'preserve_destination',
    );

    // Save now succeeds with no where_filter attached.
    await user.click(saveBtn);
    await waitFor(() => {
      expect(savedDefinitions).toHaveLength(1);
    });
    const savedPatients = savedDefinitions[0]?.tables?.find(
      (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
    );
    expect(savedPatients?.mode).toBe('preserve_destination');
    expect(savedPatients?.where_filter).toBeUndefined();
  });

  it('blocks policy save and identifies table, column, and nested rule when a column rule or row override contains an invalid composite leaf rule', async () => {
    const stewardId = '00000000-0000-4000-8001-000000000002';
    const clinicalId = '00000000-0000-4000-8008-000000000001';

    // 1. Seed a dirty draft with an invalid nested composite leaf rule on a column rule.
    savePolicyDraft(stewardId, null, {
      policyId: clinicalId,
      policyName: 'Lower-Env Clinical De-ID',
      baseVersionId: '00000000-0000-4000-8009-000000000003',
      baseVersionNumber: 3,
      draft: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              {
                column: 'mrn',
                action: 'json_mask',
                classification: 'phi.direct',
                transform_params: {
                  path_rules: [
                    {
                      path: '$.patient.ssn',
                      action: 'random_number',
                      transform_params: { min: 100, max: 50 },
                    },
                  ],
                  on_parse_error: 'null',
                },
              },
            ],
            rows: [],
          },
        ],
      },
      updatedAt: '2026-12-31T00:00:00Z',
    });

    const firstRender = renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const saveBtnCol = await screen.findByRole('button', { name: /save as v4 \(draft\)/i });
    expect(saveBtnCol).toHaveAttribute('aria-disabled', 'true');
    const colDescribedBy = saveBtnCol.getAttribute('aria-describedby');
    expect(colDescribedBy).toBeTruthy();
    const colReason = document.getElementById(colDescribedBy!)?.textContent ?? '';
    expect(colReason).toContain('dbo.Patients.mrn');
    expect(colReason).toContain('path_rules[0] ($.patient.ssn)');
    firstRender.unmount();

    // 2. Seed a dirty draft with an invalid nested composite leaf rule inside a row override.
    savePolicyDraft(stewardId, null, {
      policyId: clinicalId,
      policyName: 'Lower-Env Clinical De-ID',
      baseVersionId: '00000000-0000-4000-8009-000000000003',
      baseVersionNumber: 3,
      draft: {
        tables: [
          {
            schema_name: 'dbo',
            table_name: 'Patients',
            columns: [
              {
                column: 'mrn',
                action: 'tokenize',
                classification: 'phi.direct',
                key_name: 'patient-token-key',
              },
            ],
            rows: [
              {
                when: 'status = 1',
                column_overrides: {
                  mrn: {
                    action: 'csv_mask',
                    transform_params: {
                      index_rules: [
                        {
                          index: 2,
                          action: 'character_substitution',
                        },
                      ],
                      on_parse_error: 'null',
                    },
                  },
                },
              },
            ],
          },
        ],
      },
      updatedAt: '2026-12-31T00:01:00Z',
    });

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const saveBtnOverride = await screen.findByRole('button', { name: /save as v4 \(draft\)/i });
    expect(saveBtnOverride).toHaveAttribute('aria-disabled', 'true');
    const overrideDescribedBy = saveBtnOverride.getAttribute('aria-describedby');
    expect(overrideDescribedBy).toBeTruthy();
    const overrideReason = document.getElementById(overrideDescribedBy!)?.textContent ?? '';
    expect(overrideReason).toContain('dbo.Patients.mrn (row override)');
    expect(overrideReason).toContain('index_rules[0] (field 2)');
  });

  it('validates conditional row rule predicates inline and blocks Add Rule on invalid syntax, unknown columns, invalid RLIKE, and unreachable server', async () => {
    const user = userEvent.setup();
    let failServer = false;

    server.use(
      http.post(`${API_BASE}/policies/validate-predicate`, async ({ request }) => {
        if (failServer) {
          return HttpResponse.json({ error: 'service unavailable' }, { status: 503 });
        }
        const body = (await request.json()) as { predicate: string };
        if (body.predicate.includes('(?=')) {
          return HttpResponse.json({
            valid: false,
            error: 'invalid RLIKE regex: look-around is not supported',
          });
        }
        return HttpResponse.json({ valid: true, error: null });
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    const exprInput = await screen.findByLabelText('Row rule expression');
    const addRuleBtn = screen.getByRole('button', { name: 'Add Rule' });

    // Unknown column: inline error shown, clicking Add Rule blocks and focuses the expression input.
    fireEvent.change(exprInput, { target: { value: "ghost_col = 'x'" } });
    expect(screen.getByTestId('row-rule-predicate-error-banner')).toHaveTextContent(
      /Unknown column "ghost_col" in dbo\.Patients\./i,
    );
    await user.click(addRuleBtn);
    expect(exprInput).toHaveFocus();
    expect(screen.queryByText(/exclude when ghost_col/i)).not.toBeInTheDocument();

    // Invalid RLIKE regex: server rejects and Add Rule is blocked.
    fireEvent.change(exprInput, { target: { value: "mrn RLIKE '(?=foo)bar'" } });
    await user.click(addRuleBtn);
    await waitFor(() => {
      expect(screen.getByTestId('row-rule-predicate-error-banner')).toHaveTextContent(
        /look-around is not supported/i,
      );
    });
    expect(exprInput).toHaveFocus();
    expect(screen.queryByText(/exclude when mrn RLIKE '\(\?=foo\)bar'/i)).not.toBeInTheDocument();

    // Unreachable server on RLIKE: debounced warning shown, and Add Rule is blocked.
    failServer = true;
    fireEvent.change(exprInput, { target: { value: "mrn RLIKE '^MRN-[0-9]+$'" } });
    await waitFor(() => {
      expect(screen.getByTestId('row-rule-predicate-warning-banner')).toHaveTextContent(
        /Could not verify RLIKE pattern with the server/i,
      );
    });
    await user.click(addRuleBtn);
    expect(exprInput).toHaveFocus();
    expect(
      screen.queryByText(/exclude when mrn RLIKE '\^MRN-\[0-9\]\+\$'/i),
    ).not.toBeInTheDocument();

    // Once server recovers, Add Rule succeeds and appends the rule.
    failServer = false;
    await user.click(addRuleBtn);
    await waitFor(() => {
      expect(screen.getByText(/exclude when mrn RLIKE '\^MRN-\[0-9\]\+\$'/i)).toBeInTheDocument();
    });
  });

  it('blocks saving drafts when subsetting root_predicate is invalid, focuses the offending target input, and allows saving once fixed', async () => {
    const user = userEvent.setup();
    let versionPostCalls = 0;

    server.use(
      http.post(`${API_BASE}/policies/:id/versions`, async ({ params, request }) => {
        versionPostCalls += 1;
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000101',
            policy_id: String(params.id),
            version: 4,
            state: 'draft',
            definition: body,
            created_by: 'u-steward',
            created_at: '2026-12-31T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // Enable subsetting.
    const subsetCheckbox = await screen.findByRole('checkbox', {
      name: /enable percentage subsetting/i,
    });
    await user.click(subsetCheckbox);

    const predicateInput = await screen.findByRole('textbox', {
      name: 'Optional WHERE predicate',
    });
    fireEvent.change(predicateInput, { target: { value: "nonexistent_col = 'x'" } });

    const saveBtn = screen.getByRole('button', { name: /save as v4 \(draft\)/i });
    await user.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByTestId('policy-status-alert')).toHaveTextContent(
        /Invalid subsetting root predicate for dbo\.Patients: Unknown column "nonexistent_col" in dbo\.Patients\./i,
      );
    });
    expect(versionPostCalls).toBe(0);
    await waitFor(() => {
      expect(predicateInput).toHaveFocus();
    });

    // Fix the subsetting root_predicate -> save now succeeds.
    fireEvent.change(predicateInput, { target: { value: "mrn RLIKE '^MRN-[0-9]+$'" } });
    await user.click(saveBtn);
    await waitFor(() => {
      expect(versionPostCalls).toBe(1);
    });
  });

  it('blocks saving drafts when an existing policy row rule has an invalid predicate and switches to that table', async () => {
    const user = userEvent.setup();
    let versionPostCalls = 0;

    server.use(
      http.get(`${API_BASE}/policies/:id/export`, async ({ request }) => {
        if (request.headers.get('x-test-passthrough') === '1') {
          return undefined;
        }
        const headers = new Headers(request.headers);
        headers.set('x-test-passthrough', '1');
        const res = await fetch(new Request(request.url, { method: request.method, headers }));
        const json = (await res.json()) as {
          version: {
            definition: {
              tables: Array<{
                schema_name: string;
                table_name: string;
                rows?: Array<Record<string, unknown>>;
              }>;
            };
          };
        };
        const patients = json.version?.definition?.tables?.find(
          (t) => t.schema_name === 'dbo' && t.table_name === 'Patients',
        );
        if (patients) {
          patients.rows = [{ exclude_when: "mrn LIKE 'TEST%'", column_overrides: {} }];
        }
        return HttpResponse.json(json);
      }),
      http.post(`${API_BASE}/policies/:id/versions`, async ({ params, request }) => {
        versionPostCalls += 1;
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(
          {
            id: '00000000-0000-4000-8009-000000000102',
            policy_id: String(params.id),
            version: 4,
            state: 'draft',
            definition: body,
            created_by: 'u-steward',
            created_at: '2026-12-31T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await screen.findByText('v3');

    // Switch to dbo.Encounters and make a trivial edit so Save is dirty.
    await user.click(await screen.findByRole('button', { name: 'dbo.Encounters' }));
    const encFilter = await screen.findByLabelText(/SQL WHERE predicate for dbo\.Encounters/i);
    fireEvent.change(encFilter, { target: { value: 'encounter_id > 0' } });

    const saveBtn = screen.getByRole('button', { name: /save as v4 \(draft\)/i });
    await user.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByTestId('policy-status-alert')).toHaveTextContent(
        /Invalid row rule #1 \(exclude_when\) for dbo\.Patients:/i,
      );
    });
    expect(versionPostCalls).toBe(0);

    // Editor switches back to dbo.Patients and focuses the row rule expression input.
    const rowRuleInput = await screen.findByLabelText('Row rule expression');
    await waitFor(() => {
      expect(rowRuleInput).toHaveFocus();
    });
  });
});
