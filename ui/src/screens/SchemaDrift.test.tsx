import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import { SCHEMA_CHANGE_RESOLVE_CONCURRENCY_LIMIT } from '../api/hooks';
import type { SchemaChange } from '../api/types';
import { CONN_CLINICAL, POLICY_CLINICAL, SINK_CLICKHOUSE, SNAP_CLINICAL_FULL } from '../mocks/data';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('Schema drift ledger UI', () => {
  it('shows unresolved drift badge on Catalog nav, filters changes with single severity dropdown and Clear Filters, acknowledges with a note, and opens impacted policy', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    // Catalog nav rail badge shows 3 unresolved seeded changes.
    const railBadge = await screen.findByTestId('catalog-drift-badge');
    expect(railBadge).toHaveTextContent('3');

    // Switch to Schema Changes tab.
    const changesTab = await screen.findByRole('tab', { name: /schema changes/i });
    await user.click(changesTab);

    expect(await screen.findByRole('heading', { name: /schema changes/i })).toBeInTheDocument();
    expect(await screen.findByTestId('baseline-snapshot-label')).toHaveTextContent(/compared to/i);

    // All 4 seeded changes appear in the triage table.
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.getByText('zip_code')).toBeInTheDocument();
    expect(screen.getByText('preferred_pronouns')).toBeInTheDocument();
    expect(screen.getByText('telehealth_url')).toBeInTheDocument();

    // Redundant "Breaking only" checkbox is removed; severity is controlled by one dropdown.
    expect(screen.queryByLabelText(/breaking only/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();

    const severitySelect = screen.getByLabelText(/filter by severity/i);
    await user.selectOptions(severitySelect, 'breaking');
    expect(screen.getByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.getByText('zip_code')).toBeInTheDocument();
    expect(screen.queryByText('preferred_pronouns')).not.toBeInTheDocument();
    expect(screen.queryByText('telehealth_url')).not.toBeInTheDocument();

    // Clear Filters appears in the toolbar when any filter is active.
    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(severitySelect).toHaveValue('all');
    expect(screen.getByText('preferred_pronouns')).toBeInTheDocument();
    expect(screen.getByText('telehealth_url')).toBeInTheDocument();

    // Filtered empty state also exposes Clear Filters to recover all rows in one click.
    const searchInput = screen.getByLabelText(/filter schema changes/i);
    await user.type(searchInput, 'no-matching-drift-xyz');
    expect(screen.getByText(/no schema changes match the current filters/i)).toBeInTheDocument();
    const clearButtons = screen.getAllByRole('button', { name: /clear filters/i });
    expect(clearButtons).toHaveLength(2);
    await user.click(clearButtons[1]!);
    expect(searchInput).toHaveValue('');
    expect(screen.getByText('preferred_pronouns')).toBeInTheDocument();

    // Acknowledge preferred_pronouns with a note.
    const pronounsRow = (await screen.findByText('preferred_pronouns')).closest('tr');
    expect(pronounsRow).not.toBeNull();
    await user.click(within(pronounsRow!).getByRole('button', { name: /^acknowledge$/i }));
    expect(within(pronounsRow!).getByText(/do not include phi/i)).toBeInTheDocument();
    await user.type(
      within(pronounsRow!).getByLabelText(/acknowledgement note for preferred_pronouns/i),
      'Verified non-PHI display field',
    );
    await user.click(within(pronounsRow!).getByRole('button', { name: /^confirm$/i }));

    await waitFor(() => {
      expect(screen.getByTestId('catalog-drift-badge')).toHaveTextContent('2');
    });
    expect(await screen.findByText('Verified non-PHI display field')).toBeInTheDocument();

    // Click "Open in Policy" on zip_code to deep-link to PolicyEditorScreen with inline drift badges.
    const zipRow = screen.getByText('zip_code').closest('tr');
    expect(zipRow).not.toBeNull();
    await user.click(within(zipRow!).getByRole('button', { name: /open in policy/i }));

    expect(await screen.findByTestId('policy-table-drift-banner')).toHaveTextContent(
      /unresolved schema change/i,
    );
    expect(await screen.findByTestId('drift-badge-type_changed')).toHaveTextContent('Type changed');
  });

  it('expands blocked pipelines inline disclosure with names and drift policies and dismisses on Escape', async () => {
    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-800c-000000000101',
            name: 'clinical-lowerenv-to-clickhouse',
            connection_id: CONN_CLINICAL,
            policy_id: POLICY_CLINICAL,
            policy_version: 2,
            sink_id: SINK_CLICKHOUSE,
            target_mode: 'raw',
            drift_policy: 'block_breaking',
            schedule_cron: null,
            schedule_enabled: false,
            next_run_at: null,
            last_scheduled_at: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-11-19T09:00:00Z',
          },
          {
            id: '00000000-0000-4000-800c-000000000102',
            name: 'clinical-strict-iceberg',
            connection_id: CONN_CLINICAL,
            policy_id: POLICY_CLINICAL,
            policy_version: 2,
            sink_id: SINK_CLICKHOUSE,
            target_mode: 'lake',
            drift_policy: 'block_all',
            schedule_cron: null,
            schedule_enabled: false,
            next_run_at: null,
            last_scheduled_at: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-11-19T09:05:00Z',
          },
        ]),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const trigger = await screen.findByTestId('blocking-pipelines-pill');
    expect(trigger).toHaveTextContent(/blocking 2 pipeline runs/i);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('blocked-pipelines-disclosure')).not.toBeInTheDocument();

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByTestId('blocked-pipelines-disclosure');
    expect(panel).toHaveTextContent('clinical-lowerenv-to-clickhouse');
    expect(panel).toHaveTextContent('Block breaking');
    expect(panel).toHaveTextContent('clinical-strict-iceberg');
    expect(panel).toHaveTextContent('Block all');
    expect(panel).toHaveTextContent(/blocked by 3 unresolved changes \(2 breaking\)/i);

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('blocked-pipelines-disclosure')).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('supports Mark Resolved on both acknowledged and unresolved rows and validates 1024-byte note limit', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('telehealth_url')).toBeInTheDocument();

    // Acknowledged row (telehealth_url) offers Mark Resolved (and not Acknowledge).
    const ackRow = screen.getByText('telehealth_url').closest('tr')!;
    expect(
      within(ackRow).queryByRole('button', { name: /^acknowledge$/i }),
    ).not.toBeInTheDocument();
    await user.click(within(ackRow).getByRole('button', { name: /^mark resolved$/i }));

    // Reject note exceeding 1,024 UTF-8 bytes before submitting.
    const noteInput = within(ackRow).getByLabelText(/resolution note for telehealth_url/i);
    await user.click(noteInput);
    await user.paste('a'.repeat(1025));
    await user.click(within(ackRow).getByRole('button', { name: /^confirm$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/must not exceed 1,024 bytes/i);

    // Submit valid resolution note.
    await user.clear(noteInput);
    await user.type(noteInput, 'Policy v3 updated to exclude URL');
    await user.click(within(ackRow).getByRole('button', { name: /^confirm$/i }));

    await waitFor(() => {
      expect(within(ackRow).getByText('Resolved')).toBeInTheDocument();
    });
    expect(within(ackRow).getByText('Policy v3 updated to exclude URL')).toBeInTheDocument();
    expect(
      within(ackRow).queryByRole('button', { name: /^mark resolved$/i }),
    ).not.toBeInTheDocument();
    expect(within(ackRow).getByRole('checkbox')).toBeDisabled();
  });

  it('bulk resolves selected rows with a shared note and keeps only failed rows selected on partial failure', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    // Select two breaking rows via row checkboxes.
    const legacyCheckbox = screen.getByLabelText(/select dbo\.patients legacy_mrn/i);
    const zipCheckbox = screen.getByLabelText(/select dbo\.patients zip_code/i);
    await user.click(legacyCheckbox);
    await user.click(zipCheckbox);

    const bulkBar = screen.getByTestId('bulk-triage-bar');
    expect(bulkBar).toHaveTextContent('2 visible selected');

    // Simulate a partial failure where the second resolve call fails.
    let callCount = 0;
    server.use(
      http.post(`${API_BASE}/schema-changes/:id/resolve`, () => {
        callCount += 1;
        if (callCount === 2) {
          return HttpResponse.json(
            { error: { code: 'conflict', message: 'Concurrent policy update' } },
            { status: 409 },
          );
        }
        return undefined;
      }),
    );

    await user.type(within(bulkBar).getByLabelText(/bulk triage note/i), 'Bulk verified v2');
    await user.click(within(bulkBar).getByRole('button', { name: /^mark resolved \(2\)$/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/1 of 2 schema changes; 1 failed/i);
    expect(alert).toHaveTextContent(/concurrent policy update/i);

    // Succeeded row (legacy_mrn) is now resolved & unchecked; failed row (zip_code) stays selected.
    await waitFor(() => {
      expect(screen.getByTestId('bulk-triage-bar')).toHaveTextContent('1 visible selected');
    });
    expect(screen.getByLabelText(/select dbo\.patients legacy_mrn/i)).toBeDisabled();
    expect(screen.getByLabelText(/select dbo\.patients zip_code/i)).toBeChecked();

    // Retry bulk acknowledge on the remaining selected row after clearing the failure override.
    server.resetHandlers();
    await user.click(
      within(screen.getByTestId('bulk-triage-bar')).getByRole('button', {
        name: /^acknowledge \(1\)$/i,
      }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(/acknowledged 1 schema change/i);
  });

  it('resets triage state (draft note, selection, open disclosure, and error banner) when switching snapshots', async () => {
    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-800c-000000000201',
            name: 'clinical-lowerenv-to-clickhouse',
            connection_id: CONN_CLINICAL,
            policy_id: POLICY_CLINICAL,
            policy_version: 2,
            sink_id: SINK_CLICKHOUSE,
            target_mode: 'raw',
            drift_policy: 'block_breaking',
            schedule_cron: null,
            schedule_enabled: false,
            next_run_at: null,
            last_scheduled_at: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-11-19T09:00:00Z',
          },
        ]),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    // Open pipeline disclosure, select a row, and open an inline row editor with a draft note.
    await user.click(await screen.findByTestId('blocking-pipelines-pill'));
    expect(screen.getByTestId('blocked-pipelines-disclosure')).toBeInTheDocument();

    await user.click(screen.getByLabelText(/select dbo\.patients legacy_mrn/i));
    expect(screen.getByTestId('bulk-triage-bar')).toHaveTextContent('1 visible selected');

    const pronounsRow = screen.getByText('preferred_pronouns').closest('tr')!;
    await user.click(within(pronounsRow).getByRole('button', { name: /^acknowledge$/i }));
    await user.type(
      within(pronounsRow).getByLabelText(/acknowledgement note for preferred_pronouns/i),
      'Draft note in progress',
    );

    // Switch snapshot in SnapshotPicker.
    const snapSelect = screen.getByLabelText(/^snapshot$/i);
    await user.selectOptions(snapSelect, SNAP_CLINICAL_FULL);

    // Switching snapshots remounts SchemaChangesPanel and clears all local triage state.
    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('blocked-pipelines-disclosure')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Draft note in progress')).not.toBeInTheDocument();
  });

  it('hides triage actions and selection checkboxes for read-only viewer without policies:author permission', async () => {
    const user = userEvent.setup();
    renderAppAs('pat.viewer', 'catalog');

    const changesTab = await screen.findByRole('tab', { name: /schema changes/i });
    await user.click(changesTab);

    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^acknowledge$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^mark resolved$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
  });

  it('supports configuring drift_policy on pipeline creation and blocks runs with 409 when breaking drift is unresolved', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = screen.getByRole('form', { name: /create pipeline/i });
    await within(form).findByRole('option', { name: 'Lower-Env Clinical De-ID' });
    await user.type(within(form).getByLabelText(/pipeline name/i), 'gated-clinical-pipeline');
    await user.selectOptions(within(form).getByLabelText(/^policy$/i), POLICY_CLINICAL);

    // Lower-env defaults to block_breaking; leave default selected and submit.
    const driftSelect = within(form).getByLabelText(/schema-drift gate/i);
    expect(driftSelect).toHaveTextContent(/environment default \(block breaking\)/i);
    expect(driftSelect).not.toHaveTextContent(/block_breaking|block_all/i);
    await user.click(within(form).getByRole('button', { name: /^create pipeline$/i }));

    const heading = await screen.findByRole('heading', { name: 'gated-clinical-pipeline' });
    const card = heading.closest('div.rounded-xl');
    expect(card).not.toBeNull();
    expect(
      within(card as HTMLElement).getByText(/drift gate: block breaking/i),
    ).toBeInTheDocument();

    // Attempting to start a run on the gated pipeline is blocked with a 409 conflict alert.
    await user.click(
      within(card as HTMLElement).getByRole('button', {
        name: /start run gated-clinical-pipeline/i,
      }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /blocked by drift_policy=block_breaking/i,
    );
  });

  it('prunes hidden breaking selections on filter change, preserves drafted note on partial prune, and resolves only visible rows', async () => {
    const resolvedIds: string[] = [];
    server.use(
      http.post(`${API_BASE}/schema-changes/:id/resolve`, ({ params }) => {
        resolvedIds.push(String(params.id));
        return undefined;
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    // Select all 4 triageable rows (2 breaking unresolved, 1 non-breaking unresolved, 1 non-breaking acknowledged).
    const selectAll = screen.getByLabelText(/select all schema changes/i);
    await user.click(selectAll);
    const bulkBar = screen.getByTestId('bulk-triage-bar');
    expect(bulkBar).toHaveTextContent('4 visible selected');
    expect(bulkBar).toHaveTextContent('(2 breaking · 1 already acknowledged)');
    expect(within(bulkBar).getByRole('button', { name: /^acknowledge \(3\)$/i })).toBeEnabled();
    expect(within(bulkBar).getByRole('button', { name: /^mark resolved \(4\)$/i })).toBeEnabled();

    // Draft a bulk note before filtering.
    const bulkNoteInput = within(bulkBar).getByLabelText(/bulk triage note/i);
    await user.type(bulkNoteInput, 'Reviewed non-breaking additions');

    // Filter to Non-breaking: hidden breaking rows are immediately pruned and announced, while drafted note persists.
    await user.selectOptions(screen.getByLabelText(/filter by severity/i), 'non_breaking');
    const notice = screen.getByTestId('pruned-selection-notice');
    expect(notice).toHaveTextContent(/cleared 2 hidden selections after updating filters/i);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /cleared 2 hidden selections after updating filters/i,
    );
    expect(screen.getByTestId('bulk-triage-bar')).toHaveTextContent('2 visible selected');
    expect(
      within(screen.getByTestId('bulk-triage-bar')).getByLabelText(/bulk triage note/i),
    ).toHaveValue('Reviewed non-breaking additions');

    // Dismiss the inline notice.
    await user.click(within(notice).getByRole('button', { name: /dismiss selection notice/i }));
    expect(screen.queryByTestId('pruned-selection-notice')).not.toBeInTheDocument();

    // Submit Mark Resolved (2): only the 2 visible non-breaking rows are submitted; hidden breaking rows stay unresolved.
    await user.click(
      within(screen.getByTestId('bulk-triage-bar')).getByRole('button', {
        name: /^mark resolved \(2\)$/i,
      }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });
    expect(resolvedIds).toHaveLength(2);

    // Clear filters and verify the 2 breaking rows remain unresolved.
    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    const legacyRow = (await screen.findByText('legacy_mrn')).closest('tr')!;
    const zipRow = screen.getByText('zip_code').closest('tr')!;
    expect(within(legacyRow).getByText('Unresolved')).toBeInTheDocument();
    expect(within(zipRow).getByText('Unresolved')).toBeInTheDocument();
  });

  it('hides bulk-triage-bar and clears note when filtering to an empty result set, and unchecking Select All leaves zero rows selected', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    // Select all rows and draft a note.
    await user.click(screen.getByLabelText(/select all schema changes/i));
    await user.type(
      within(screen.getByTestId('bulk-triage-bar')).getByLabelText(/bulk triage note/i),
      'Temporary draft',
    );

    // Filter to a non-matching search term: bulk-triage-bar hides and draft note clears.
    await user.type(screen.getByLabelText(/filter schema changes/i), 'no-match-xyz');
    expect(screen.getByText(/no schema changes match the current filters/i)).toBeInTheDocument();
    expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();

    // Clear filters, re-select a row, verify drafted note was cleared.
    await user.click(screen.getAllByRole('button', { name: /clear filters/i })[0]!);
    await user.click(screen.getByLabelText(/select all schema changes/i));
    expect(
      within(screen.getByTestId('bulk-triage-bar')).getByLabelText(/bulk triage note/i),
    ).toHaveValue('');

    // Filter to Non-breaking, then uncheck Select All: zero rows remain selected and bulk bar hides.
    await user.selectOptions(screen.getByLabelText(/filter by severity/i), 'non_breaking');
    expect(screen.getByTestId('bulk-triage-bar')).toHaveTextContent('2 visible selected');
    await user.click(screen.getByLabelText(/select all schema changes/i));
    expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();

    // Clear filters and verify zero checkboxes are checked.
    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/select dbo\.patients legacy_mrn/i)).not.toBeChecked();
    expect(screen.getByLabelText(/select dbo\.patients zip_code/i)).not.toBeChecked();
  });

  it('skips already acknowledged rows during bulk Acknowledge, disables when zero unresolved rows are selected, and preserves existing notes', async () => {
    const submittedIds: string[] = [];
    server.use(
      http.post(`${API_BASE}/schema-changes/:id/resolve`, ({ params }) => {
        submittedIds.push(String(params.id));
        return undefined;
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('telehealth_url')).toBeInTheDocument();

    // Selecting only the already-acknowledged row disables Acknowledge (0).
    await user.click(screen.getByLabelText(/select dbo\.encounters telehealth_url/i));
    const bulkBar = screen.getByTestId('bulk-triage-bar');
    expect(bulkBar).toHaveTextContent('Blank keeps existing notes');
    expect(within(bulkBar).getByRole('button', { name: /^acknowledge \(0\)$/i })).toBeDisabled();
    expect(within(bulkBar).getByRole('button', { name: /^mark resolved \(1\)$/i })).toBeEnabled();

    // Also select an unresolved row (preferred_pronouns) and bulk acknowledge with blank note.
    await user.click(screen.getByLabelText(/select dbo\.patients preferred_pronouns/i));
    const ackButton = within(screen.getByTestId('bulk-triage-bar')).getByRole('button', {
      name: /^acknowledge \(1\)$/i,
    });
    expect(ackButton).toBeEnabled();
    await user.click(ackButton);

    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });
    // Only the 1 unresolved row was submitted; already-acknowledged telehealth_url was skipped and kept its note.
    expect(submittedIds).toHaveLength(1);
    const ackRow = screen.getByText('telehealth_url').closest('tr')!;
    expect(
      within(ackRow).getByText('Non-PHI routing URL excluded by deny-by-default policy.'),
    ).toBeInTheDocument();
  });

  it('requires inline confirmation before bulk triaging visible breaking rows that block a pipeline drift gate', async () => {
    const submittedIds: string[] = [];
    server.use(
      http.get(`${API_BASE}/pipelines`, () =>
        HttpResponse.json([
          {
            id: '00000000-0000-4000-800c-000000000301',
            name: 'clinical-lowerenv-to-clickhouse',
            connection_id: CONN_CLINICAL,
            policy_id: POLICY_CLINICAL,
            policy_version: 2,
            sink_id: SINK_CLICKHOUSE,
            target_mode: 'raw',
            drift_policy: 'block_breaking',
            schedule_cron: null,
            schedule_enabled: false,
            next_run_at: null,
            last_scheduled_at: null,
            created_by: '00000000-0000-4000-8001-000000000001',
            created_at: '2026-11-19T09:00:00Z',
          },
        ]),
      ),
      http.post(`${API_BASE}/schema-changes/:id/resolve`, ({ params }) => {
        submittedIds.push(String(params.id));
        return undefined;
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByTestId('blocking-pipelines-pill')).toBeInTheDocument();

    // Select all rows (includes 2 unresolved breaking rows).
    await user.click(screen.getByLabelText(/select all schema changes/i));

    const guard = screen.getByTestId('bulk-breaking-gate-guard');
    expect(guard).toHaveTextContent(
      /2 selected breaking changes affect blocked pipeline drift gates/i,
    );

    const bulkBar = screen.getByTestId('bulk-triage-bar');
    const ackBtn = within(bulkBar).getByRole('button', { name: /^acknowledge \(3\)$/i });
    const resolveBtn = within(bulkBar).getByRole('button', { name: /^mark resolved \(4\)$/i });
    expect(ackBtn).toBeDisabled();
    expect(resolveBtn).toBeDisabled();
    expect(submittedIds).toHaveLength(0);

    // Check inline confirmation checkbox: bulk actions become enabled and submit when clicked.
    await user.click(within(guard).getByLabelText(/confirm breaking triage/i));
    expect(ackBtn).toBeEnabled();
    expect(resolveBtn).toBeEnabled();

    await user.click(resolveBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });
    expect(submittedIds).toHaveLength(4);
  });

  it('sets scope="col" on all table headers and restores focus across bulk and inline row triage', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('preferred_pronouns')).toBeInTheDocument();

    // Requirement 1: all 7 <th> headers render scope="col".
    const tableRegion = screen.getByRole('region', { name: /schema changes table/i });
    const headers = within(tableRegion).getAllByRole('columnheader');
    expect(headers).toHaveLength(7);
    for (const header of headers) {
      expect(header).toHaveAttribute('scope', 'col');
    }

    // Requirement 2: clearing bulk selection restores focus to select-all checkbox (not document.body).
    const selectAll = screen.getByLabelText(/select all schema changes/i);
    await user.click(selectAll);
    const bulkBar = screen.getByTestId('bulk-triage-bar');
    await user.click(within(bulkBar).getByRole('button', { name: /^clear$/i }));
    expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    expect(selectAll).toHaveFocus();

    // Requirement 3: opening inline row triage moves focus to note input; Cancel restores focus to trigger.
    const pronounsRow = screen.getByText('preferred_pronouns').closest('tr')!;
    await user.click(within(pronounsRow).getByRole('button', { name: /^acknowledge$/i }));
    const noteInput = within(pronounsRow).getByLabelText(
      /acknowledgement note for preferred_pronouns/i,
    );
    expect(noteInput).toHaveFocus();

    await user.click(within(pronounsRow).getByRole('button', { name: /^cancel$/i }));
    expect(within(pronounsRow).getByRole('button', { name: /^acknowledge$/i })).toHaveFocus();

    // Confirming inline row triage restores focus to a connected control and never drops to document.body.
    await user.click(within(pronounsRow).getByRole('button', { name: /^acknowledge$/i }));
    expect(
      within(pronounsRow).getByLabelText(/acknowledgement note for preferred_pronouns/i),
    ).toHaveFocus();
    await user.click(within(pronounsRow).getByRole('button', { name: /^confirm$/i }));
    await waitFor(() => {
      expect(
        within(pronounsRow).queryByLabelText(/acknowledgement note for preferred_pronouns/i),
      ).not.toBeInTheDocument();
    });
    expect(document.activeElement).not.toBe(document.body);
    expect(within(pronounsRow).getByRole('button', { name: /^mark resolved$/i })).toHaveFocus();

    // Completing bulk resolve for all remaining triageable rows falls back to #main-content when select-all disables.
    await user.click(selectAll);
    const bulkBarAfter = screen.getByTestId('bulk-triage-bar');
    await user.click(within(bulkBarAfter).getByRole('button', { name: /^mark resolved \(4\)$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
    });
    expect([selectAll, document.getElementById('main-content')]).toContain(document.activeElement);
  });

  it('bounds bulk triage concurrency for 20 selected rows, retains failed selections, and reports input-order errors and announcements', async () => {
    const changes: SchemaChange[] = Array.from({ length: 20 }, (_, idx) => {
      const padded = String(idx).padStart(2, '0');
      return {
        id: `chg-${padded}`,
        connection_id: CONN_CLINICAL,
        snapshot_id: SNAP_CLINICAL_FULL,
        previous_snapshot_id: SNAP_CLINICAL_FULL,
        schema_name: 'dbo',
        table_name: 'Patients',
        column_name: `col_${padded}`,
        change_kind: 'column_added',
        severity: 'non_breaking',
        previous_native_type: null,
        new_native_type: 'varchar(64)',
        previous_logical_type: null,
        new_logical_type: 'utf8',
        previous_nullable: null,
        new_nullable: true,
        previous_is_primary_key: null,
        new_is_primary_key: false,
        details: `column added col_${padded}`,
        affected_policy_ids: [],
        affected_policies: [],
        status: 'unresolved',
        resolved_by: null,
        resolved_at: null,
        resolution_note: null,
        detected_at: '2026-12-01T02:00:04Z',
      };
    });

    const changeById = new Map(changes.map((c) => [c.id, c]));
    let activeRequests = 0;
    let peakConcurrent = 0;

    server.use(
      http.get(`${API_BASE}/schema-changes`, () => HttpResponse.json(changes)),
      http.post(`${API_BASE}/schema-changes/:id/resolve`, async ({ params }) => {
        const id = String(params.id);
        const index = Number(id.replace('chg-', ''));
        activeRequests += 1;
        peakConcurrent = Math.max(peakConcurrent, activeRequests);
        // Stagger response times so later failures finish before earlier failures.
        await new Promise((resolve) => setTimeout(resolve, (20 - index) * 4));
        activeRequests -= 1;

        if (id === 'chg-03' || id === 'chg-11') {
          return HttpResponse.json(
            { error: { code: 'conflict', message: `conflict on ${id}` } },
            { status: 409 },
          );
        }
        const row = changeById.get(id)!;
        row.status = 'resolved';
        return HttpResponse.json({ ...row });
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('col_00')).toBeInTheDocument();

    await user.click(screen.getByLabelText(/select all schema changes/i));
    const bulkBar = screen.getByTestId('bulk-triage-bar');
    expect(bulkBar).toHaveTextContent('20 visible selected');

    await user.click(within(bulkBar).getByRole('button', { name: /^mark resolved \(20\)$/i }));

    const expectedMessage =
      'Marked as resolved 18 of 20 schema changes; 2 failed (conflict on chg-03). Failed rows remain selected.';

    expect(await screen.findByRole('alert')).toHaveTextContent(expectedMessage);
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(expectedMessage);

    // Only the 2 failed rows remain selected.
    expect(screen.getByTestId('bulk-triage-bar')).toHaveTextContent('2 visible selected');
    expect(screen.getByLabelText(/select dbo\.patients col_03/i)).toBeChecked();
    expect(screen.getByLabelText(/select dbo\.patients col_11/i)).toBeChecked();

    expect(peakConcurrent).toBeGreaterThan(1);
    expect(peakConcurrent).toBeLessThanOrEqual(SCHEMA_CHANGE_RESOLVE_CONCURRENCY_LIMIT);
  });

  it('stages a draft policy from bulk-selected added columns with transform override and opens the draft in Policy Editor', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('preferred_pronouns')).toBeInTheDocument();

    // Select both non-breaking added columns.
    await user.click(screen.getByLabelText(/select dbo\.patients preferred_pronouns/i));
    await user.click(screen.getByLabelText(/select dbo\.encounters telehealth_url/i));

    const bulkBar = screen.getByTestId('bulk-triage-bar');
    const applyBtn = within(bulkBar).getByRole('button', {
      name: /^apply to draft policy \(2\)$/i,
    });
    expect(applyBtn).toBeEnabled();
    await user.click(applyBtn);

    // Slide-over drawer opens; select Lower-Env Clinical De-ID from the target policy selector.
    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const policySelect = within(dialog).getByLabelText(/target policy/i);
    await user.selectOptions(policySelect, POLICY_CLINICAL);

    expect(within(dialog).getByTestId('apply-drift-target-summary')).toHaveTextContent(
      'Target: Lower-Env Clinical De-ID -> Draft v4',
    );
    expect(within(dialog).getByTestId('apply-drift-four-eyes-banner')).toHaveTextContent(
      /creates draft v4\. four-eyes approval is still required/i,
    );

    const pronounsSelect = within(dialog).getByLabelText(
      /transform for dbo\.patients\.preferred_pronouns/i,
    );
    const telehealthSelect = within(dialog).getByLabelText(
      /transform for dbo\.encounters\.telehealth_url/i,
    );
    expect(pronounsSelect).toHaveValue('drop');
    expect(telehealthSelect).toHaveValue('drop');

    // Override preferred_pronouns transform to redact.
    await user.selectOptions(pronounsSelect, 'redact');
    expect(pronounsSelect).toHaveValue('redact');

    // Stage Draft v4.
    await user.click(within(dialog).getByRole('button', { name: /^stage draft v4$/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /apply drift to draft policy/i }),
      ).not.toBeInTheDocument();
    });

    // Bulk selection clears and confirmation banner links to Policy Editor.
    expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    const banner = await screen.findByTestId('staged-draft-banner');
    expect(banner).toHaveTextContent(
      /staged draft v4 on lower-env clinical de-id from 2 schema changes/i,
    );

    await user.click(
      within(banner).getByRole('button', { name: /open draft v4 in policy editor/i }),
    );
    expect(
      await screen.findByRole('heading', { name: 'Lower-Env Clinical De-ID' }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: /submit v4 for approval/i }),
    ).toBeInTheDocument();
  });

  it('supports per-row Apply to Draft for breaking ColumnRemoved changes and hides Apply actions for viewers without policies:author', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const legacyRow = (await screen.findByText('legacy_mrn')).closest('tr');
    expect(legacyRow).not.toBeNull();

    await user.click(within(legacyRow!).getByRole('button', { name: /^apply to draft$/i }));

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const previewRow = within(dialog).getByTestId('apply-drift-row-legacy_mrn');
    expect(previewRow).toHaveTextContent('Remove rule');
    expect(previewRow).toHaveTextContent(/removes stale/i);

    await user.click(within(dialog).getByRole('button', { name: /^stage draft v4$/i }));
    expect(await screen.findByTestId('staged-draft-banner')).toHaveTextContent(
      /staged draft v4 on lower-env clinical de-id from 1 schema change/i,
    );

    unmount();

    // Viewer without policies:author cannot see Apply to Draft buttons.
    renderAppAs('pat.viewer', 'catalog');
    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /apply to draft/i })).not.toBeInTheDocument();
  });
});
