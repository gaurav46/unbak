import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import { SCHEMA_CHANGE_RESOLVE_CONCURRENCY_LIMIT } from '../api/hooks';
import type { SchemaChange } from '../api/types';
import { SchemaChangesPanel } from '../components/SchemaChangesPanel';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import {
  CONN_CLINICAL,
  POLICY_CLINICAL,
  SINK_CLICKHOUSE,
  SNAP_CLINICAL_DIFF,
  SNAP_CLINICAL_FULL,
} from '../mocks/data';
import { issueMockSession } from '../mocks/handlers';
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
    await user.click(within(pronounsRow!).getByRole('button', { name: /^acknowledge for /i }));
    const inlineHint = within(pronounsRow!).getByText(/do not include phi/i);
    expect(inlineHint).toBeInTheDocument();
    const inlineNoteInput = within(pronounsRow!).getByLabelText(
      /acknowledgement note for preferred_pronouns/i,
    );
    expect(inlineHint.id).toBeTruthy();
    expect(inlineNoteInput).toHaveAttribute('aria-describedby', inlineHint.id);
    expect(inlineNoteInput).toHaveAccessibleDescription('Do not include PHI. Max 1,024 bytes.');
    await user.type(inlineNoteInput, 'Verified non-PHI display field');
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
    const driftBadge = await screen.findByTestId('drift-badge-type_changed');
    expect(driftBadge.tagName).toBe('BUTTON');
    expect(driftBadge).not.toHaveAttribute('title');
    expect(driftBadge).toHaveTextContent('Type changed');

    driftBadge.focus();
    await user.keyboard('{Enter}');
    const driftDialog = screen.getByRole('dialog', { name: /type changed details/i });
    expect(driftDialog).toHaveTextContent('Type Changed');
    expect(driftDialog).toHaveTextContent('type changed from char(5) to varchar(10)');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /type changed details/i })).not.toBeInTheDocument();
    expect(driftBadge).toHaveFocus();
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
      within(ackRow).queryByRole('button', { name: /^acknowledge for /i }),
    ).not.toBeInTheDocument();
    await user.click(within(ackRow).getByRole('button', { name: /^mark resolved for /i }));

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
      within(ackRow).queryByRole('button', { name: /^mark resolved for /i }),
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
    await user.click(within(pronounsRow).getByRole('button', { name: /^acknowledge for /i }));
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
    expect(screen.queryByRole('button', { name: /^acknowledge for /i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^mark resolved for /i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
  });

  it('supports configuring drift_policy on pipeline creation and blocks runs with 409 when breaking drift is unresolved', async () => {
    const user = userEvent.setup();
    renderAppAs('riley.operator', 'pipelines');

    await screen.findByRole('heading', { name: 'clinical-lowerenv-to-clickhouse' });
    await user.click(screen.getByRole('button', { name: /new pipeline/i }));

    const form = await screen.findByRole('form', { name: /create pipeline/i });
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
    const bulkHint = within(bulkBar).getByText(/blank keeps existing notes/i);
    const bulkInput = within(bulkBar).getByLabelText(/bulk triage note/i);
    expect(bulkHint.id).toBeTruthy();
    expect(bulkInput).toHaveAttribute('aria-describedby', bulkHint.id);
    expect(bulkInput).toHaveAccessibleDescription(
      'Blank keeps existing notes · No PHI · max 1,024 bytes',
    );
    expect(within(bulkBar).getByRole('button', { name: /^acknowledge \(0\)$/i })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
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
    expect(ackBtn).toHaveAttribute('aria-disabled', 'true');
    expect(resolveBtn).toHaveAttribute('aria-disabled', 'true');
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
    await user.click(within(pronounsRow).getByRole('button', { name: /^acknowledge for /i }));
    const noteInput = within(pronounsRow).getByLabelText(
      /acknowledgement note for preferred_pronouns/i,
    );
    expect(noteInput).toHaveFocus();

    await user.click(within(pronounsRow).getByRole('button', { name: /^cancel$/i }));
    expect(within(pronounsRow).getByRole('button', { name: /^acknowledge for /i })).toHaveFocus();

    // Confirming inline row triage restores focus to a connected control and never drops to document.body.
    await user.click(within(pronounsRow).getByRole('button', { name: /^acknowledge for /i }));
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
    expect(within(pronounsRow).getByRole('button', { name: /^mark resolved for /i })).toHaveFocus();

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

  it('omits the green No unresolved drift badge when no snapshot is selected', async () => {
    server.use(http.get(`${API_BASE}/connections`, () => HttpResponse.json([])));
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText(/no snapshot selected/i)).toBeInTheDocument();
    expect(screen.queryByText(/no unresolved drift/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('no-unresolved-drift-pill')).not.toBeInTheDocument();
  });

  it('renders a neutral loading pill instead of No unresolved drift while connections or schema changes load', async () => {
    let releaseConnections!: () => void;
    const connectionsDeferred = new Promise<void>((resolve) => {
      releaseConnections = resolve;
    });

    server.use(
      http.get(`${API_BASE}/connections`, async () => {
        await connectionsDeferred;
        return HttpResponse.json([]);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByTestId('drift-status-loading-pill')).toHaveTextContent(
      /checking drift…/i,
    );
    expect(screen.queryByText(/no unresolved drift/i)).not.toBeInTheDocument();

    releaseConnections();
    await waitFor(() => {
      expect(screen.queryByTestId('drift-status-loading-pill')).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/no unresolved drift/i)).not.toBeInTheDocument();
  });

  it('renders a neutral loading pill while changesQuery is loading and an unavailable badge when changesQuery or parent context fails', async () => {
    let releaseChanges!: () => void;
    const changesDeferred = new Promise<void>((resolve) => {
      releaseChanges = resolve;
    });

    server.use(
      http.get(`${API_BASE}/schema-changes`, async () => {
        await changesDeferred;
        return HttpResponse.json(
          { error: { code: 'internal_error', message: 'Catalog database unavailable' } },
          { status: 500 },
        );
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByTestId('drift-status-loading-pill')).toHaveTextContent(
      /checking drift…/i,
    );
    expect(screen.queryByText(/no unresolved drift/i)).not.toBeInTheDocument();

    releaseChanges();
    expect(await screen.findByTestId('drift-status-error-pill')).toHaveTextContent(
      /drift status unavailable/i,
    );
    expect(screen.queryByText(/no unresolved drift/i)).not.toBeInTheDocument();
  });

  it('renders an unavailable badge when parent connections query fails (emptyContext.kind === error)', async () => {
    server.use(
      http.get(`${API_BASE}/connections`, () =>
        HttpResponse.json(
          { error: { code: 'internal_error', message: 'Connections unavailable' } },
          { status: 500 },
        ),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByTestId('drift-status-error-pill')).toHaveTextContent(
      /drift status unavailable/i,
    );
    expect(screen.queryByText(/no unresolved drift/i)).not.toBeInTheDocument();
  });

  it('disables bulk submission for selected breaking changes while pipelinesQuery is loading and suppresses No unresolved drift until pipelines succeed', async () => {
    let releasePipelines!: () => void;
    const pipelinesDeferred = new Promise<void>((resolve) => {
      releasePipelines = resolve;
    });

    server.use(
      http.get(`${API_BASE}/pipelines`, async () => {
        await pipelinesDeferred;
        return HttpResponse.json([]);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    expect(screen.getByTestId('pipeline-gates-loading-pill')).toHaveTextContent(
      /checking pipeline gates…/i,
    );
    expect(screen.getByTestId('unresolved-breaking-pill')).toBeInTheDocument();

    // Select an unresolved breaking change while pipelines are still loading.
    await user.click(screen.getByLabelText(/select dbo\.patients legacy_mrn/i));
    const bulkBar = screen.getByTestId('bulk-triage-bar');
    const ackBtn = within(bulkBar).getByRole('button', { name: /^acknowledge \(1\)$/i });
    const resolveBtn = within(bulkBar).getByRole('button', { name: /^mark resolved \(1\)$/i });

    expect(ackBtn).toHaveAttribute('aria-disabled', 'true');
    expect(resolveBtn).toHaveAttribute('aria-disabled', 'true');
    expect(ackBtn).not.toHaveAttribute('title');
    expect(resolveBtn).not.toHaveAttribute('title');
    expect(ackBtn).toHaveAccessibleDescription(/pipeline drift gates to load/i);
    expect(resolveBtn).toHaveAccessibleDescription(/pipeline drift gates to load/i);
    expect(screen.getByTestId('bulk-breaking-gate-loading')).toHaveTextContent(
      /checking pipeline drift gates for 1 selected breaking change/i,
    );

    // Once pipelines resolve with zero blocking pipelines, bulk buttons become enabled.
    releasePipelines();
    await waitFor(() => {
      expect(screen.queryByTestId('pipeline-gates-loading-pill')).not.toBeInTheDocument();
    });
    expect(ackBtn).toBeEnabled();
    expect(resolveBtn).toBeEnabled();
  });

  it('suppresses No unresolved drift on pipeline error with zero changes and recovers via inline Retry', async () => {
    let pipelinesRequestCount = 0;
    let shouldFail = true;

    server.use(
      http.get(`${API_BASE}/schema-changes`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/pipelines`, () => {
        pipelinesRequestCount += 1;
        if (shouldFail) {
          return HttpResponse.json(
            { error: { code: 'internal_error', message: 'Pipeline service unavailable' } },
            { status: 500 },
          );
        }
        return HttpResponse.json([]);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByTestId('pipeline-gates-error-pill')).toHaveTextContent(
      /pipeline gates unavailable/i,
    );
    expect(screen.queryByText(/no unresolved drift/i)).not.toBeInTheDocument();

    const banner = screen.getByTestId('pipeline-gates-error-banner');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent(/could not verify pipeline drift gates/i);
    expect(banner).toHaveTextContent(/pipeline service unavailable/i);

    const requestsBeforeRetry = pipelinesRequestCount;
    shouldFail = false;
    await user.click(within(banner).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(pipelinesRequestCount).toBeGreaterThan(requestsBeforeRetry);
    });
    expect(await screen.findByTestId('no-unresolved-drift-pill')).toHaveTextContent(
      /no unresolved drift/i,
    );
    expect(screen.queryByTestId('pipeline-gates-error-banner')).not.toBeInTheDocument();
  });

  it('fails closed on bulk breaking triage when pipelinesQuery fails, allows inline retry, and permits submission after explicit confirmation', async () => {
    const submittedIds: string[] = [];
    let pipelinesRequestCount = 0;
    let failPipelines = true;

    server.use(
      http.get(`${API_BASE}/pipelines`, () => {
        pipelinesRequestCount += 1;
        if (failPipelines) {
          return HttpResponse.json(
            { error: { code: 'service_unavailable', message: 'Pipelines API down' } },
            { status: 503 },
          );
        }
        return HttpResponse.json([]);
      }),
      http.post(`${API_BASE}/schema-changes/:id/resolve`, ({ params }) => {
        submittedIds.push(String(params.id));
        return undefined;
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    // Header shows both breaking count and amber Pipeline gates unavailable pill, plus inline retry banner.
    expect(await screen.findByTestId('pipeline-gates-error-pill')).toHaveTextContent(
      /pipeline gates unavailable/i,
    );
    expect(screen.getByTestId('unresolved-breaking-pill')).toBeInTheDocument();
    expect(screen.getByTestId('pipeline-gates-error-banner')).toBeInTheDocument();

    // Select an unresolved breaking change: fail-closed guard strip requires confirmation.
    await user.click(screen.getByLabelText(/select dbo\.patients legacy_mrn/i));
    const bulkBar = screen.getByTestId('bulk-triage-bar');
    const guard = screen.getByTestId('bulk-breaking-gate-guard');
    expect(guard).toHaveTextContent(
      /pipeline drift gates could not be verified for 1 selected breaking change/i,
    );

    const ackBtn = within(bulkBar).getByRole('button', { name: /^acknowledge \(1\)$/i });
    const resolveBtn = within(bulkBar).getByRole('button', { name: /^mark resolved \(1\)$/i });
    expect(ackBtn).toHaveAttribute('aria-disabled', 'true');
    expect(resolveBtn).toHaveAttribute('aria-disabled', 'true');

    // Clicking "Retry pipeline check" in the guard strip calls pipelinesQuery.refetch().
    const requestsBeforeRetry = pipelinesRequestCount;
    await user.click(within(guard).getByRole('button', { name: /retry pipeline check/i }));
    await waitFor(() => {
      expect(pipelinesRequestCount).toBeGreaterThan(requestsBeforeRetry);
      expect(
        within(screen.getByTestId('bulk-breaking-gate-guard')).getByRole('button', {
          name: /retry pipeline check/i,
        }),
      ).toBeEnabled();
    });

    // Still failing -> still disabled until operator checks Confirm breaking triage.
    expect(ackBtn).toHaveAttribute('aria-disabled', 'true');
    expect(resolveBtn).toHaveAttribute('aria-disabled', 'true');

    await user.click(
      within(screen.getByTestId('bulk-breaking-gate-guard')).getByLabelText(
        /confirm breaking triage/i,
      ),
    );
    expect(ackBtn).toBeEnabled();
    expect(resolveBtn).toBeEnabled();

    await user.click(resolveBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });
    expect(submittedIds).toHaveLength(1);

    // Selecting the other breaking change and retrying after pipeline API recovers clears the guard.
    await user.click(screen.getByLabelText(/select dbo\.patients zip_code/i));
    expect(screen.getByTestId('bulk-breaking-gate-guard')).toBeInTheDocument();

    failPipelines = false;
    await user.click(
      within(screen.getByTestId('bulk-breaking-gate-guard')).getByRole('button', {
        name: /retry pipeline check/i,
      }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId('bulk-breaking-gate-guard')).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId('pipeline-gates-error-pill')).not.toBeInTheDocument();
    expect(
      within(screen.getByTestId('bulk-triage-bar')).getByRole('button', {
        name: /^mark resolved \(1\)$/i,
      }),
    ).toBeEnabled();
  });

  it('virtualizes 1,000 schema changes, updates the scroll window, isolates BulkTriageBar and InlineTriageForm keystrokes from row re-renders, and filters in a single pass', () => {
    let rowKindReads = 0;
    let detailsReads = 0;
    const changes: SchemaChange[] = Array.from({ length: 1000 }, (_, idx) => {
      const padded = String(idx).padStart(4, '0');
      const changeKindValue = idx % 2 === 0 ? ('column_added' as const) : ('type_changed' as const);
      const detailsValue = `synthetic drift detail ${padded}`;
      const base: SchemaChange = {
        id: `chg-${padded}`,
        connection_id: CONN_CLINICAL,
        snapshot_id: SNAP_CLINICAL_FULL,
        previous_snapshot_id: SNAP_CLINICAL_FULL,
        schema_name: 'dbo',
        table_name: `Table_${String(idx % 20).padStart(2, '0')}`,
        column_name: `col_${padded}`,
        change_kind: changeKindValue,
        severity: idx % 5 === 0 ? 'breaking' : 'non_breaking',
        previous_native_type: idx % 2 === 0 ? null : 'varchar(32)',
        new_native_type: 'varchar(128)',
        previous_logical_type: idx % 2 === 0 ? null : 'utf8',
        new_logical_type: 'utf8',
        previous_nullable: null,
        new_nullable: true,
        previous_is_primary_key: null,
        new_is_primary_key: false,
        details: detailsValue,
        affected_policy_ids: [],
        affected_policies: [],
        status: 'unresolved',
        resolved_by: null,
        resolved_at: null,
        resolution_note: null,
        detected_at: '2026-12-01T02:00:04Z',
      };
      Object.defineProperties(base, {
        change_kind: {
          enumerable: true,
          get() {
            rowKindReads += 1;
            return changeKindValue;
          },
        },
        details: {
          enumerable: true,
          get() {
            detailsReads += 1;
            return detailsValue;
          },
        },
      });
      return base;
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(
      [
        'schema-changes',
        {
          connection_id: CONN_CLINICAL,
          snapshot_id: SNAP_CLINICAL_FULL,
          status: null,
          severity: null,
        },
      ],
      changes,
    );
    queryClient.setQueryData(['pipelines'], []);

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={issueMockSession('alex.steward')}>
          <LiveAnnouncerProvider>
            <SchemaChangesPanel connectionId={CONN_CLINICAL} snapshotId={SNAP_CLINICAL_FULL} />
          </LiveAnnouncerProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const tableRegion = screen.getByRole('region', { name: /schema changes table/i });
    expect(tableRegion.className).toContain('overflow-auto');
    expect(tableRegion.className).toContain('max-h-[560px]');
    expect(tableRegion.style.scrollPaddingTop).toBe('40px');

    const table = within(tableRegion).getByRole('table', { name: 'Schema changes' });
    expect(table).toHaveAttribute('aria-rowcount', '1001');

    const initialDataRows = tableRegion.querySelectorAll('tbody tr[data-index]');
    expect(initialDataRows.length).toBeGreaterThan(0);
    expect(initialDataRows.length).toBeLessThan(40);
    expect(initialDataRows[0]).toHaveAttribute('aria-rowindex', '2');
    expect(tableRegion.querySelector('tbody tr[data-virtual-spacer="bottom"]')).not.toBeNull();
    expect(within(tableRegion).getByText('col_0000')).toBeInTheDocument();
    expect(within(tableRegion).queryByText('col_0500')).not.toBeInTheDocument();

    // Scroll down to ~row 500 (500 * 68px = 34000px) and verify the virtual window updates.
    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 34000,
    });
    fireEvent.scroll(tableRegion);

    const scrolledDataRows = tableRegion.querySelectorAll('tbody tr[data-index]');
    expect(scrolledDataRows.length).toBeGreaterThan(0);
    expect(scrolledDataRows.length).toBeLessThan(40);
    expect(tableRegion.querySelector('tbody tr[data-virtual-spacer="top"]')).not.toBeNull();
    expect(tableRegion.querySelector('tbody tr[data-virtual-spacer="bottom"]')).not.toBeNull();
    expect(within(tableRegion).queryByText('col_0000')).not.toBeInTheDocument();
    expect(within(tableRegion).getByText('col_0500')).toBeInTheDocument();

    // Scroll back to top.
    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    fireEvent.scroll(tableRegion);
    expect(within(tableRegion).getByText('col_0000')).toBeInTheDocument();

    // Toggling one row re-renders only that row (not all mounted sibling rows).
    rowKindReads = 0;
    fireEvent.click(screen.getByLabelText(/select dbo\.table_00 col_0000/i));
    expect(rowKindReads).toBeGreaterThan(0);
    expect(rowKindReads).toBeLessThan(10);

    // Typing in BulkTriageBar triggers zero SchemaChangeRow re-renders.
    const bulkNoteInput = screen.getByLabelText(/bulk triage note/i);
    rowKindReads = 0;
    for (const value of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
      fireEvent.change(bulkNoteInput, { target: { value } });
    }
    expect(rowKindReads).toBe(0);

    // Typing in InlineTriageForm triggers zero SchemaChangeRow re-renders.
    const firstRow = within(tableRegion).getByText('col_0000').closest('tr')!;
    fireEvent.click(within(firstRow).getByRole('button', { name: /^acknowledge for /i }));
    const inlineNoteInput = within(firstRow).getByLabelText(/acknowledgement note for col_0000/i);
    rowKindReads = 0;
    for (const value of ['x', 'xy', 'xyz', 'xyza', 'xyzab']) {
      fireEvent.change(inlineNoteInput, { target: { value } });
    }
    expect(rowKindReads).toBe(0);

    // Clear selection, then verify single-pass search filtering over precomputed haystacks.
    fireEvent.click(screen.getByRole('button', { name: /^clear$/i }));
    const searchInput = screen.getByLabelText(/filter schema changes/i);
    const includesSpy = vi.spyOn(String.prototype, 'includes');
    detailsReads = 0;
    try {
      fireEvent.change(searchInput, { target: { value: 'col_0500' } });
      const searchMatchCalls = includesSpy.mock.calls.filter(([arg]) => arg === 'col_0500').length;
      expect(searchMatchCalls).toBe(1000);
      expect(detailsReads).toBe(0);
    } finally {
      includesSpy.mockRestore();
    }

    expect(table).toHaveAttribute('aria-rowcount', '2');
    expect(tableRegion.querySelectorAll('tbody tr[data-index]')).toHaveLength(1);
    expect(within(tableRegion).getByText('col_0500')).toBeInTheDocument();
  });

  it('restores focus to select-all when a triaging row scrolls out of view before triage finishes', async () => {
    const changes: SchemaChange[] = Array.from({ length: 100 }, (_, idx) => {
      const padded = String(idx).padStart(3, '0');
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

    const deferred: { finish: (() => void) | null } = { finish: null };
    server.use(
      http.get(`${API_BASE}/schema-changes`, () => HttpResponse.json(changes)),
      http.post(
        `${API_BASE}/schema-changes/:id/resolve`,
        () =>
          new Promise((resolve) => {
            deferred.finish = () => {
              changes[0]!.status = 'acknowledged';
              resolve(HttpResponse.json({ ...changes[0]! }));
            };
          }),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const tableRegion = await screen.findByRole('region', { name: /schema changes table/i });
    expect(await within(tableRegion).findByText('col_000')).toBeInTheDocument();

    const firstRow = within(tableRegion).getByText('col_000').closest('tr')!;
    await user.click(within(firstRow).getByRole('button', { name: /^acknowledge for /i }));
    await user.click(within(firstRow).getByRole('button', { name: /^confirm$/i }));

    // Scroll the triaging row out of the virtual viewport while the resolve request is in flight.
    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 4000,
    });
    fireEvent.scroll(tableRegion);
    expect(within(tableRegion).queryByText('col_000')).not.toBeInTheDocument();

    // Complete the resolve request; focus must fall back to the select-all checkbox.
    deferred.finish?.();
    const selectAll = screen.getByLabelText(/select all schema changes/i);
    await waitFor(() => {
      expect(selectAll).toHaveFocus();
    });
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
      /^default transform for dbo\.patients\.preferred_pronouns$/i,
    );
    const telehealthSelect = within(dialog).getByLabelText(
      /^default transform for dbo\.encounters\.telehealth_url$/i,
    );
    expect(pronounsSelect).toHaveValue('drop');
    expect(telehealthSelect).toHaveValue('drop');

    // Override preferred_pronouns transform to redact.
    await user.selectOptions(pronounsSelect, 'redact');
    expect(pronounsSelect).toHaveValue('redact');

    // Persistent LiveStatusRegion is mounted with empty text before staging.
    const banner = screen.getByTestId('staged-draft-banner');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent('');

    // Stage Draft v4.
    await user.click(within(dialog).getByRole('button', { name: /^stage draft v4$/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /apply drift to draft policy/i }),
      ).not.toBeInTheDocument();
    });

    // Bulk selection clears and confirmation banner links to Policy Editor.
    expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('staged-draft-banner')).toHaveTextContent(
        /staged draft v4 on lower-env clinical de-id from 2 schema changes/i,
      );
    });

    await user.click(screen.getByRole('button', { name: /open draft v4 in policy editor/i }));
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

    await user.click(within(legacyRow!).getByRole('button', { name: /^apply to draft for /i }));

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const previewRow = within(dialog).getByTestId('apply-drift-row-legacy_mrn');
    expect(previewRow).toHaveTextContent('Remove rule');
    expect(previewRow).toHaveTextContent(/removes stale/i);

    await user.click(within(dialog).getByRole('button', { name: /^stage draft v4$/i }));
    await waitFor(() => {
      expect(screen.getByTestId('staged-draft-banner')).toHaveTextContent(
        /staged draft v4 on lower-env clinical de-id from 1 schema change/i,
      );
    });

    unmount();

    // Viewer without policies:author cannot see Apply to Draft buttons.
    renderAppAs('pat.viewer', 'catalog');
    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /apply to draft/i })).not.toBeInTheDocument();
  });

  it('restores focus to the filter search input when dismissing staged-draft-banner', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const legacyRow = (await screen.findByText('legacy_mrn')).closest('tr');
    expect(legacyRow).not.toBeNull();

    // Persistent role="status" container stays mounted with empty text before staging.
    const banner = screen.getByTestId('staged-draft-banner');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent('');

    await user.click(within(legacyRow!).getByRole('button', { name: /^apply to draft for /i }));
    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    await user.click(within(dialog).getByRole('button', { name: /^stage draft v4$/i }));

    await waitFor(() => {
      expect(screen.getByTestId('staged-draft-banner')).toHaveTextContent(
        /staged draft v4 on lower-env clinical de-id from 1 schema change/i,
      );
    });
    await user.click(screen.getByRole('button', { name: /^dismiss$/i }));

    expect(screen.getByTestId('staged-draft-banner')).toHaveTextContent('');
    expect(screen.getByRole('searchbox', { name: /filter schema changes/i })).toHaveFocus();
  });

  it('keeps row and bulk Apply to Draft buttons visible and disabled with loading tooltips while policiesQuery loads', async () => {
    const deferred: { finish: (() => void) | null } = { finish: null };
    server.use(
      http.get(
        `${API_BASE}/policies`,
        () =>
          new Promise<Response | undefined>((resolve) => {
            deferred.finish = () => resolve(undefined);
          }),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const legacyRow = (await screen.findByText('legacy_mrn')).closest('tr');
    expect(legacyRow).not.toBeNull();

    // Row Apply to Draft stays visible and disabled with a loading tooltip while policies load.
    const rowApplyBtn = within(legacyRow!).getByRole('button', { name: /^apply to draft for /i });
    expect(rowApplyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(rowApplyBtn).not.toHaveAttribute('title');
    expect(rowApplyBtn).toHaveAccessibleDescription('Loading active policies…');

    // Bulk Apply to Draft Policy states that policies are loading (not the no-policy tooltip).
    await user.click(screen.getByLabelText(/select dbo\.patients legacy_mrn/i));
    const bulkApplyBtn = within(screen.getByTestId('bulk-triage-bar')).getByRole('button', {
      name: /^apply to draft policy \(1\)$/i,
    });
    expect(bulkApplyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(bulkApplyBtn).not.toHaveAttribute('title');
    expect(bulkApplyBtn).toHaveAccessibleDescription('Loading active policies…');

    // Once policies resolve, both row and bulk Apply buttons become enabled.
    deferred.finish?.();
    await waitFor(() => {
      expect(rowApplyBtn).toBeEnabled();
      expect(bulkApplyBtn).toBeEnabled();
    });
  });

  it('shows warning banner with Retry when policiesQuery fails and recovers Apply actions on retry', async () => {
    let failPolicies = true;
    let policiesRequests = 0;

    server.use(
      http.get(`${API_BASE}/policies`, () => {
        policiesRequests += 1;
        if (failPolicies) {
          return HttpResponse.json(
            { error: { code: 'service_unavailable', message: 'Policies service unavailable' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const legacyRow = (await screen.findByText('legacy_mrn')).closest('tr');
    expect(legacyRow).not.toBeNull();

    const warningBanner = await screen.findByTestId('policies-load-error-banner');
    expect(warningBanner).toHaveTextContent(
      /active policies could not be loaded\. apply to draft actions are paused\./i,
    );

    // Row Apply button remains visible and disabled with an error tooltip.
    const rowApplyBtn = within(legacyRow!).getByRole('button', { name: /^apply to draft for /i });
    expect(rowApplyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(rowApplyBtn).not.toHaveAttribute('title');
    expect(rowApplyBtn).toHaveAccessibleDescription(
      'Active policies could not be loaded. Retry above to apply changes to a draft.',
    );

    // Bulk Apply button stays disabled and does NOT claim no active policy exists.
    await user.click(screen.getByLabelText(/select dbo\.patients legacy_mrn/i));
    const bulkApplyBtn = within(screen.getByTestId('bulk-triage-bar')).getByRole('button', {
      name: /^apply to draft policy \(1\)$/i,
    });
    expect(bulkApplyBtn).toHaveAttribute('aria-disabled', 'true');
    expect(bulkApplyBtn).not.toHaveAttribute('title');
    expect(bulkApplyBtn).toHaveAccessibleDescription(
      'Active policies could not be loaded. Retry above to apply changes to a draft.',
    );

    // Clicking Retry refetches policiesQuery and enables Apply actions on recovery.
    const countBeforeRetry = policiesRequests;
    failPolicies = false;
    await user.click(within(warningBanner).getByRole('button', { name: /^retry$/i }));

    await waitFor(() => {
      expect(policiesRequests).toBeGreaterThan(countBeforeRetry);
      expect(screen.queryByTestId('policies-load-error-banner')).not.toBeInTheDocument();
      expect(rowApplyBtn).toBeEnabled();
      expect(bulkApplyBtn).toBeEnabled();
    });
  });

  it('shows LoadingStatus and disables Stage Draft while drawer prerequisite queries load', async () => {
    const deferredExport: { finish: (() => void) | null } = { finish: null };
    server.use(
      http.post(
        `${API_BASE}/schema-changes/preview-draft`,
        () =>
          new Promise<Response | undefined>((resolve) => {
            deferredExport.finish = () => resolve(undefined);
          }),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const zipRow = (await screen.findByText('zip_code')).closest('tr');
    expect(zipRow).not.toBeNull();
    await user.click(within(zipRow!).getByRole('button', { name: /^apply to draft for /i }));

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    expect(within(dialog).getByTestId('apply-drift-preview-loading')).toHaveAttribute(
      'role',
      'status',
    );
    expect(
      within(dialog).queryByText(/preserves existing policy rule in the staged draft/i),
    ).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('apply-drift-preview-list')).not.toBeInTheDocument();

    const stageBtn = within(dialog).getByRole('button', { name: /^stage draft v4$/i });
    expect(stageBtn).toHaveAttribute('aria-disabled', 'true');

    // Resolving the authoritative preview unlocks the list and enables Stage Draft.
    deferredExport.finish?.();
    await waitFor(() => {
      expect(within(dialog).getByTestId('apply-drift-preview-list')).toBeInTheDocument();
      expect(stageBtn).toBeEnabled();
    });
    expect(
      within(dialog).getByLabelText(/^transform action for dbo\.patients\.zip_code$/i),
    ).toBeInTheDocument();
  });

  it('surfaces preview errors, disables Stage Draft, and retries preview-draft', async () => {
    let previewRequests = 0;
    let failPreview = true;

    server.use(
      http.post(`${API_BASE}/schema-changes/preview-draft`, () => {
        previewRequests += 1;
        if (failPreview) {
          return HttpResponse.json(
            { error: { code: 'service_unavailable', message: 'Preview service down' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const pronounsRow = (await screen.findByText('preferred_pronouns')).closest('tr');
    expect(pronounsRow).not.toBeNull();
    await user.click(within(pronounsRow!).getByRole('button', { name: /^apply to draft for /i }));

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const policySelect = within(dialog).getByLabelText(/target policy/i);
    await user.selectOptions(policySelect, POLICY_CLINICAL);

    const errorAlert = await within(dialog).findByTestId('apply-drift-preview-error');
    expect(errorAlert).toHaveAttribute('role', 'alert');
    expect(errorAlert).toHaveTextContent(/failed to load authoritative drift preview/i);
    expect(errorAlert).toHaveTextContent(/preview service down/i);
    expect(within(dialog).queryByTestId('apply-drift-preview-list')).not.toBeInTheDocument();

    const stageBtn = within(dialog).getByRole('button', { name: /^stage draft v4$/i });
    expect(stageBtn).toHaveAttribute('aria-disabled', 'true');

    const countBeforeRetry = previewRequests;
    failPreview = false;

    await user.click(within(errorAlert).getByRole('button', { name: /retry preview/i }));

    await waitFor(() => {
      expect(within(dialog).queryByTestId('apply-drift-preview-error')).not.toBeInTheDocument();
      expect(within(dialog).getByTestId('apply-drift-preview-list')).toBeInTheDocument();
      expect(stageBtn).toBeEnabled();
    });
    expect(previewRequests).toBeGreaterThan(countBeforeRetry);
  });

  it('always includes explicit drop selection in column_overrides even when defaultAction is drop', async () => {
    let capturedBody: {
      policy_id: string;
      schema_change_ids: string[];
      column_overrides: Array<{
        schema_name: string;
        table_name: string;
        column_name: string;
        action: string;
      }>;
    } | null = null;

    server.use(
      http.post(`${API_BASE}/schema-changes/apply-to-draft`, async ({ request }) => {
        capturedBody = (await request.clone().json()) as typeof capturedBody;
        return undefined;
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const pronounsRow = (await screen.findByText('preferred_pronouns')).closest('tr');
    expect(pronounsRow).not.toBeNull();
    await user.click(within(pronounsRow!).getByRole('button', { name: /^apply to draft for /i }));

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const policySelect = within(dialog).getByLabelText(/target policy/i);
    await user.selectOptions(policySelect, POLICY_CLINICAL);

    const pronounsSelect = await within(dialog).findByLabelText(
      /^default transform for dbo\.patients\.preferred_pronouns$/i,
    );
    expect(pronounsSelect).toHaveValue('drop');

    // Change away and explicitly select drop so actionOverrides records 'drop' matching defaultAction.
    await user.selectOptions(pronounsSelect, 'redact');
    await user.selectOptions(pronounsSelect, 'drop');
    expect(pronounsSelect).toHaveValue('drop');

    await user.click(within(dialog).getByRole('button', { name: /^stage draft v4$/i }));

    await waitFor(() => {
      expect(capturedBody).not.toBeNull();
    });
    expect(capturedBody!.column_overrides).toContainEqual(
      expect.objectContaining({
        schema_name: 'dbo',
        table_name: 'Patients',
        column_name: 'preferred_pronouns',
        action: 'drop',
      }),
    );
  });

  it('renders a keyboard-focusable ScrollableRegion body and prefixes transform select labels with visible label text', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('zip_code')).toBeInTheDocument();

    // Select both a type_changed row (Transform action) and a column_added row (Default transform).
    await user.click(screen.getByLabelText(/select dbo\.patients zip_code/i));
    await user.click(screen.getByLabelText(/select dbo\.patients preferred_pronouns/i));

    const bulkBar = screen.getByTestId('bulk-triage-bar');
    await user.click(
      within(bulkBar).getByRole('button', {
        name: /^apply to draft policy \(2\)$/i,
      }),
    );

    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const heading = within(dialog).getByRole('heading', { name: /apply drift to draft policy/i });
    expect(heading.id).toBeTruthy();

    // Initial focus must stay on the close button in the header slot, not the scrollable body.
    const closeBtn = within(dialog).getByRole('button', { name: /close drawer/i });
    await waitFor(() => {
      expect(closeBtn).toHaveFocus();
    });

    // Drawer body must use ScrollableRegion (role="region", tabIndex="0", aria-labelledby=heading.id).
    const scrollRegion = within(dialog).getByRole('region', {
      name: /apply drift to draft policy/i,
    });
    expect(scrollRegion).toHaveAttribute('tabindex', '0');
    expect(scrollRegion).toHaveAttribute('aria-labelledby', heading.id);

    // Accessible names for editable transform selects must start with their visible label text.
    const zipSelect = within(scrollRegion).getByRole('combobox', {
      name: /^transform action for dbo\.patients\.zip_code$/i,
    });
    const pronounsSelect = within(scrollRegion).getByRole('combobox', {
      name: /^default transform for dbo\.patients\.preferred_pronouns$/i,
    });
    expect(zipSelect).toBeInTheDocument();
    expect(pronounsSelect).toBeInTheDocument();
  });

  it('keeps focus on pending bulk Acknowledge, bulk Mark Resolved, and row Confirm buttons with aria-disabled and aria-busy', async () => {
    let releaseResolve: (() => void) | null = null;
    server.use(
      http.post(`${API_BASE}/schema-changes/:id/resolve`, () => {
        return new Promise<Response | undefined>((resolve) => {
          releaseResolve = () => resolve(undefined);
        });
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('preferred_pronouns')).toBeInTheDocument();

    // 1. Bulk Acknowledge preserves focus while pending.
    await user.click(screen.getByLabelText(/select dbo\.patients preferred_pronouns/i));
    const bulkBar = screen.getByTestId('bulk-triage-bar');
    const ackBtn = within(bulkBar).getByRole('button', { name: /^acknowledge \(1\)$/i });
    const resolveBtn = within(bulkBar).getByRole('button', { name: /^mark resolved \(1\)$/i });

    await user.click(ackBtn);
    await waitFor(() => {
      expect(ackBtn).toHaveTextContent('Acknowledging…');
    });
    expect(ackBtn).toHaveFocus();
    expect(ackBtn).not.toBeDisabled();
    expect(ackBtn).toHaveAttribute('aria-disabled', 'true');
    expect(ackBtn).toHaveAttribute('aria-busy', 'true');
    expect(resolveBtn).toBeDisabled();

    releaseResolve!();
    releaseResolve = null;
    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });

    // 2. Bulk Mark Resolved preserves focus while pending.
    await user.click(screen.getByLabelText(/select dbo\.patients preferred_pronouns/i));
    const bulkBar2 = screen.getByTestId('bulk-triage-bar');
    const resolveBtn2 = within(bulkBar2).getByRole('button', { name: /^mark resolved \(1\)$/i });

    await user.click(resolveBtn2);
    await waitFor(() => {
      expect(resolveBtn2).toHaveTextContent('Resolving…');
    });
    expect(resolveBtn2).toHaveFocus();
    expect(resolveBtn2).not.toBeDisabled();
    expect(resolveBtn2).toHaveAttribute('aria-disabled', 'true');
    expect(resolveBtn2).toHaveAttribute('aria-busy', 'true');

    releaseResolve!();
    releaseResolve = null;
    await waitFor(() => {
      expect(screen.queryByTestId('bulk-triage-bar')).not.toBeInTheDocument();
    });

    // 3. Inline row Confirm preserves focus while pending.
    const zipRow = screen.getByText('zip_code').closest('tr');
    expect(zipRow).not.toBeNull();
    await user.click(within(zipRow!).getByRole('button', { name: /^acknowledge for /i }));
    const confirmBtn = within(zipRow!).getByRole('button', { name: /^confirm$/i });

    await user.click(confirmBtn);
    await waitFor(() => {
      expect(confirmBtn).toHaveTextContent('Saving…');
    });
    expect(confirmBtn).toHaveFocus();
    expect(confirmBtn).not.toBeDisabled();
    expect(confirmBtn).toHaveAttribute('aria-disabled', 'true');
    expect(confirmBtn).toHaveAttribute('aria-busy', 'true');

    releaseResolve!();
    await waitFor(() => {
      expect(within(zipRow!).queryByRole('button', { name: /saving…/i })).not.toBeInTheDocument();
    });
  });

  it('keeps focus on pending Retry pipeline check and restores focus to checkbox when breaking gate remains', async () => {
    let failPipelines = true;
    let releaseRetry!: () => void;
    const retryDeferred = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let deferRetry = false;

    server.use(
      http.get(`${API_BASE}/pipelines`, async () => {
        if (deferRetry) {
          deferRetry = false;
          await retryDeferred;
        }
        if (failPipelines) {
          return HttpResponse.json({ message: 'pipelines unavailable' }, { status: 500 });
        }
        return HttpResponse.json([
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
            created_at: '2026-04-01T00:00:00Z',
            updated_at: '2026-04-01T00:00:00Z',
          },
        ]);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByTestId('pipeline-gates-error-pill')).toBeInTheDocument();

    // Retry stays focused while pending, then restores focus to Confirm breaking triage checkbox when guard stays mounted.
    await user.click(screen.getByLabelText(/select dbo\.patients legacy_mrn/i));
    const guard = screen.getByTestId('bulk-breaking-gate-guard');
    const retryBtn = within(guard).getByRole('button', { name: /retry pipeline check/i });

    failPipelines = false;
    deferRetry = true;
    await user.click(retryBtn);

    await waitFor(() => {
      expect(retryBtn).toHaveTextContent('Retrying…');
    });
    expect(retryBtn).toHaveFocus();
    expect(retryBtn).not.toBeDisabled();
    expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
    expect(retryBtn).toHaveAttribute('aria-busy', 'true');

    releaseRetry();

    await waitFor(() => {
      expect(
        within(screen.getByTestId('bulk-breaking-gate-guard')).queryByRole('button', {
          name: /retry pipeline check|retrying…/i,
        }),
      ).not.toBeInTheDocument();
    });
    expect(
      within(screen.getByTestId('bulk-breaking-gate-guard')).getByLabelText(
        /confirm breaking triage/i,
      ),
    ).toHaveFocus();
  });

  it('restores focus to select-all when Retry pipeline check unmounts the entire breaking-gate guard strip', async () => {
    let failPipelines = true;
    server.use(
      http.get(`${API_BASE}/pipelines`, () => {
        if (failPipelines) {
          return HttpResponse.json({ message: 'pipelines unavailable' }, { status: 500 });
        }
        return HttpResponse.json([]);
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByTestId('pipeline-gates-error-pill')).toBeInTheDocument();

    await user.click(screen.getByLabelText(/select dbo\.patients legacy_mrn/i));
    const guard = screen.getByTestId('bulk-breaking-gate-guard');

    failPipelines = false;
    await user.click(within(guard).getByRole('button', { name: /retry pipeline check/i }));

    await waitFor(() => {
      expect(screen.queryByTestId('bulk-breaking-gate-guard')).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText(/select all schema changes/i)).toHaveFocus();
  });

  it('restores focus to the filter search input after dismissing pruned-selection-notice', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    await user.click(screen.getByLabelText(/select all schema changes/i));
    await user.selectOptions(screen.getByLabelText(/filter by severity/i), 'non_breaking');

    const notice = screen.getByTestId('pruned-selection-notice');
    await user.click(within(notice).getByRole('button', { name: /dismiss selection notice/i }));

    expect(screen.queryByTestId('pruned-selection-notice')).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: /filter schema changes/i })).toHaveFocus();
  });

  it('announces filtered schema change counts, empty state, clear filters, and combined pruned-selection feedback', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    const announcer = screen.getByTestId('live-announcer');
    expect(announcer.textContent).not.toMatch(/schema changes match|showing \d+ of \d+ schema/i);

    // Selecting all rows then filtering by severity merges result count and pruned-selection notice.
    await user.click(screen.getByLabelText(/select all schema changes/i));
    await user.selectOptions(screen.getByLabelText(/filter by severity/i), 'non_breaking');
    expect(announcer).toHaveTextContent(
      /showing 2 of 4 schema changes\. cleared 2 hidden selections after updating filters\./i,
    );

    // Typing a zero-match search announces the empty state after debounce.
    const searchInput = screen.getByRole('searchbox', { name: /filter schema changes/i });
    await user.type(searchInput, 'no_matching_column');
    await waitFor(() => {
      expect(announcer).toHaveTextContent('No schema changes match the current filters.');
    });

    // Clicking Clear Filters immediately announces the restored count.
    await user.click(screen.getAllByRole('button', { name: /clear filters/i })[0]!);
    expect(announcer).toHaveTextContent('Showing 4 of 4 schema changes.');
  });

  it.each([
    { label: 'Enter', key: '{Enter}' },
    { label: 'Space', key: ' ' },
  ])(
    'restores focus to Filter schema changes when toolbar Clear Filters is activated with $label',
    async ({ key }) => {
      const user = userEvent.setup();
      renderAppAs('alex.steward', 'catalog');

      await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
      expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

      const searchInput = screen.getByRole('searchbox', { name: /filter schema changes/i });
      const severitySelect = screen.getByLabelText(/filter by severity/i);
      const announcer = screen.getByTestId('live-announcer');

      await user.selectOptions(severitySelect, 'breaking');
      expect(screen.queryByText('preferred_pronouns')).not.toBeInTheDocument();

      const clearFiltersBtn = screen.getByRole('button', { name: /clear filters/i });
      clearFiltersBtn.focus();
      expect(clearFiltersBtn).toHaveFocus();

      await user.keyboard(key);

      await waitFor(() => {
        expect(searchInput).toHaveFocus();
      });
      expect(severitySelect).toHaveValue('all');
      expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();
      expect(screen.getByText('preferred_pronouns')).toBeInTheDocument();
      expect(announcer).toHaveTextContent('Showing 4 of 4 schema changes.');
    },
  );

  it.each([
    { label: 'Enter', key: '{Enter}' },
    { label: 'Space', key: ' ' },
  ])(
    'restores focus to Filter schema changes when empty-state Clear Filters is activated with $label',
    async ({ key }) => {
      const user = userEvent.setup();
      renderAppAs('alex.steward', 'catalog');

      await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
      expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

      const searchInput = screen.getByRole('searchbox', { name: /filter schema changes/i });
      const announcer = screen.getByTestId('live-announcer');

      await user.type(searchInput, 'no-matching-drift-xyz');
      expect(screen.getByText(/no schema changes match the current filters/i)).toBeInTheDocument();

      const clearButtons = screen.getAllByRole('button', { name: /clear filters/i });
      expect(clearButtons).toHaveLength(2);
      const emptyStateClearBtn = clearButtons[1]!;
      emptyStateClearBtn.focus();
      expect(emptyStateClearBtn).toHaveFocus();

      await user.keyboard(key);

      await waitFor(() => {
        expect(searchInput).toHaveFocus();
      });
      expect(searchInput).toHaveValue('');
      expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();
      expect(screen.getByText('preferred_pronouns')).toBeInTheDocument();
      expect(announcer).toHaveTextContent('Showing 4 of 4 schema changes.');
    },
  );

  it('keeps focus on the active filter dropdown when manually resetting filters to all', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    expect(await screen.findByText('legacy_mrn')).toBeInTheDocument();

    const searchInput = screen.getByRole('searchbox', { name: /filter schema changes/i });
    const severitySelect = screen.getByLabelText(/filter by severity/i);

    await user.selectOptions(severitySelect, 'breaking');
    expect(screen.getByRole('button', { name: /clear filters/i })).toBeInTheDocument();

    severitySelect.focus();
    await user.selectOptions(severitySelect, 'all');

    expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();
    expect(severitySelect).toHaveFocus();
    expect(searchInput).not.toHaveFocus();
  });

  it('preserves inline triage note across virtualizer unmount and remount without stealing focus, and resets on switch, cancel, or confirm', async () => {
    const changes: SchemaChange[] = Array.from({ length: 100 }, (_, idx) => {
      const padded = String(idx).padStart(3, '0');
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

    const submittedBodies: Array<{ id: string; status: string; note: string | null }> = [];
    server.use(
      http.get(`${API_BASE}/schema-changes`, () => HttpResponse.json(changes)),
      http.post(`${API_BASE}/schema-changes/:id/resolve`, async ({ params, request }) => {
        const body = (await request.json()) as {
          status: 'acknowledged' | 'resolved';
          note: string | null;
        };
        const id = String(params.id);
        submittedBodies.push({ id, status: body.status, note: body.note });
        const target = changes.find((c) => c.id === id)!;
        target.status = body.status;
        target.resolution_note = body.note;
        return HttpResponse.json({ ...target });
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const tableRegion = await screen.findByRole('region', { name: /schema changes table/i });
    expect(await within(tableRegion).findByText('col_000')).toBeInTheDocument();

    // Open inline Acknowledge form on row 0: note input should receive initial focus.
    const row0 = within(tableRegion).getByText('col_000').closest('tr')!;
    await user.click(within(row0).getByRole('button', { name: /^acknowledge for /i }));
    const row0NoteInput = within(row0).getByLabelText(/acknowledgement note for col_000/i);
    expect(row0NoteInput).toHaveFocus();
    await user.type(row0NoteInput, 'Waiting on DBA verification');
    expect(row0NoteInput).toHaveValue('Waiting on DBA verification');

    // Scroll past the overscan window so row 0 unmounts.
    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 4000,
    });
    fireEvent.scroll(tableRegion);
    expect(within(tableRegion).queryByText('col_000')).not.toBeInTheDocument();

    // Move keyboard focus elsewhere before scrolling back.
    const searchInput = screen.getByRole('searchbox', { name: /filter schema changes/i });
    searchInput.focus();
    expect(searchInput).toHaveFocus();

    // Scroll back to top: row 0 remounts with draft note intact and does NOT steal focus.
    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    fireEvent.scroll(tableRegion);
    const remountedRow0 = within(tableRegion).getByText('col_000').closest('tr')!;
    const remountedNoteInput = within(remountedRow0).getByLabelText(
      /acknowledgement note for col_000/i,
    );
    expect(remountedNoteInput).toHaveValue('Waiting on DBA verification');
    expect(searchInput).toHaveFocus();
    expect(remountedNoteInput).not.toHaveFocus();

    // Switching to another row resets the draft note and re-arms initial focus.
    const row1 = within(tableRegion).getByText('col_001').closest('tr')!;
    await user.click(within(row1).getByRole('button', { name: /^mark resolved for /i }));
    const row1NoteInput = within(row1).getByLabelText(/resolution note for col_001/i);
    expect(row1NoteInput).toHaveValue('');
    expect(row1NoteInput).toHaveFocus();

    // Cancel clears the draft note so reopening starts empty and focused.
    await user.type(row1NoteInput, 'Draft to discard');
    await user.click(within(row1).getByRole('button', { name: /^cancel$/i }));
    await user.click(within(row1).getByRole('button', { name: /^mark resolved for /i }));
    const reopenedRow1Input = within(row1).getByLabelText(/resolution note for col_001/i);
    expect(reopenedRow1Input).toHaveValue('');
    expect(reopenedRow1Input).toHaveFocus();

    // Confirming after an unmount/remount submits the persisted draft note and clears it for future forms.
    await user.type(reopenedRow1Input, 'Confirmed after scroll');
    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 4000,
    });
    fireEvent.scroll(tableRegion);
    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    fireEvent.scroll(tableRegion);

    const remountedRow1 = within(tableRegion).getByText('col_001').closest('tr')!;
    await user.click(within(remountedRow1).getByRole('button', { name: /^confirm$/i }));
    await waitFor(() => {
      expect(submittedBodies).toEqual([
        { id: 'chg-001', status: 'resolved', note: 'Confirmed after scroll' },
      ]);
    });

    const freshRow0 = within(tableRegion).getByText('col_000').closest('tr')!;
    await user.click(within(freshRow0).getByRole('button', { name: /^acknowledge for /i }));
    const freshRow0Input = within(freshRow0).getByLabelText(/acknowledgement note for col_000/i);
    expect(freshRow0Input).toHaveValue('');
    expect(freshRow0Input).toHaveFocus();
  });

  it('keeps inline triage draft note intact after a failed resolve request across virtualizer unmount and remount', async () => {
    const changes: SchemaChange[] = Array.from({ length: 100 }, (_, idx) => {
      const padded = String(idx).padStart(3, '0');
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

    let attempts = 0;
    const submittedNotes: Array<string | null> = [];
    server.use(
      http.get(`${API_BASE}/schema-changes`, () => HttpResponse.json(changes)),
      http.post(`${API_BASE}/schema-changes/:id/resolve`, async ({ params, request }) => {
        attempts += 1;
        const body = (await request.json()) as {
          status: 'acknowledged' | 'resolved';
          note: string | null;
        };
        if (attempts === 1) {
          return HttpResponse.json(
            { error: { code: 'internal', message: 'Temporary database lock' } },
            { status: 500 },
          );
        }
        submittedNotes.push(body.note);
        const target = changes.find((c) => c.id === String(params.id))!;
        target.status = body.status;
        target.resolution_note = body.note;
        return HttpResponse.json({ ...target });
      }),
    );

    const user = userEvent.setup();
    renderAppAs('alex.steward', 'catalog');

    await user.click(await screen.findByRole('tab', { name: /schema changes/i }));
    const tableRegion = await screen.findByRole('region', { name: /schema changes table/i });
    expect(await within(tableRegion).findByText('col_000')).toBeInTheDocument();

    const row0 = within(tableRegion).getByText('col_000').closest('tr')!;
    await user.click(within(row0).getByRole('button', { name: /^acknowledge for /i }));
    const row0NoteInput = within(row0).getByLabelText(/acknowledgement note for col_000/i);
    await user.type(row0NoteInput, 'Retry me after 500');
    await user.click(within(row0).getByRole('button', { name: /^confirm$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/temporary database lock/i);
    expect(row0NoteInput).toHaveValue('Retry me after 500');

    // Scroll away and back: failed draft note remains intact for editing and retry.
    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 4000,
    });
    fireEvent.scroll(tableRegion);
    expect(within(tableRegion).queryByText('col_000')).not.toBeInTheDocument();

    Object.defineProperty(tableRegion, 'scrollTop', {
      configurable: true,
      writable: true,
      value: 0,
    });
    fireEvent.scroll(tableRegion);

    const remountedRow0 = within(tableRegion).getByText('col_000').closest('tr')!;
    const remountedInput = within(remountedRow0).getByLabelText(
      /acknowledgement note for col_000/i,
    );
    expect(remountedInput).toHaveValue('Retry me after 500');

    await user.type(remountedInput, ' (retried)');
    await user.click(within(remountedRow0).getByRole('button', { name: /^confirm$/i }));

    await waitFor(() => {
      expect(submittedNotes).toEqual(['Retry me after 500 (retried)']);
    });
  });

  it('keeps the open Apply Drift drawer mounted on its policy snapshot with overrides intact when policiesQuery fails in the background, restores focus on close, and never phantom-reopens on recovery', async () => {
    let failPolicies = false;
    server.use(
      http.get(`${API_BASE}/policies`, () => {
        if (failPolicies) {
          return HttpResponse.json(
            { error: { code: 'service_unavailable', message: 'Policies service unavailable' } },
            { status: 503 },
          );
        }
        return undefined;
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const session = issueMockSession('alex.steward');
    const user = userEvent.setup();

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <LiveAnnouncerProvider>
            <SchemaChangesPanel connectionId={CONN_CLINICAL} snapshotId={SNAP_CLINICAL_DIFF} />
          </LiveAnnouncerProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const pronounsRow = (await screen.findByText('preferred_pronouns')).closest('tr');
    expect(pronounsRow).not.toBeNull();
    const rowApplyBtn = within(pronounsRow!).getByRole('button', { name: /^apply to draft for /i });
    await waitFor(() => {
      expect(rowApplyBtn).toBeEnabled();
    });

    await user.click(rowApplyBtn);
    const dialog = await screen.findByRole('dialog', { name: /apply drift to draft policy/i });
    const pronounsSelect = await within(dialog).findByLabelText<HTMLSelectElement>(
      /^default transform for dbo\.patients\.preferred_pronouns$/i,
    );
    await user.selectOptions(pronounsSelect, 'redact');
    expect(pronounsSelect).toHaveValue('redact');
    const initialSnapshotWarning = within(dialog).getByTestId(
      'apply-drift-policies-snapshot-warning',
    );
    expect(initialSnapshotWarning).toHaveAttribute('role', 'status');
    expect(initialSnapshotWarning).toBeEmptyDOMElement();

    // Background policy refresh fails while the drawer is open.
    failPolicies = true;
    await queryClient.invalidateQueries({ queryKey: ['policies'] });

    // Drawer remains mounted on its snapshot, preserves operator overrides, and warns about refresh failure.
    const snapshotWarning = await within(dialog).findByTestId(
      'apply-drift-policies-snapshot-warning',
    );
    expect(snapshotWarning).toHaveTextContent(/policy list refresh failed/i);
    expect(
      within(dialog).getByLabelText<HTMLSelectElement>(
        /^default transform for dbo\.patients\.preferred_pronouns$/i,
      ),
    ).toHaveValue('redact');

    // Closing the drawer clears applyDrawerState and restores focus to the triggering Apply button.
    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /apply drift to draft policy/i }),
      ).not.toBeInTheDocument();
    });
    expect(rowApplyBtn).toHaveFocus();

    // Subsequent policy query recovery must NOT reopen the closed drawer.
    failPolicies = false;
    await queryClient.invalidateQueries({ queryKey: ['policies'] });
    await waitFor(() => {
      expect(screen.queryByTestId('policies-load-error-banner')).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole('dialog', { name: /apply drift to draft policy/i }),
    ).not.toBeInTheDocument();
  });

  it('exposes table-and-column-scoped accessible names on Apply to Draft, Open in Policy, Acknowledge, and Mark Resolved row buttons', async () => {
    server.use(
      http.get(`${API_BASE}/schema-changes`, () =>
        HttpResponse.json([
          {
            id: 'chg-col-scoped',
            connection_id: CONN_CLINICAL,
            snapshot_id: SNAP_CLINICAL_DIFF,
            previous_snapshot_id: 'snap-prev',
            schema_name: 'public',
            table_name: 'customers',
            column_name: 'email',
            change_kind: 'column_added',
            severity: 'breaking',
            old_type: null,
            new_type: 'text',
            old_nullable: null,
            new_nullable: false,
            status: 'unresolved',
            resolution_note: null,
            resolved_by: null,
            resolved_at: null,
            detected_at: '2026-04-02T10:00:00Z',
            affected_policies: [
              {
                policy_id: 'pol-clinical-1',
                policy_name: 'Lower-Env Clinical De-ID',
                policy_version: 3,
              },
            ],
          },
          {
            id: 'chg-table-scoped',
            connection_id: CONN_CLINICAL,
            snapshot_id: SNAP_CLINICAL_DIFF,
            previous_snapshot_id: 'snap-prev',
            schema_name: 'public',
            table_name: 'audit_events',
            column_name: null,
            change_kind: 'table_added',
            severity: 'non_breaking',
            old_type: null,
            new_type: null,
            old_nullable: null,
            new_nullable: null,
            status: 'unresolved',
            resolution_note: null,
            resolved_by: null,
            resolved_at: null,
            detected_at: '2026-04-02T10:00:00Z',
            affected_policies: [
              {
                policy_id: 'pol-clinical-1',
                policy_name: 'Lower-Env Clinical De-ID',
                policy_version: 3,
              },
            ],
          },
        ]),
      ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const session = issueMockSession('alex.steward');

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={session}>
          <LiveAnnouncerProvider>
            <SchemaChangesPanel
              connectionId={CONN_CLINICAL}
              snapshotId={SNAP_CLINICAL_DIFF}
              onOpenPolicy={() => {}}
            />
          </LiveAnnouncerProvider>
        </SessionProvider>
      </QueryClientProvider>,
    );

    const colSubject = 'public.customers.email';
    expect(
      await screen.findByRole('button', { name: `Apply to Draft for ${colSubject}` }),
    ).toHaveTextContent('Apply to Draft');
    expect(
      screen.getByRole('button', { name: `Open in Policy for ${colSubject}` }),
    ).toHaveTextContent('Open in Policy');
    expect(screen.getByRole('button', { name: `Acknowledge for ${colSubject}` })).toHaveTextContent(
      'Acknowledge',
    );
    expect(
      screen.getByRole('button', { name: `Mark Resolved for ${colSubject}` }),
    ).toHaveTextContent('Mark Resolved');

    const tableSubject = 'public.audit_events';
    expect(
      screen.getByRole('button', { name: `Apply to Draft for ${tableSubject}` }),
    ).toHaveTextContent('Apply to Draft');
    expect(
      screen.getByRole('button', { name: `Open in Policy for ${tableSubject}` }),
    ).toHaveTextContent('Open in Policy');
    expect(
      screen.getByRole('button', { name: `Acknowledge for ${tableSubject}` }),
    ).toHaveTextContent('Acknowledge');
    expect(
      screen.getByRole('button', { name: `Mark Resolved for ${tableSubject}` }),
    ).toHaveTextContent('Mark Resolved');
  });
});
