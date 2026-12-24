import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type { PolicyPreviewResponse, PolicyPrivacySummaryResponse } from '../api/types';
import * as exportLib from '../lib/export';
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
    expect(within(phiDirectGroup).getByText(/dbo\.Patients\.first_name/i)).toBeInTheDocument();

    // Override action for first_name to tokenize and set a tokenization key.
    const actionSelect = within(phiDirectGroup).getByLabelText(
      /recommended action for dbo\.Patients\.first_name/i,
    );
    await user.selectOptions(actionSelect, 'tokenize');

    const keyInput = within(phiDirectGroup).getByLabelText(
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
    const firstNameRow = within(phiDirectGroup).getByTestId(
      'recommendation-row-dbo.Patients.first_name',
    );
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
    const firstNameCheckbox = within(phiDirectGroup).getByRole('checkbox', {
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

  it('preserves preview button focus, announces preview states, avoids sample truncation, and wires group aria-controls', async () => {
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

    // Group toggle button references a mounted panel via aria-controls both expanded and collapsed.
    const toggleBtn = within(phiDirectGroup).getByRole('button', {
      name: /collapse phi\.direct group/i,
    });
    const panelId = toggleBtn.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId ?? '');
    expect(panel).not.toBeNull();
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(panel).not.toHaveAttribute('hidden');

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById(panelId ?? '')).toBe(panel);
    expect(panel).toHaveAttribute('hidden');

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(panel).not.toHaveAttribute('hidden');

    // Activate preview button and verify focus, aria-busy/aria-disabled, LoadingStatus, and live announcer.
    const firstNameRow = within(phiDirectGroup).getByTestId(
      'recommendation-row-dbo.Patients.first_name',
    );
    const previewBtn = within(firstNameRow).getByRole('button', {
      name: /preview masked output/i,
    });
    await user.click(previewBtn);

    expect(previewBtn).toHaveFocus();
    expect(previewBtn).toHaveAttribute('aria-busy', 'true');
    expect(previewBtn).toHaveAttribute('aria-disabled', 'true');
    expect(within(firstNameRow).getByRole('status')).toHaveTextContent(/loading masked preview/i);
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
    expect(alert).toHaveTextContent('Preview unavailable for this column.');
    expect(previewBtn).toHaveFocus();
    expect(previewBtn).toHaveTextContent(/retry masked preview/i);
    // Error is announced once by role="alert", not duplicated in live-announcer.
    expect(screen.getByTestId('live-announcer')).not.toHaveTextContent(
      /preview unavailable for this column/i,
    );

    // Retry with empty sample response — polite status message rendered and announced.
    mode = 'empty';
    await user.click(previewBtn);
    const status = await within(firstNameRow).findByRole('status');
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
        };
        return HttpResponse.json(emptySummary);
      }),
    );

    renderAppAs('alex.steward', 'policies');
    await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' });
    const csvBtn = await screen.findByTestId('privacy-hub-export-csv');
    const strip = screen.getByTestId('privacy-hub-strip');

    expect(csvBtn).toBeDisabled();
    expect(within(strip).getByTestId('privacy-hub-export-json')).toBeDisabled();
  });
});
