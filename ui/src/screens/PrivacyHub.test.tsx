import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  PolicyPreviewResponse,
  PolicyPrivacySummaryResponse,
  RealtimeEvent,
} from '../api/types';
import * as exportLib from '../lib/export';
import { emitSimulatedRemotePacket } from '../lib/realtime/mockRealtimeBus';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('Privacy Hub Summary & Recommended Rules Drawer', () => {
  it('displays live coverage metrics, filters At-Risk Only tables/columns, and updates counts when draft rules change', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const atRiskMetric = await screen.findByTestId('privacy-hub-at-risk-metric');
    const strip = screen.getByTestId('privacy-hub-strip');
    const protectedMetric = within(strip).getByTestId('privacy-hub-protected-metric');
    const notSensitiveMetric = within(strip).getByTestId('privacy-hub-not-sensitive-metric');

    // Initial state should have at least 1 at-risk column and recommendations banner.
    expect(atRiskMetric.textContent).toMatch(/[1-9]\d* At-Risk \(\d+%\)/);
    expect(protectedMetric.textContent).toMatch(/\d+ Protected \(\d+%\)/);
    expect(notSensitiveMetric.textContent).toMatch(/\d+ Not Sensitive \(\d+%\)/);
    expect(within(strip).getByTestId('privacy-hub-recommendations-banner')).toBeInTheDocument();

    // Toggle At-Risk Only filter on.
    const atRiskFilterBtn = within(strip).getByTestId('privacy-hub-at-risk-filter');
    expect(atRiskFilterBtn).toHaveAttribute('aria-pressed', 'false');
    await user.click(atRiskFilterBtn);
    expect(atRiskFilterBtn).toHaveAttribute('aria-pressed', 'true');

    // In dbo.Patients, public column patient_id should be filtered out of the column rules table,
    // while unprotected sensitive column first_name remains visible.
    const tableEditor = screen.getByRole('table');
    expect(within(tableEditor).queryByText('patient_id')).not.toBeInTheDocument();
    expect(within(tableEditor).getByText('first_name')).toBeInTheDocument();

    // Protect first_name in the draft (allow column, then set protective action) and verify at-risk count drops.
    const initialAtRiskCount = Number(atRiskMetric.textContent?.match(/(\d+) At-Risk/)?.[1] ?? 0);
    const allowFirstName = within(tableEditor).getByRole('checkbox', {
      name: /allow column first_name/i,
    });
    await user.click(allowFirstName);
    const firstNameAction = await within(tableEditor).findByLabelText(/action for first_name/i);
    await user.selectOptions(firstNameAction, 'fake');

    await waitFor(() => {
      const updatedCount = Number(atRiskMetric.textContent?.match(/(\d+) At-Risk/)?.[1] ?? 0);
      expect(updatedCount).toBe(initialAtRiskCount - 1);
    });

    // Toggle At-Risk Only filter off — patient_id reappears.
    await user.click(atRiskFilterBtn);
    expect(atRiskFilterBtn).toHaveAttribute('aria-pressed', 'false');
    expect(within(tableEditor).getByText('patient_id')).toBeInTheDocument();
  });

  it('opens Recommended Rules drawer, supports deselection, action override, masked preview, and one-click apply to local draft', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const reviewBtn = await screen.findByTestId('privacy-hub-review-apply-btn');
    await user.click(reviewBtn);

    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    expect(drawer).toBeInTheDocument();

    // Groups should be rendered by sensitivity label (e.g., phi.direct).
    const phiDirectGroup = within(drawer).getByTestId('recommendation-group-phi.direct');
    expect(phiDirectGroup).toBeInTheDocument();
    const firstNameRow = within(drawer).getByTestId('recommendation-row-dbo.Patients.first_name');
    expect(within(firstNameRow).getByText(/dbo\.Patients\.first_name/i)).toBeInTheDocument();

    // Override action for first_name to tokenize and set a tokenization key.
    const actionSelect = within(firstNameRow).getByLabelText(
      /recommended action for dbo\.Patients\.first_name/i,
    );
    await user.selectOptions(actionSelect, 'tokenize');

    const keyInput = within(firstNameRow).getByLabelText(
      /tokenization key for dbo\.Patients\.first_name/i,
    );
    if (keyInput.tagName === 'SELECT') {
      await within(keyInput).findByRole('option', { name: /patient-token-key/i });
      await user.selectOptions(keyInput, 'patient-token-key');
    } else {
      await user.clear(keyInput);
      await user.type(keyInput, 'patient-token-key');
    }

    // Run masked preview for first_name via POST /api/policies/{id}/preview.
    const previewBtn = within(firstNameRow).getByRole('button', {
      name: /preview masked output/i,
    });
    await user.click(previewBtn);
    await waitFor(() => {
      expect(
        within(firstNameRow).getByTestId('recommendation-preview-dbo.Patients.first_name'),
      ).toBeInTheDocument();
    });

    // Deselect one column and verify Apply button count updates on toggle.
    const firstNameCheckbox = within(firstNameRow).getByRole('checkbox', {
      name: /select dbo\.Patients\.first_name/i,
    });
    const applyBtn = within(drawer).getByTestId('recommended-rules-apply-btn');
    const countAll = Number(applyBtn.textContent?.match(/Apply (\d+)/)?.[1] ?? 0);
    expect(countAll).toBeGreaterThan(0);

    await user.click(firstNameCheckbox);
    expect(applyBtn).toHaveTextContent(`Apply ${countAll - 1} Rule`);
    await user.click(firstNameCheckbox);
    expect(applyBtn).toHaveTextContent(`Apply ${countAll} Rule`);

    // Apply all selected rules to local draft (does not auto-save).
    await user.click(applyBtn);

    // Drawer closes, Unsaved changes badge appears, Save New Draft Version is enabled, and all-protected banner shows.
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /recommended rules/i })).not.toBeInTheDocument();
    });
    expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save as v\d+ \(draft\)/i })).toBeEnabled();
    await waitFor(() => {
      expect(screen.getByTestId('privacy-hub-all-protected')).toBeInTheDocument();
    });
  });

  it('shows read-only coverage and disabled Apply with role guidance for Viewer users', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    expect(await screen.findByTestId('privacy-hub-at-risk-metric')).toBeInTheDocument();
    const strip = screen.getByTestId('privacy-hub-strip');

    const reviewBtn = within(strip).getByTestId('privacy-hub-review-apply-btn');
    expect(reviewBtn).toHaveTextContent(/review recommendations/i);
    await user.click(reviewBtn);

    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    const notice = within(drawer).getByRole('note');
    expect(notice).toHaveTextContent(/requires data steward or admin role/i);

    const applyBtn = within(drawer).getByTestId('recommended-rules-apply-btn');
    expect(applyBtn).toBeDisabled();
  });

  it('hands off from Classification Queue StageHandoffBar into Policy Editor with recommendations drawer open', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'classifications');

    await screen.findByRole('heading', { level: 1, name: /classification queue/i });
    await screen.findByRole('article', {
      name: /classification suggestion for dbo\.Patients\.ssn/i,
    });
    const handoffBar = await screen.findByTestId('stage-handoff-bar');
    const openPolicyBtn = within(handoffBar).getByRole('button', { name: /open policy editor/i });
    await user.click(openPolicyBtn);

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    expect(drawer).toBeInTheDocument();
  });

  it('preserves preview button focus, announces preview states, avoids sample truncation, and manages group aria-expanded', async () => {
    const user = userEvent.setup();
    let previewRequests = 0;
    const previewGate: { release: (() => void) | null } = { release: null };

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, async () => {
        previewRequests += 1;
        await new Promise<void>((resolve) => {
          previewGate.release = resolve;
        });
        const response: PolicyPreviewResponse = {
          audit_entry_id: null,
          policy_id: 'pol-1',
          snapshot_id: 'snap-1',
          schema_name: 'dbo',
          table_name: 'Patients',
          sample_source: 'catalog_masked',
          total_cached_rows: 1,
          matched_rows: 1,
          rows: [],
          columns: [
            {
              column: 'first_name',
              logical_type: 'string',
              action: 'tokenize',
              classification: 'phi.direct',
              key_name: null,
              sample_source: 'catalog_masked',
              dropped: false,
              warnings: [],
              samples: [
                {
                  input: 'very-long-synthetic-patient-first-name-sample-value-0001',
                  output: 'tok_very_long_deterministic_token_output_value_999988887777',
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
    await user.click(await screen.findByTestId('privacy-hub-review-apply-btn'));

    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    const phiDirectGroup = within(drawer).getByTestId('recommendation-group-phi.direct');

    // Group toggle button manages aria-expanded and links aria-controls only to mounted
    // sibling virtualized rows (no dangling references), omitting aria-controls when collapsed.
    const toggleBtn = within(phiDirectGroup).getByRole('button', {
      name: /collapse phi\.direct group/i,
    });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    const firstNameRowEl = within(drawer).getByTestId('recommendation-row-dbo.Patients.first_name');
    expect(firstNameRowEl).toBeInTheDocument();
    const expandedControls = toggleBtn.getAttribute('aria-controls');
    expect(expandedControls).toBeTruthy();
    const controlledIds = expandedControls!.split(/\s+/).filter(Boolean);
    expect(controlledIds.length).toBeGreaterThan(0);
    for (const id of controlledIds) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(controlledIds).toContain(firstNameRowEl.id);

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(toggleBtn).not.toHaveAttribute('aria-controls');
    expect(
      within(drawer).queryByTestId('recommendation-row-dbo.Patients.first_name'),
    ).not.toBeInTheDocument();

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(toggleBtn.getAttribute('aria-controls')).toBeTruthy();

    // Activate preview button and verify focus, aria-busy/aria-disabled, LoadingStatus, and live announcer.
    const firstNameRow = within(drawer).getByTestId('recommendation-row-dbo.Patients.first_name');
    const previewBtn = within(firstNameRow).getByRole('button', {
      name: /preview masked output/i,
    });
    await user.click(previewBtn);

    expect(previewBtn).toHaveFocus();
    expect(previewBtn).toHaveAttribute('aria-busy', 'true');
    expect(previewBtn).toHaveAttribute('aria-disabled', 'true');
    const loadingStatus = within(firstNameRow)
      .getAllByRole('status')
      .find((el) => /loading masked preview/i.test(el.textContent ?? ''));
    expect(loadingStatus).toBeDefined();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /loading masked preview for dbo\.Patients\.first_name/i,
    );

    // Clicking again while loading does not fire a duplicate request.
    await user.click(previewBtn);
    expect(previewRequests).toBe(1);
    expect(previewBtn).toHaveFocus();

    // Release preview response and verify focus remains on the same button with updated label and non-truncated spans.
    previewGate.release?.();
    await waitFor(() => {
      expect(
        within(firstNameRow).getByTestId('recommendation-preview-dbo.Patients.first_name'),
      ).toBeInTheDocument();
    });

    expect(previewBtn).toHaveFocus();
    expect(previewBtn).toHaveAttribute('aria-busy', 'false');
    expect(previewBtn).toHaveAttribute('aria-disabled', 'false');
    expect(previewBtn).toHaveTextContent(/refresh masked preview/i);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /masked preview loaded for dbo\.Patients\.first_name/i,
    );

    const previewRegion = within(firstNameRow).getByTestId(
      'recommendation-preview-dbo.Patients.first_name',
    );
    const sampleSpans = previewRegion.querySelectorAll('span');
    expect(sampleSpans).toHaveLength(2);
    for (const span of sampleSpans) {
      expect(span).not.toHaveClass('truncate');
      expect(span).toHaveClass('whitespace-nowrap', 'shrink-0');
    }

    // Changing action invalidates preview and resets trigger label back to "Preview masked output".
    const actionSelect = within(firstNameRow).getByLabelText(
      /recommended action for dbo\.Patients\.first_name/i,
    );
    await user.selectOptions(actionSelect, 'redact');
    expect(
      within(firstNameRow).queryByTestId('recommendation-preview-dbo.Patients.first_name'),
    ).not.toBeInTheDocument();
    expect(previewBtn).toHaveTextContent(/preview masked output/i);
  });

  it('renders role="alert" on preview failure without duplicating live-announcer and shows polite status when no sample rows exist', async () => {
    const user = userEvent.setup();
    let mode: 'error' | 'empty' = 'error';

    server.use(
      http.post(`${API_BASE}/policies/:id/preview`, () => {
        if (mode === 'error') {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'preview failed' } },
            { status: 500 },
          );
        }
        const emptyResponse: PolicyPreviewResponse = {
          audit_entry_id: null,
          policy_id: 'pol-1',
          snapshot_id: 'snap-1',
          schema_name: 'dbo',
          table_name: 'Patients',
          sample_source: 'catalog_masked',
          total_cached_rows: 0,
          matched_rows: 0,
          rows: [],
          columns: [
            {
              column: 'first_name',
              logical_type: 'string',
              action: 'redact',
              classification: 'phi.direct',
              key_name: null,
              sample_source: 'catalog_masked',
              dropped: false,
              warnings: [],
              samples: [],
            },
          ],
        };
        return HttpResponse.json(emptyResponse);
      }),
    );

    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    await user.click(await screen.findByTestId('privacy-hub-review-apply-btn'));

    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    const firstNameRow = within(drawer).getByTestId('recommendation-row-dbo.Patients.first_name');
    const previewBtn = within(firstNameRow).getByRole('button', {
      name: /preview masked output/i,
    });

    await user.click(previewBtn);
    const alert = await within(firstNameRow).findByRole('alert');
    expect(alert).toHaveTextContent('preview failed');
    expect(previewBtn).toHaveFocus();
    expect(previewBtn).toHaveTextContent(/retry masked preview/i);
    // Error is announced once by role="alert", not duplicated in live-announcer.
    expect(screen.getByTestId('live-announcer')).not.toHaveTextContent(/preview failed/i);

    // Retry with empty sample response — polite status message rendered and announced.
    mode = 'empty';
    await user.click(previewBtn);
    const status = await within(firstNameRow).findByTestId(
      'recommendation-preview-dbo.Patients.first_name',
    );
    expect(status).toHaveTextContent('No sample rows available for preview.');
    expect(previewBtn).toHaveFocus();
    expect(previewBtn).toHaveTextContent(/refresh masked preview/i);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /no sample rows available for preview for dbo\.Patients\.first_name/i,
    );
  });

  it('exports pre-run CSV and JSON reports for read-only users', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi
      .spyOn(exportLib, 'triggerBlobDownload')
      .mockImplementation(() => undefined);

    try {
      // Viewer (read-only) can export saved version pre-run CSV and JSON reports.
      renderAppAs('pat.viewer', 'policies');
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
      const csvBtn = await screen.findByTestId('privacy-hub-export-csv');
      const strip = screen.getByTestId('privacy-hub-strip');
      const jsonBtn = within(strip).getByTestId('privacy-hub-export-json');
      expect(csvBtn).toBeEnabled();
      expect(jsonBtn).toBeEnabled();

      await user.click(csvBtn);
      await user.click(jsonBtn);

      expect(downloadSpy).toHaveBeenCalledTimes(2);
      const [csvContent, csvFilename, csvMime] = downloadSpy.mock.calls[0]!;
      expect(typeof csvContent).toBe('string');
      if (typeof csvContent !== 'string') throw new Error('Expected string CSV payload');
      expect(csvFilename).toMatch(/^privacy-report-.*-v\d+\.csv$/);
      expect(csvMime).toBe('text/csv; charset=utf-8');
      expect(csvContent).toContain('policy_id,policy_name,policy_version,is_draft');
      expect(csvContent).toContain('Lower-Env Clinical De-ID');
      expect(csvContent).toContain('at_risk');
      expect(csvContent).toContain('protected');
      expect(csvContent).toContain('not_sensitive');

      const [jsonContent, jsonFilename, jsonMime] = downloadSpy.mock.calls[1]!;
      expect(typeof jsonContent).toBe('string');
      if (typeof jsonContent !== 'string') throw new Error('Expected string JSON payload');
      expect(jsonFilename).toMatch(/^privacy-report-.*-v\d+\.json$/);
      expect(jsonMime).toBe('application/json; charset=utf-8');
      const parsed = JSON.parse(jsonContent) as {
        policy_name: string;
        is_draft: boolean;
        total_columns: number;
        columns: unknown[];
      };
      expect(parsed.policy_name).toBe('Lower-Env Clinical De-ID');
      expect(parsed.is_draft).toBe(false);
      expect(parsed.columns.length).toBe(parsed.total_columns);
    } finally {
      downloadSpy.mockRestore();
    }
  });

  it('exports pre-run CSV and JSON reports with draft metadata for unsaved drafts', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi
      .spyOn(exportLib, 'triggerBlobDownload')
      .mockImplementation(() => undefined);

    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
      const atRiskMetric = await screen.findByTestId('privacy-hub-at-risk-metric');
      const initialAtRiskCount = Number(atRiskMetric.textContent?.match(/(\d+) At-Risk/)?.[1] ?? 0);

      // Edit draft by protecting first_name without saving.
      const tableEditor = screen.getByRole('table');
      const allowFirstName = within(tableEditor).getByRole('checkbox', {
        name: /allow column first_name/i,
      });
      await user.click(allowFirstName);
      const firstNameAction = await within(tableEditor).findByLabelText(/action for first_name/i);
      await user.selectOptions(firstNameAction, 'fake');

      await waitFor(() => {
        const updatedCount = Number(atRiskMetric.textContent?.match(/(\d+) At-Risk/)?.[1] ?? 0);
        expect(updatedCount).toBe(initialAtRiskCount - 1);
      });

      const strip = screen.getByTestId('privacy-hub-strip');
      await user.click(within(strip).getByTestId('privacy-hub-export-json'));

      expect(downloadSpy).toHaveBeenCalledTimes(1);
      const [jsonContent, jsonFilename] = downloadSpy.mock.calls[0]!;
      expect(typeof jsonContent).toBe('string');
      if (typeof jsonContent !== 'string') throw new Error('Expected string JSON payload');
      expect(jsonFilename).toMatch(/^privacy-report-.*-v\d+-draft\.json$/);
      const parsed = JSON.parse(jsonContent) as {
        is_draft: boolean;
        policy_version: string;
        at_risk_columns: number;
      };
      expect(parsed.is_draft).toBe(true);
      expect(parsed.policy_version).toMatch(/^v\d+-draft$/);
      expect(parsed.at_risk_columns).toBe(initialAtRiskCount - 1);
    } finally {
      downloadSpy.mockRestore();
    }
  });

  it('disables Export CSV and Export JSON when summary has zero catalog columns', async () => {
    server.use(
      http.post(`${API_BASE}/policies/:id/privacy-summary`, ({ params }) => {
        const emptySummary: PolicyPrivacySummaryResponse = {
          policy_id: String(params.id),
          snapshot_id: null,
          environment: 'lower-env',
          total_columns: 0,
          at_risk_columns: 0,
          protected_columns: 0,
          not_sensitive_columns: 0,
          at_risk_pct: 0,
          protected_pct: 0,
          not_sensitive_pct: 0,
          total_recommendations: 0,
          tables: [],
          columns: [],
          recommendation_groups: [],
          similar_column_groups: [],
        };
        return HttpResponse.json(emptySummary);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const csvBtn = await screen.findByTestId('privacy-hub-export-csv');
    const strip = screen.getByTestId('privacy-hub-strip');

    expect(csvBtn).toHaveAttribute('aria-disabled', 'true');
    expect(within(strip).getByTestId('privacy-hub-export-json')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('disables exports with Updating coverage status during draft debounce and in-flight refetch without stealing focus', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi
      .spyOn(exportLib, 'triggerBlobDownload')
      .mockImplementation(() => undefined);

    let summaryRequests = 0;
    const summaryGate: { release: (() => void) | null } = { release: null };

    server.use(
      http.post(`${API_BASE}/policies/:id/privacy-summary`, async ({ params }) => {
        summaryRequests += 1;
        const callIndex = summaryRequests;
        if (callIndex > 1) {
          await new Promise<void>((resolve) => {
            summaryGate.release = resolve;
          });
        }
        const atRisk = callIndex === 1 ? 2 : 1;
        const protectedCols = callIndex === 1 ? 1 : 2;
        const response: PolicyPrivacySummaryResponse = {
          policy_id: String(params.id),
          snapshot_id: 'snap-sync-test',
          environment: 'lower-env',
          total_columns: 4,
          at_risk_columns: atRisk,
          protected_columns: protectedCols,
          not_sensitive_columns: 1,
          at_risk_pct: (atRisk / 4) * 100,
          protected_pct: (protectedCols / 4) * 100,
          not_sensitive_pct: 25,
          total_recommendations: atRisk,
          similar_column_groups: [],
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              included: true,
              total_columns: 4,
              at_risk_columns: atRisk,
              protected_columns: protectedCols,
              not_sensitive_columns: 1,
              at_risk_column_names: atRisk === 2 ? ['first_name', 'ssn'] : ['ssn'],
            },
          ],
          columns: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'first_name',
              logical_type: 'utf8',
              table_included: true,
              status: callIndex === 1 ? 'at_risk' : 'protected',
              label: 'phi.direct',
              label_source: 'approved',
              current_action: callIndex === 1 ? null : 'fake',
              recommended_action: callIndex === 1 ? 'fake' : null,
              detector: 'hipaa-18.name',
              confidence_score: 0.98,
            },
          ],
          recommendation_groups: [],
        };
        return HttpResponse.json(response);
      }),
    );

    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

      const csvBtn = await screen.findByTestId('privacy-hub-export-csv');
      const strip = screen.getByTestId('privacy-hub-strip');
      const jsonBtn = within(strip).getByTestId('privacy-hub-export-json');
      const reviewBtn = within(strip).getByTestId('privacy-hub-review-apply-btn');
      const syncStatus = within(strip).getByTestId('privacy-hub-sync-status');

      await waitFor(() => {
        expect(csvBtn).toBeEnabled();
        expect(jsonBtn).toBeEnabled();
        expect(reviewBtn).toBeEnabled();
        expect(strip).toHaveAttribute('aria-busy', 'false');
      });
      expect(syncStatus).toHaveAttribute('aria-live', 'polite');
      expect(syncStatus).toHaveAttribute('aria-atomic', 'true');
      expect(syncStatus).toHaveTextContent('');

      // Edit a column rule in the draft: exports and Review & Apply must disable immediately during the 300ms debounce window.
      const tableEditor = screen.getByRole('table');
      const allowFirstName = within(tableEditor).getByRole('checkbox', {
        name: /allow column first_name/i,
      });
      await user.click(allowFirstName);

      expect(allowFirstName).toHaveFocus();
      expect(summaryRequests).toBe(1);
      expect(strip).toHaveAttribute('aria-busy', 'true');
      expect(syncStatus).toHaveTextContent('Updating coverage…');
      expect(csvBtn).toHaveAttribute('aria-disabled', 'true');
      expect(jsonBtn).toHaveAttribute('aria-disabled', 'true');
      expect(reviewBtn).toHaveAttribute('aria-disabled', 'true');
      expect(csvBtn).not.toHaveAttribute('title');
      expect(jsonBtn).not.toHaveAttribute('title');
      expect(reviewBtn).not.toHaveAttribute('title');
      expect(csvBtn).toHaveAccessibleDescription('Waiting for coverage to finish updating');
      expect(jsonBtn).toHaveAccessibleDescription('Waiting for coverage to finish updating');
      expect(reviewBtn).toHaveAccessibleDescription('Waiting for coverage to finish updating');
      // Previous coverage remains visible (keepPreviousData) instead of collapsing to a blank skeleton.
      expect(within(strip).getByTestId('privacy-hub-at-risk-metric')).toHaveTextContent(
        '2 At-Risk (50%)',
      );

      // Wait for the 300ms debounce to fire and enter the in-flight refetch; exports and Review & Apply must remain disabled.
      await waitFor(() => {
        expect(summaryRequests).toBe(2);
      });
      expect(strip).toHaveAttribute('aria-busy', 'true');
      expect(syncStatus).toHaveTextContent('Updating coverage…');
      expect(csvBtn).toHaveAttribute('aria-disabled', 'true');
      expect(jsonBtn).toHaveAttribute('aria-disabled', 'true');
      expect(reviewBtn).toHaveAttribute('aria-disabled', 'true');
      expect(allowFirstName).toHaveFocus();

      // Release the network response: strip settles, exports and Review & Apply re-enable, and exported payload matches fresh counts.
      summaryGate.release?.();
      await waitFor(() => {
        expect(csvBtn).toBeEnabled();
        expect(jsonBtn).toBeEnabled();
        expect(reviewBtn).toBeEnabled();
        expect(strip).toHaveAttribute('aria-busy', 'false');
      });
      expect(syncStatus).toHaveTextContent('');
      expect(within(strip).getByTestId('privacy-hub-at-risk-metric')).toHaveTextContent(
        '1 At-Risk (25%)',
      );

      await user.click(jsonBtn);
      expect(downloadSpy).toHaveBeenCalledTimes(1);
      const [jsonContent, jsonFilename] = downloadSpy.mock.calls[0]!;
      expect(typeof jsonContent).toBe('string');
      if (typeof jsonContent !== 'string') throw new Error('Expected string JSON payload');
      expect(jsonFilename).toMatch(/^privacy-report-.*-v\d+-draft\.json$/);
      const parsed = JSON.parse(jsonContent) as {
        policy_version: string;
        is_draft: boolean;
        snapshot_id: string | null;
        at_risk_columns: number;
      };
      expect(parsed.policy_version).toMatch(/^v\d+-draft$/);
      expect(parsed.is_draft).toBe(true);
      expect(parsed.snapshot_id).toBe('snap-sync-test');
      expect(parsed.at_risk_columns).toBe(1);
    } finally {
      summaryGate.release?.();
      downloadSpy.mockRestore();
    }
  });

  it('disables exports while switching policy versions and stamps resolved version metadata after sync', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi
      .spyOn(exportLib, 'triggerBlobDownload')
      .mockImplementation(() => undefined);

    const v1Gate: { release: (() => void) | null } = { release: null };

    server.use(
      http.post(`${API_BASE}/policies/:id/privacy-summary`, async ({ params, request }) => {
        const body = (await request.json()) as { version?: number | null };
        const isV1 = body.version === 1;
        if (isV1) {
          await new Promise<void>((resolve) => {
            v1Gate.release = resolve;
          });
        }
        const atRisk = isV1 ? 3 : 1;
        const response: PolicyPrivacySummaryResponse = {
          policy_id: String(params.id),
          snapshot_id: isV1 ? 'snap-v1' : 'snap-latest',
          environment: 'lower-env',
          total_columns: 4,
          at_risk_columns: atRisk,
          protected_columns: 4 - atRisk,
          not_sensitive_columns: 0,
          at_risk_pct: (atRisk / 4) * 100,
          protected_pct: ((4 - atRisk) / 4) * 100,
          not_sensitive_pct: 0,
          total_recommendations: atRisk,
          tables: [],
          columns: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'ssn',
              logical_type: 'utf8',
              table_included: true,
              status: 'at_risk',
              label: 'phi.direct',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'tokenize',
              detector: 'hipaa-18.ssn',
              confidence_score: 0.99,
            },
          ],
          recommendation_groups: [],
          similar_column_groups: [],
        };
        return HttpResponse.json(response);
      }),
    );

    try {
      renderAppAs('pat.viewer', 'policies');
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

      const csvBtn = await screen.findByTestId('privacy-hub-export-csv');
      const strip = screen.getByTestId('privacy-hub-strip');
      const jsonBtn = within(strip).getByTestId('privacy-hub-export-json');
      await waitFor(() => {
        expect(csvBtn).toBeEnabled();
      });

      const versionSelect = await screen.findByLabelText('Policy version');
      await user.selectOptions(versionSelect, '1');

      // While v1 summary is in flight (keepPreviousData showing latest), exports stay disabled.
      await waitFor(() => {
        expect(csvBtn).toHaveAttribute('aria-disabled', 'true');
        expect(jsonBtn).toHaveAttribute('aria-disabled', 'true');
        expect(within(strip).getByTestId('privacy-hub-sync-status')).toHaveTextContent(
          'Updating coverage…',
        );
      });

      // Release v1 summary response and verify exported JSON matches v1 counts and metadata.
      v1Gate.release?.();
      await waitFor(() => {
        expect(csvBtn).toBeEnabled();
        expect(within(strip).getByTestId('privacy-hub-at-risk-metric')).toHaveTextContent(
          '3 At-Risk (75%)',
        );
      });

      await user.click(jsonBtn);
      expect(downloadSpy).toHaveBeenCalledTimes(1);
      const [jsonContent, jsonFilename] = downloadSpy.mock.calls[0]!;
      expect(typeof jsonContent).toBe('string');
      if (typeof jsonContent !== 'string') throw new Error('Expected string JSON payload');
      expect(jsonFilename).toMatch(/^privacy-report-.*-v1\.json$/);
      const parsed = JSON.parse(jsonContent) as {
        policy_version: string;
        is_draft: boolean;
        snapshot_id: string | null;
        at_risk_columns: number;
      };
      expect(parsed.policy_version).toBe('v1');
      expect(parsed.is_draft).toBe(false);
      expect(parsed.snapshot_id).toBe('snap-v1');
      expect(parsed.at_risk_columns).toBe(3);
    } finally {
      v1Gate.release?.();
      downloadSpy.mockRestore();
    }
  });

  it('exports unversioned instead of v0 for a newly created policy with zero saved versions', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi
      .spyOn(exportLib, 'triggerBlobDownload')
      .mockImplementation(() => undefined);

    const newPolicyId = '00000000-0000-4000-8008-000000000999';
    server.use(
      http.get(`${API_BASE}/policies`, () =>
        HttpResponse.json([
          {
            id: newPolicyId,
            name: 'Fresh Unversioned Policy',
            description: 'Brand new policy with no saved versions',
            connection_id: null,
            environment: 'lower-env',
            target_mode: 'de_identify',
            status: 'active',
            latest_version: 0,
            latest_version_state: null,
            created_by: 'user-steward',
            created_at: '2026-12-20T00:00:00Z',
            updated_at: '2026-12-20T00:00:00Z',
          },
        ]),
      ),
      http.get(`${API_BASE}/policies/${newPolicyId}/versions`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/policies/${newPolicyId}/privacy-summary`, () => {
        const response: PolicyPrivacySummaryResponse = {
          policy_id: newPolicyId,
          snapshot_id: 'snap-unversioned',
          environment: 'lower-env',
          total_columns: 2,
          at_risk_columns: 1,
          protected_columns: 1,
          not_sensitive_columns: 0,
          at_risk_pct: 50,
          protected_pct: 50,
          not_sensitive_pct: 0,
          total_recommendations: 1,
          similar_column_groups: [],
          tables: [],
          columns: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'email',
              logical_type: 'utf8',
              table_included: true,
              status: 'at_risk',
              label: 'pii',
              label_source: 'approved',
              current_action: 'keep',
              recommended_action: 'tokenize',
              detector: 'email',
              confidence_score: 0.95,
            },
          ],
          recommendation_groups: [],
        };
        return HttpResponse.json(response);
      }),
    );

    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByRole('heading', { name: 'Fresh Unversioned Policy' });

      const csvBtn = await screen.findByTestId('privacy-hub-export-csv');
      const strip = screen.getByTestId('privacy-hub-strip');
      const jsonBtn = within(strip).getByTestId('privacy-hub-export-json');
      await waitFor(() => {
        expect(csvBtn).toBeEnabled();
        expect(jsonBtn).toBeEnabled();
      });

      await user.click(csvBtn);
      await user.click(jsonBtn);

      expect(downloadSpy).toHaveBeenCalledTimes(2);
      const [csvContent, csvFilename] = downloadSpy.mock.calls[0]!;
      expect(typeof csvContent).toBe('string');
      if (typeof csvContent !== 'string') throw new Error('Expected string CSV payload');
      expect(csvFilename).toBe(`privacy-report-${newPolicyId.slice(0, 8)}-unversioned.csv`);
      expect(csvContent).toContain(`${newPolicyId},Fresh Unversioned Policy,unversioned,false`);
      expect(csvContent).not.toContain(',v0,');

      const [jsonContent, jsonFilename] = downloadSpy.mock.calls[1]!;
      expect(typeof jsonContent).toBe('string');
      if (typeof jsonContent !== 'string') throw new Error('Expected string JSON payload');
      expect(jsonFilename).toBe(`privacy-report-${newPolicyId.slice(0, 8)}-unversioned.json`);
      const parsed = JSON.parse(jsonContent) as {
        policy_version: string;
        is_draft: boolean;
        snapshot_id: string | null;
      };
      expect(parsed.policy_version).toBe('unversioned');
      expect(parsed.is_draft).toBe(false);
      expect(parsed.snapshot_id).toBe('snap-unversioned');
    } finally {
      downloadSpy.mockRestore();
    }
  });

  it('updates PrivacyHubSummaryStrip counts and shows zero-row protection badges when switching a table to truncate or preserve_destination', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');

    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    const atRiskMetric = await screen.findByTestId('privacy-hub-at-risk-metric');
    const strip = screen.getByTestId('privacy-hub-strip');
    const protectedMetric = within(strip).getByTestId('privacy-hub-protected-metric');

    const initialAtRisk = Number(atRiskMetric.textContent?.match(/(\d+) At-Risk/)?.[1] ?? 0);
    const initialProtected = Number(
      protectedMetric.textContent?.match(/(\d+) Protected/)?.[1] ?? 0,
    );
    expect(initialAtRisk).toBeGreaterThan(0);

    // Switch dbo.Patients to truncate without saving a policy version.
    const modeSelect = await screen.findByLabelText(/table mode for dbo\.Patients/i);
    await user.selectOptions(modeSelect, 'truncate');

    await waitFor(() => {
      const nextAtRisk = Number(atRiskMetric.textContent?.match(/(\d+) At-Risk/)?.[1] ?? 0);
      const nextProtected = Number(protectedMetric.textContent?.match(/(\d+) Protected/)?.[1] ?? 0);
      expect(nextAtRisk).toBeLessThan(initialAtRisk);
      expect(nextProtected).toBe(initialProtected + (initialAtRisk - nextAtRisk));
    });

    const modeBadge = screen.getByTestId('table-mode-protected-badge');
    expect(modeBadge).toHaveTextContent(/protected via truncate \(no source rows emitted\)/i);
    const sidebarBadge = screen.getByTestId('table-zero-row-protected-badge-dbo.Patients');
    expect(sidebarBadge).toHaveTextContent(/protected · 0 rows/i);

    // Switch dbo.Patients to preserve_destination — coverage stays protected and badge updates.
    await user.selectOptions(modeSelect, 'preserve_destination');

    await waitFor(() => {
      expect(screen.getByTestId('table-mode-protected-badge')).toHaveTextContent(
        /protected via preserve destination \(no source rows emitted\)/i,
      );
    });
    expect(screen.getByTestId('table-zero-row-protected-badge-dbo.Patients')).toHaveTextContent(
      /protected · 0 rows/i,
    );
    expect(screen.getByTestId('preserve-destination-notice')).toBeInTheDocument();
  });

  it('never mutates preserve_destination table rules when applying stale recommendations and reports skipped count', async () => {
    const user = userEvent.setup();

    // Serve a stale recommendation targeting dbo.Patients.first_name even after dbo.Patients is
    // switched to preserve_destination, verifying handleApplyRecommendedRules skips preserved tables.
    server.use(
      http.post(`${API_BASE}/policies/:id/privacy-summary`, ({ params }) => {
        const response: PolicyPrivacySummaryResponse = {
          policy_id: String(params.id),
          snapshot_id: '00000000-0000-4000-8004-000000000001',
          environment: 'lower-env',
          total_columns: 2,
          at_risk_columns: 1,
          protected_columns: 1,
          not_sensitive_columns: 0,
          at_risk_pct: 50,
          protected_pct: 50,
          not_sensitive_pct: 0,
          total_recommendations: 1,
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              included: true,
              total_columns: 2,
              at_risk_columns: 1,
              protected_columns: 1,
              not_sensitive_columns: 0,
              at_risk_column_names: ['first_name'],
            },
          ],
          columns: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'first_name',
              logical_type: 'utf8',
              table_included: true,
              status: 'at_risk',
              label: 'phi.direct',
              label_source: 'approved',
              current_action: null,
              recommended_action: 'tokenize',
              detector: 'person_name',
              confidence_score: 0.96,
            },
          ],
          recommendation_groups: [
            {
              label: 'phi.direct',
              v1_action: 'tokenize_or_fake',
              recommended_action: 'tokenize',
              column_count: 1,
              items: [
                {
                  schema_name: 'dbo',
                  table_name: 'Patients',
                  table_ref: 'dbo.Patients',
                  column_name: 'first_name',
                  logical_type: 'utf8',
                  label: 'phi.direct',
                  label_source: 'approved',
                  current_action: null,
                  v1_action: 'tokenize_or_fake',
                  recommended_action: 'tokenize',
                  detector: 'person_name',
                  confidence_score: 0.96,
                  rationale: 'phi.direct maps to tokenize',
                },
              ],
            },
          ],
          similar_column_groups: [],
        };
        return HttpResponse.json(response);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

    // Confirm first_name is initially not allow-listed on dbo.Patients.
    const tableBefore = await screen.findByRole('table');
    const allowFirstNameBefore = await within(tableBefore).findByRole('checkbox', {
      name: /allow column first_name/i,
    });
    expect(allowFirstNameBefore).not.toBeChecked();

    // Switch dbo.Patients to preserve_destination so its column rules are read-only.
    const modeSelect = await screen.findByLabelText(/table mode for dbo\.Patients/i);
    await user.selectOptions(modeSelect, 'preserve_destination');
    expect(await screen.findByTestId('preserve-destination-notice')).toBeInTheDocument();

    // Open Recommendations Drawer and attempt to apply the stale recommendation for dbo.Patients.
    const reviewBtn = await screen.findByTestId('privacy-hub-review-apply-btn');
    await waitFor(() => expect(reviewBtn).not.toHaveAttribute('aria-disabled', 'true'));
    await user.click(reviewBtn);
    const drawer = await screen.findByRole('dialog', { name: /recommended rules/i });
    const applyBtn = within(drawer).getByTestId('recommended-rules-apply-btn');
    await user.click(applyBtn);

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /recommended rules/i })).not.toBeInTheDocument();
    });

    // Post-apply feedback banner and live region report the skipped preserved table count.
    const skippedMessages = await screen.findAllByText(
      /skipped 1 rule across 1 preserved table \(read-only\)/i,
    );
    expect(skippedMessages.length).toBeGreaterThanOrEqual(1);

    // Switch back to de_identify and verify first_name was never mutated.
    await user.selectOptions(modeSelect, 'de_identify');
    const allowFirstNameAfter = within(screen.getByRole('table')).getByRole('checkbox', {
      name: /allow column first_name/i,
    });
    expect(allowFirstNameAfter).not.toBeChecked();
  });

  it('refetches coverage on remote classification_reviewed, disables stale CSV/JSON exports while syncing, and exports updated counts', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi
      .spyOn(exportLib, 'triggerBlobDownload')
      .mockImplementation(() => undefined);

    const snapshotId = '00000000-0000-4000-8004-000000000001';
    let summaryRequests = 0;
    const summaryGate: { release: (() => void) | null } = { release: null };

    server.use(
      http.post(`${API_BASE}/policies/:id/privacy-summary`, async ({ params }) => {
        summaryRequests += 1;
        const callIndex = summaryRequests;
        if (callIndex > 1) {
          await new Promise<void>((resolve) => {
            summaryGate.release = resolve;
          });
        }
        const atRisk = callIndex === 1 ? 2 : 1;
        const protectedCols = callIndex === 1 ? 1 : 2;
        const response: PolicyPrivacySummaryResponse = {
          policy_id: String(params.id),
          snapshot_id: snapshotId,
          environment: 'lower-env',
          total_columns: 4,
          at_risk_columns: atRisk,
          protected_columns: protectedCols,
          not_sensitive_columns: 1,
          at_risk_pct: (atRisk / 4) * 100,
          protected_pct: (protectedCols / 4) * 100,
          not_sensitive_pct: 25,
          total_recommendations: atRisk,
          similar_column_groups: [],
          tables: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              included: true,
              total_columns: 4,
              at_risk_columns: atRisk,
              protected_columns: protectedCols,
              not_sensitive_columns: 1,
              at_risk_column_names: atRisk === 2 ? ['first_name', 'ssn'] : ['ssn'],
            },
          ],
          columns: [
            {
              schema_name: 'dbo',
              table_name: 'Patients',
              table_ref: 'dbo.Patients',
              column_name: 'first_name',
              logical_type: 'utf8',
              table_included: true,
              status: callIndex === 1 ? 'at_risk' : 'protected',
              label: callIndex === 1 ? 'phi.direct' : 'public',
              label_source: 'approved',
              current_action: callIndex === 1 ? null : 'keep',
              recommended_action: callIndex === 1 ? 'fake' : null,
              detector: 'hipaa-18.name',
              confidence_score: 0.98,
            },
          ],
          recommendation_groups: [],
        };
        return HttpResponse.json(response);
      }),
    );

    try {
      renderAppAs('alex.steward', 'policies');
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });

      const csvBtn = await screen.findByTestId('privacy-hub-export-csv');
      const strip = screen.getByTestId('privacy-hub-strip');
      const jsonBtn = within(strip).getByTestId('privacy-hub-export-json');
      const syncStatus = within(strip).getByTestId('privacy-hub-sync-status');

      await waitFor(() => {
        expect(csvBtn).toBeEnabled();
        expect(jsonBtn).toBeEnabled();
        expect(strip).toHaveAttribute('aria-busy', 'false');
      });
      expect(within(strip).getByTestId('privacy-hub-at-risk-metric')).toHaveTextContent(
        '2 At-Risk (50%)',
      );
      expect(summaryRequests).toBe(1);

      const remoteReviewEvent: RealtimeEvent = {
        id: '00000000-0000-4000-8fff-privacyhub01',
        seq: 900,
        occurred_at: '2026-12-20T12:00:00Z',
        kind: 'classification_reviewed',
        screen: 'classifications',
        actor_id: '00000000-0000-4000-8001-000000000002',
        actor_username: 'morgan.approver',
        actor_role: 'approver',
        resource_kind: 'classification',
        resource_id: 'cls-remote-privacy-hub-1',
        parent_id: null,
        route_context: { snapshot_id: snapshotId },
        summary: 'morgan.approver reviewed dbo.Patients.first_name',
        affected_user_ids: null,
        severity: 'info',
      };

      act(() => {
        emitSimulatedRemotePacket({ event: remoteReviewEvent });
      });

      // Wait for the 200 ms operational coalesce window to flush and trigger the privacy-summary refetch.
      await waitFor(() => {
        expect(summaryRequests).toBe(2);
      });

      // While refetching, Policy Editor enters isSyncingCoverage and blocks stale CSV and JSON exports.
      expect(strip).toHaveAttribute('aria-busy', 'true');
      expect(syncStatus).toHaveTextContent('Updating coverage…');
      expect(csvBtn).toHaveAttribute('aria-disabled', 'true');
      expect(jsonBtn).toHaveAttribute('aria-disabled', 'true');

      // Release the refetch and verify updated counts render and exports contain post-review data.
      summaryGate.release?.();
      await waitFor(() => {
        expect(csvBtn).toBeEnabled();
        expect(jsonBtn).toBeEnabled();
        expect(strip).toHaveAttribute('aria-busy', 'false');
      });
      expect(within(strip).getByTestId('privacy-hub-at-risk-metric')).toHaveTextContent(
        '1 At-Risk (25%)',
      );
      expect(within(strip).getByTestId('privacy-hub-protected-metric')).toHaveTextContent(
        '2 Protected (50%)',
      );

      await user.click(csvBtn);
      await user.click(jsonBtn);
      expect(downloadSpy).toHaveBeenCalledTimes(2);

      const [csvContent] = downloadSpy.mock.calls[0]!;
      expect(typeof csvContent).toBe('string');
      if (typeof csvContent !== 'string') throw new Error('Expected string CSV payload');
      expect(csvContent).toContain('first_name');
      expect(csvContent).toContain('protected');

      const [jsonContent] = downloadSpy.mock.calls[1]!;
      expect(typeof jsonContent).toBe('string');
      if (typeof jsonContent !== 'string') throw new Error('Expected string JSON payload');
      const parsed = JSON.parse(jsonContent) as {
        snapshot_id: string | null;
        at_risk_columns: number;
        protected_columns: number;
      };
      expect(parsed.snapshot_id).toBe(snapshotId);
      expect(parsed.at_risk_columns).toBe(1);
      expect(parsed.protected_columns).toBe(2);
    } finally {
      summaryGate.release?.();
      downloadSpy.mockRestore();
    }
  });
});
