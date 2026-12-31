import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  TransformPresetOccurrence,
  TransformPresetRecord,
  TransformPresetUsage,
} from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';
import { TransformPresetsScreen } from './TransformPresetsScreen';

describe('TransformPresetsScreen', () => {
  it('shows permission gate notice for users lacking catalog:read', async () => {
    const baseSession = issueMockSession('pat.viewer');
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <LiveAnnouncerProvider>
          <SessionProvider
            initialSession={{
              ...baseSession,
              user: { ...baseSession.user, permissions: ['audit:read'] },
            }}
          >
            <TransformPresetsScreen />
          </SessionProvider>
        </LiveAnnouncerProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole('heading', {
        name: /transform presets access requires catalog:read/i,
      }),
    ).toBeInTheDocument();
  });

  it('lists presets with baseline/override counts, filters catalog, and opens occurrences in Policy Editor', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');

    // Custom preset seeded in mocks has 2 baseline matches + 1 override
    const presetButton = await screen.findByRole('button', { name: /Clinical Patient Token/i });
    expect(presetButton).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Transform presets catalog' })).toBeInTheDocument();

    // Filter by source = Custom
    const sourceSelect = screen.getByLabelText(/filter by source/i);
    await user.selectOptions(sourceSelect, 'custom');
    expect(screen.queryByRole('button', { name: /ZIP3 Safe Harbor/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Clinical Patient Token/i })).toBeInTheDocument();

    // Select Clinical Patient Token and inspect usage audit
    await user.click(screen.getByRole('button', { name: /Clinical Patient Token/i }));

    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    expect(within(inspector).getByText(/Baseline matches \(2\)/i)).toBeInTheDocument();
    expect(within(inspector).getByText(/Overrides \(1\)/i)).toBeInTheDocument();
    expect(within(inspector).getByText(/Custom params/i)).toBeInTheDocument();

    // Click Open link on an occurrence -> navigates to Policy Editor
    const openLinks = within(inspector).getAllByRole('link', { name: /open/i });
    expect(openLinks.length).toBeGreaterThan(0);
    await user.click(openLinks[0]!);
    expect(window.location.pathname).toBe('/policies');
    expect(window.location.search).toContain('policyId=');
  });

  it('creates, edits, propagates to policy drafts, and deletes a custom preset with usage warning', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');

    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    // 1. Create a new custom preset
    await user.click(screen.getByRole('button', { name: /new preset/i }));
    const createDialog = await screen.findByRole('dialog');
    await user.type(within(createDialog).getByLabelText(/preset name/i), 'Phone Mask Last 4');
    await user.type(
      within(createDialog).getByLabelText(/description/i),
      'Keep last 4 digits of phone numbers',
    );
    await user.selectOptions(within(createDialog).getByLabelText(/transform action/i), 'redact');
    await user.click(within(createDialog).getByRole('button', { name: /create preset/i }));

    expect(await screen.findByRole('button', { name: /Phone Mask Last 4/i })).toBeInTheDocument();

    // 2. Edit Clinical Patient Token and propagate to policy drafts
    await user.click(screen.getByRole('button', { name: /Clinical Patient Token/i }));
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));

    const editDialog = await screen.findByRole('dialog');
    await user.clear(within(editDialog).getByLabelText(/description/i));
    await user.type(
      within(editDialog).getByLabelText(/description/i),
      'Updated deterministic patient tokenization',
    );
    // Toggle format preserving so config changes and baseline columns are eligible for propagation
    const fpeCheckbox = within(editDialog).getByRole('checkbox');
    await user.click(fpeCheckbox);
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Propagate baseline-only (leaving includeOverrides unchecked)
    const propagateBtn = within(inspector).getByRole('button', {
      name: /propagate to \d+ policy draft/i,
    });
    await user.click(propagateBtn);

    expect(
      await within(inspector).findByText(/propagated to \d+ policy draft/i),
    ).toBeInTheDocument();

    // 3. Delete Clinical Patient Token -> verify warning with occurrence count & snapshot preservation
    await user.click(within(inspector).getByRole('button', { name: /^delete$/i }));
    const deleteDialog = await screen.findByRole('dialog');
    expect(
      within(deleteDialog).getByText(/keep their snapshotted transform configuration intact/i),
    ).toBeInTheDocument();
    await user.click(within(deleteDialog).getByRole('button', { name: /delete preset/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /Clinical Patient Token/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('imports JSON bundles with skip/rename conflict handling and rejects raw key material', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');

    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    await user.click(screen.getByRole('button', { name: /import json/i }));
    const importDialog = await screen.findByRole('dialog');
    const textarea = within(importDialog).getByLabelText(/preset bundle json/i);

    // Reject raw key material on client validation
    fireEvent.change(textarea, {
      target: {
        value: JSON.stringify({
          schema_version: 1,
          presets: [
            {
              name: 'Bad Secret Preset',
              action: 'tokenize',
              key_material: 'super-secret-bytes',
            },
          ],
        }),
      },
    });
    expect(
      within(importDialog).getByText(/contains forbidden raw secret field/i),
    ).toBeInTheDocument();
    expect(within(importDialog).getByRole('button', { name: /import presets/i })).toBeDisabled();

    // Import bundle with one colliding name ("Member Email HMAC") and one new preset, using rename mode
    fireEvent.change(textarea, {
      target: {
        value: JSON.stringify({
          schema_version: 1,
          presets: [
            {
              name: 'Member Email HMAC',
              description: 'Colliding preset',
              action: 'tokenize',
              key_name: 'member-token-key',
              transform_params: { format_preserving: false },
            },
            {
              name: 'Imported Zip Generalizer',
              description: 'Year/ZIP3 import test',
              action: 'generalize',
              transform_params: { mode: 'zip3_safe_harbor' },
            },
          ],
        }),
      },
    });
    expect(within(importDialog).getByText(/1 name collision/i)).toBeInTheDocument();

    await user.selectOptions(within(importDialog).getByLabelText(/on name collision/i), 'rename');
    await user.click(within(importDialog).getByRole('button', { name: /import presets/i }));

    expect(
      await within(importDialog).findByText(/1 created · 1 renamed · 0 skipped · 0 failed/i),
    ).toBeInTheDocument();
    await user.click(within(importDialog).getByRole('button', { name: /^close$/i }));

    expect(
      await screen.findByRole('button', { name: /Imported Zip Generalizer/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Member Email HMAC \(2\)/i })).toBeInTheDocument();
  });

  it('uses opaque slotted ModalDialog surfaces, ScrollableRegion bodies, and accessible contrast', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');

    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    // Zero-override cells use text-slate-600 instead of low-contrast text-slate-400
    const zeroCells = screen.getAllByText('0');
    expect(zeroCells.length).toBeGreaterThan(0);
    for (const cell of zeroCells) {
      if (cell.tagName === 'SPAN') {
        expect(cell).toHaveClass('text-slate-600');
        expect(cell).not.toHaveClass('text-slate-400');
      }
    }

    // Create modal: opaque bg-white surface, ScrollableRegion body, slate-600 close icon
    await user.click(screen.getByRole('button', { name: /new preset/i }));
    const createDialog = await screen.findByRole('dialog');
    expect(createDialog).toHaveClass('bg-white');
    const createRegion = within(createDialog).getByRole('region');
    expect(createRegion).toHaveAttribute('tabindex', '0');
    const closeEditorBtn = within(createDialog).getByRole('button', {
      name: /close preset editor/i,
    });
    expect(closeEditorBtn).toHaveClass('text-slate-600');
    expect(closeEditorBtn).not.toHaveClass('text-slate-400');

    // Empty submit binds aria-invalid, aria-describedby, and focuses Preset name
    await user.click(within(createDialog).getByRole('button', { name: /create preset/i }));
    const nameInput = within(createDialog).getByLabelText(/preset name/i);
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    const nameDescribedBy = nameInput.getAttribute('aria-describedby');
    expect(nameDescribedBy).toBeTruthy();
    expect(document.getElementById(nameDescribedBy!)).toHaveTextContent(/preset name is required/i);
    expect(nameInput).toHaveFocus();

    await user.click(closeEditorBtn);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Import modal: opaque bg-white surface, ScrollableRegion body, hidden non-tabbable file input,
    // FieldError binding, focus on invalid submit, and polite status preview
    await user.click(screen.getByRole('button', { name: /import json/i }));
    const importDialog = await screen.findByRole('dialog');
    expect(importDialog).toHaveClass('bg-white');
    const importRegion = within(importDialog).getByRole('region');
    expect(importRegion).toHaveAttribute('tabindex', '0');
    const closeImportBtn = within(importDialog).getByRole('button', {
      name: /close import dialog/i,
    });
    expect(closeImportBtn).toHaveClass('text-slate-600');
    expect(closeImportBtn).not.toHaveClass('text-slate-400');

    const fileInput = importDialog.querySelector('input[type="file"]');
    expect(fileInput).not.toBeNull();
    expect(fileInput).toHaveAttribute('tabindex', '-1');
    expect(fileInput).toHaveAttribute('aria-hidden', 'true');

    const textarea = within(importDialog).getByLabelText(/preset bundle json/i);
    fireEvent.change(textarea, { target: { value: '{not valid json' } });
    expect(textarea).toHaveAttribute('aria-invalid', 'true');
    const textareaDescribedBy = textarea.getAttribute('aria-describedby');
    expect(textareaDescribedBy).toBeTruthy();
    expect(document.getElementById(textareaDescribedBy!)).toHaveTextContent(/invalid json/i);

    // Programmatic form submit on invalid JSON focuses the textarea
    const importForm = importDialog.querySelector('form');
    expect(importForm).not.toBeNull();
    fireEvent.submit(importForm!);
    expect(textarea).toHaveFocus();

    // Valid JSON shows preview summary with role="status" and aria-live="polite"
    fireEvent.change(textarea, {
      target: {
        value: JSON.stringify({
          schema_version: 1,
          presets: [{ name: 'Preview Test Preset', action: 'redact' }],
        }),
      },
    });
    expect(textarea).not.toHaveAttribute('aria-invalid', 'true');
    const previewStatus = within(importDialog)
      .getByText(/detected/i)
      .closest('[role="status"]');
    expect(previewStatus).not.toBeNull();
    expect(previewStatus).toHaveAttribute('aria-live', 'polite');

    await user.click(closeImportBtn);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  it('restores focus on export dismiss, clear filters, and delete, and announces filtered counts', async () => {
    const user = userEvent.setup();
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      renderAppAs('alex.steward', 'presets');
      await screen.findByRole('button', { name: /Clinical Patient Token/i });

      // 1. Export JSON -> dismiss banner restores focus to Export JSON button
      const exportBtn = screen.getByRole('button', { name: /export json/i });
      await user.click(exportBtn);
      const dismissBtn = await screen.findByRole('button', { name: /dismiss export notice/i });
      dismissBtn.focus();
      await user.click(dismissBtn);
      await waitFor(() => {
        expect(
          screen.queryByRole('button', { name: /dismiss export notice/i }),
        ).not.toBeInTheDocument();
      });
      expect(exportBtn).toHaveFocus();

      // 2. Search filter -> announces filtered count and Clear filters restores focus to search input
      const searchInput = screen.getByLabelText(/search presets/i);
      await user.click(searchInput);
      await user.paste('zzzz-no-match');

      const clearFiltersBtn = await screen.findByRole('button', { name: /clear filters/i });
      await waitFor(() => {
        expect(screen.getByTestId('live-announcer').textContent).toMatch(
          /showing 0 of \d+ presets\./i,
        );
      });

      clearFiltersBtn.focus();
      await user.click(clearFiltersBtn);
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: /clear filters/i })).not.toBeInTheDocument();
      });
      expect(searchInput).toHaveFocus();

      // 3. Delete custom preset -> opaque delete dialog & focus restored to search input when Delete unmounts
      await user.click(screen.getByRole('button', { name: /Clinical Patient Token/i }));
      const inspector = screen.getByRole('complementary', {
        name: /preset details and usage audit/i,
      });
      const deleteBtn = within(inspector).getByRole('button', { name: /^delete$/i });
      await user.click(deleteBtn);
      const deleteDialog = await screen.findByRole('dialog');
      expect(deleteDialog).toHaveClass('bg-white');

      await user.click(within(deleteDialog).getByRole('button', { name: /delete preset/i }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(searchInput).toHaveFocus();
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
    }
  });

  it('preserves key_name on consistent presets and strips it when consistent is disabled', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'presets');

    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    // Create a consistent character_scramble preset with a logical key
    await user.click(screen.getByRole('button', { name: /new preset/i }));
    const createDialog = await screen.findByRole('dialog');
    await user.type(within(createDialog).getByLabelText(/preset name/i), 'Account Scramble Keyed');
    await user.selectOptions(
      within(createDialog).getByLabelText(/transform action/i),
      'character_scramble',
    );
    expect(within(createDialog).queryByLabelText(/logical key name/i)).not.toBeInTheDocument();

    const consistentCheckbox = within(createDialog).getByRole('checkbox', {
      name: /consistent/i,
    });
    await user.click(consistentCheckbox);

    const keySelect = await within(createDialog).findByLabelText(/logical key name/i);
    expect(
      within(createDialog).getByText(/preserved when consistent mode is enabled/i),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        within(keySelect).getByRole('option', { name: /patient-token-key/i }),
      ).toBeInTheDocument();
    });
    await user.selectOptions(keySelect, 'patient-token-key');
    await user.click(within(createDialog).getByRole('button', { name: /create preset/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    expect(within(inspector).getByText('patient-token-key')).toBeInTheDocument();

    // Re-open Edit modal, change description, and save -> key_name must be preserved
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));
    const editDialog = await screen.findByRole('dialog');
    expect(within(editDialog).getByLabelText(/logical key name/i)).toHaveValue('patient-token-key');
    await user.type(
      within(editDialog).getByLabelText(/description/i),
      'Deterministic account mask',
    );
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(within(inspector).getByText('patient-token-key')).toBeInTheDocument();

    // Unchecking consistent hides key field and strips key_name on save
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));
    const editDialog2 = await screen.findByRole('dialog');
    await user.click(within(editDialog2).getByRole('checkbox', { name: /consistent/i }));
    expect(within(editDialog2).queryByLabelText(/logical key name/i)).not.toBeInTheDocument();
    await user.click(within(editDialog2).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(within(inspector).queryByText('patient-token-key')).not.toBeInTheDocument();
    expect(within(inspector).getByText('None')).toBeInTheDocument();
  });

  it('surfaces keysQueryStatus error and recovers on retry inside preset editor modal', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/keys`, () =>
        HttpResponse.json(
          { code: 'internal', message: 'Key service unavailable' },
          { status: 500 },
        ),
      ),
    );

    renderAppAs('casey.admin', 'presets');
    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    await user.click(screen.getByRole('button', { name: /new preset/i }));
    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByText(/could not load tokenization keys/i),
    ).toBeInTheDocument();

    server.resetHandlers();
    await user.click(within(dialog).getByRole('button', { name: /retry/i }));

    const keySelect = await within(dialog).findByLabelText(/logical key name/i);
    await waitFor(() => {
      expect(
        within(keySelect).getByRole('option', { name: /patient-token-key/i }),
      ).toBeInTheDocument();
    });
  });

  it('seeds required default params for noise, constant, and custom_categorical on action change', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');
    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    const cases: Array<{ name: string; action: string; expectedParamSnippet: RegExp }> = [
      { name: 'Seeded Noise Preset', action: 'noise', expectedParamSnippet: /scale=1/i },
      { name: 'Seeded Constant Preset', action: 'constant', expectedParamSnippet: /value=/i },
      {
        name: 'Seeded Custom Cat Preset',
        action: 'custom_categorical',
        expectedParamSnippet: /values=\[/i,
      },
    ];

    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });

    for (const testCase of cases) {
      await user.click(screen.getByRole('button', { name: /new preset/i }));
      const dialog = await screen.findByRole('dialog');
      await user.type(within(dialog).getByLabelText(/preset name/i), testCase.name);
      await user.selectOptions(within(dialog).getByLabelText(/transform action/i), testCase.action);
      await user.click(within(dialog).getByRole('button', { name: /create preset/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(
        await screen.findByRole('button', { name: new RegExp(testCase.name, 'i') }),
      ).toBeInTheDocument();
      expect(within(inspector).getByText(testCase.expectedParamSnippet)).toBeInTheDocument();
    }
  });

  it('hides composite actions in Create modal, keeps them in catalog filter, and preserves composite rules on metadata edit', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');
    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    // Catalog filter retains composite actions with formatted labels
    const filterActionSelect = screen.getByLabelText(/filter by action/i);
    for (const [value, label] of [
      ['json_mask', 'JSON mask'],
      ['xml_mask', 'XML mask'],
      ['regex_mask', 'Regex mask'],
    ] as const) {
      const option = within(filterActionSelect).getByRole('option', { name: label });
      expect(option).toBeInTheDocument();
      expect(option).toHaveAttribute('value', value);
    }

    // Create modal hides composite actions and displays guidance
    await user.click(screen.getByRole('button', { name: /new preset/i }));
    const createDialog = await screen.findByRole('dialog');
    const modalActionSelect = within(createDialog).getByLabelText(/transform action/i);
    for (const label of ['JSON mask', 'XML mask', 'Regex mask']) {
      expect(
        within(modalActionSelect).queryByRole('option', { name: label }),
      ).not.toBeInTheDocument();
    }
    expect(
      within(createDialog).getByText(
        /leaf transform actions only; edit json, xml, html, csv, regex, algebraic, cross-table sum, template, and paired geo rules in policy editor/i,
      ),
    ).toBeInTheDocument();
    await user.click(within(createDialog).getByRole('button', { name: /cancel/i }));

    // Import an existing composite json_mask preset, then edit its metadata
    await user.click(screen.getByRole('button', { name: /import json/i }));
    const importDialog = await screen.findByRole('dialog');
    fireEvent.change(within(importDialog).getByLabelText(/preset bundle json/i), {
      target: {
        value: JSON.stringify({
          schema_version: 1,
          presets: [
            {
              name: 'Imported JSON Mask Preset',
              description: 'Initial JSON rule',
              action: 'json_mask',
              key_name: null,
              transform_params: {
                path_rules: [{ path: '$.ssn', action: 'redact' }],
                on_parse_error: 'null',
              },
            },
          ],
        }),
      },
    });
    await user.click(within(importDialog).getByRole('button', { name: /import presets/i }));
    expect(await within(importDialog).findByText(/1 created/i)).toBeInTheDocument();
    await user.click(within(importDialog).getByRole('button', { name: /^close$/i }));

    await user.click(await screen.findByRole('button', { name: /Imported JSON Mask Preset/i }));
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));

    const editDialog = await screen.findByRole('dialog');
    const editActionSelect = within(editDialog).getByLabelText(/transform action/i);
    expect(editActionSelect).toBeDisabled();
    expect(editActionSelect).toHaveValue('json_mask');
    expect(
      within(editDialog).getByText(/must be edited in the policy editor drawer/i),
    ).toBeInTheDocument();

    await user.clear(within(editDialog).getByLabelText(/description/i));
    await user.type(within(editDialog).getByLabelText(/description/i), 'Updated JSON metadata');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(within(inspector).getByText('Updated JSON metadata')).toBeInTheDocument();
    expect(within(inspector).getByText(/path_rules=.*"\$\.ssn"/i)).toBeInTheDocument();
  });

  it('shows unavailable placeholders, inspector error, and unverified delete warning with retry when usageQuery fails', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/transform-presets/usage`, () =>
        HttpResponse.json(
          { code: 'internal', message: 'Usage audit backend unavailable' },
          { status: 500 },
        ),
      ),
    );

    renderAppAs('alex.steward', 'presets');

    const presetBtn = await screen.findByRole('button', { name: /Clinical Patient Token/i });
    const row = presetBtn.closest('tr');
    expect(row).not.toBeNull();

    // Catalog table cells render unavailable placeholders instead of 0
    await waitFor(() => {
      expect(within(row!).getAllByLabelText(/usage unavailable/i)).toHaveLength(2);
    });

    // Inspector shows unavailable warning with retry instead of zero-match empty lists
    await user.click(presetBtn);
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    expect(await within(inspector).findByText(/usage audit unavailable/i)).toBeInTheDocument();
    expect(within(inspector).queryByText(/baseline matches \(0\)/i)).not.toBeInTheDocument();

    // Delete modal warns that policy usage is unverified and provides Retry
    await user.click(within(inspector).getByRole('button', { name: /^delete$/i }));
    const deleteDialog = await screen.findByRole('dialog');
    expect(
      within(deleteDialog).getByText(/policy usage is unverified because the usage audit failed/i),
    ).toBeInTheDocument();
    expect(
      within(deleteDialog).queryByText(/not currently referenced by any active policy/i),
    ).not.toBeInTheDocument();

    // Retrying usage audit from inside the Delete modal loads real counts
    server.resetHandlers();
    await user.click(within(deleteDialog).getByRole('button', { name: /retry/i }));
    expect(
      await within(deleteDialog).findByText(/this preset is currently referenced by/i),
    ).toBeInTheDocument();
  });

  it('surfaces legacy consistent_with warning in detail panel and edit modal and strips it on save', async () => {
    const user = userEvent.setup();
    let legacyPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000994',
      name: 'Legacy Clinical Shift',
      description: 'Older custom preset with consistent_with',
      action: 'date_shift',
      key_name: null,
      transform_params: { max_days: 60, consistent_with: 'account_id' },
      built_in: false,
      created_by: 'u-steward',
      updated_by: 'u-steward',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    const capturedPatchBodies: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([legacyPreset])),
      http.get(`${API_BASE}/transform-presets/usage`, () => HttpResponse.json([])),
      http.patch(`${API_BASE}/transform-presets/:id`, async ({ request }) => {
        const patchBody = (await request.json()) as Record<string, unknown>;
        capturedPatchBodies.push(patchBody);
        legacyPreset = {
          ...legacyPreset,
          name: (patchBody.name as string | undefined) ?? legacyPreset.name,
          description: (patchBody.description as string | undefined) ?? legacyPreset.description,
          transform_params:
            (patchBody.transform_params as TransformPresetRecord['transform_params']) ?? null,
          updated_at: '2026-01-02T00:00:00Z',
        };
        return HttpResponse.json(legacyPreset);
      }),
    );

    renderAppAs('alex.steward', 'presets');

    // Detail panel surfaces legacy warning naming account_id.
    const detailBanner = await screen.findByTestId('legacy-preset-consistent-with-banner');
    expect(detailBanner).toHaveTextContent(/account_id/i);
    expect(detailBanner).toHaveTextContent(/removed when you edit and save/i);

    // Edit modal surfaces warning naming account_id and strips it when saved.
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));
    const editDialog = await screen.findByRole('dialog');
    const editWarning = within(editDialog).getByTestId('legacy-preset-edit-warning');
    expect(editWarning).toHaveTextContent(/account_id/i);
    expect(editWarning).toHaveTextContent(/removed automatically when you save/i);

    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(capturedPatchBodies.length).toBeGreaterThan(0);
    });
    const lastPatchBody = capturedPatchBodies.at(-1);
    expect(lastPatchBody).toBeDefined();
    expect(lastPatchBody?.transform_params).toEqual({ max_days: 60 });
    expect(
      (lastPatchBody?.transform_params as Record<string, unknown> | undefined)?.consistent_with,
    ).toBeUndefined();

    await waitFor(() => {
      expect(screen.queryByTestId('legacy-preset-consistent-with-banner')).not.toBeInTheDocument();
    });
  });

  it('requests summary usage on mount, fetches detail only for selected preset, and shows accurate delete modal counts', async () => {
    const user = userEvent.setup();
    const usageRequests: Array<{ includeOccurrences: string | null; presetId: string | null }> = [];
    const onRequestStart = ({ request }: { request: Request }) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/transform-presets/usage')) {
        usageRequests.push({
          includeOccurrences: url.searchParams.get('include_occurrences'),
          presetId: url.searchParams.get('preset_id'),
        });
      }
    };
    server.events.on('request:start', onRequestStart);

    try {
      renderAppAs('alex.steward', 'presets');

      // Wait for catalog table and summary counts to load
      const clinicalButton = await screen.findByRole('button', {
        name: /Clinical Patient Token/i,
      });
      const clinicalRow = clinicalButton.closest('tr');
      expect(clinicalRow).not.toBeNull();
      await waitFor(() => {
        expect(within(clinicalRow!).getByText('2')).toBeInTheDocument();
        expect(within(clinicalRow!).getByText('1')).toBeInTheDocument();
      });

      // Verify initial mount requested summary counts (include_occurrences=false, no preset_id)
      // and never requested unfiltered full occurrences for all presets.
      expect(
        usageRequests.some((r) => r.includeOccurrences === 'false' && r.presetId === null),
      ).toBe(true);
      expect(
        usageRequests.some((r) => r.includeOccurrences !== 'false' && r.presetId === null),
      ).toBe(false);

      const initialDetailCount = usageRequests.filter((r) => r.presetId !== null).length;
      expect(initialDetailCount).toBe(1);

      // Select Clinical Patient Token -> fetches detail for that preset only
      await user.click(clinicalButton);

      const inspector = screen.getByRole('complementary', {
        name: /preset details and usage audit/i,
      });
      await waitFor(() => {
        expect(within(inspector).getByText(/Baseline matches \(2\)/i)).toBeInTheDocument();
        expect(within(inspector).getByText(/Overrides \(1\)/i)).toBeInTheDocument();
      });

      const detailRequests = usageRequests.filter((r) => r.presetId !== null);
      expect(detailRequests.length).toBe(2);
      expect(detailRequests.every((r) => r.includeOccurrences === 'true')).toBe(true);
      expect(new Set(detailRequests.map((r) => r.presetId)).size).toBe(2);

      // Open Delete modal -> shows total occurrences (2 + 1 = 3 columns) from summary counts
      await user.click(within(inspector).getByRole('button', { name: /^delete$/i }));
      const deleteDialog = await screen.findByRole('dialog');
      expect(within(deleteDialog).getByText(/3 columns/i)).toBeInTheDocument();
      expect(within(deleteDialog).getByText(/2 policies/i)).toBeInTheDocument();
    } finally {
      server.events.removeListener('request:start', onRequestStart);
    }
  });

  it('preserves focus with aria-disabled and aria-busy while Export, Create, Propagate, Delete, and Import mutations are pending', async () => {
    const user = userEvent.setup();
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-export');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    let resolveExport!: () => void;
    let exportCalls = 0;
    let resolveCreate!: () => void;
    let createCalls = 0;
    let resolvePropagate!: () => void;
    let propagateCalls = 0;
    let resolveDelete!: () => void;
    let deleteCalls = 0;
    let resolveImport!: () => void;
    let importCalls = 0;

    server.use(
      http.get(`${API_BASE}/transform-presets/export`, async () => {
        exportCalls += 1;
        await new Promise<void>((resolve) => {
          resolveExport = resolve;
        });
        return HttpResponse.json({
          schema_version: 1,
          exported_at: '2026-04-01T00:00:00Z',
          presets: [],
        });
      }),
      http.post(`${API_BASE}/transform-presets`, async () => {
        createCalls += 1;
        await new Promise<void>((resolve) => {
          resolveCreate = resolve;
        });
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000971',
            name: 'Pending Focus Preset',
            description: '',
            action: 'tokenize',
            key_name: null,
            transform_params: { format_preserving: false },
            built_in: false,
            created_by: 'alex.steward',
            updated_by: 'alex.steward',
            created_at: '2026-04-01T00:00:00Z',
            updated_at: '2026-04-01T00:00:00Z',
          },
          { status: 201 },
        );
      }),
      http.post(`${API_BASE}/transform-presets/:id/propagate`, async ({ params }) => {
        propagateCalls += 1;
        await new Promise<void>((resolve) => {
          resolvePropagate = resolve;
        });
        return HttpResponse.json({
          preset_id: String(params.id),
          preset_name: 'Clinical Patient Token',
          drafts_created: 1,
          drafts_updated: 0,
          total_columns_updated: 2,
          policies: [
            {
              policy_id: 'pol-1',
              policy_name: 'Clinical Policy',
              outcome: 'created_draft',
              version: 2,
              version_id: 'ver-2',
              updated_columns: 2,
            },
          ],
        });
      }),
      http.delete(`${API_BASE}/transform-presets/:id`, async ({ params }) => {
        deleteCalls += 1;
        await new Promise<void>((resolve) => {
          resolveDelete = resolve;
        });
        return HttpResponse.json({ id: String(params.id), deleted: true });
      }),
      http.post(`${API_BASE}/transform-presets/import`, async () => {
        importCalls += 1;
        await new Promise<void>((resolve) => {
          resolveImport = resolve;
        });
        return HttpResponse.json({
          created_count: 1,
          renamed_count: 0,
          skipped_count: 0,
          error_count: 0,
          results: [],
        });
      }),
    );

    try {
      renderAppAs('alex.steward', 'presets');
      await screen.findByRole('button', { name: /Clinical Patient Token/i });

      // 1. Export JSON button
      const exportBtn = screen.getByRole('button', { name: /export json/i });
      exportBtn.focus();
      await user.click(exportBtn);
      await waitFor(() => {
        expect(exportBtn).toHaveAttribute('aria-disabled', 'true');
        expect(exportBtn).toHaveAttribute('aria-busy', 'true');
      });
      expect(exportBtn).not.toBeDisabled();
      expect(exportBtn).toHaveTextContent(/exporting…/i);
      expect(document.activeElement).toBe(exportBtn);
      await user.click(exportBtn);
      expect(exportCalls).toBe(1);
      resolveExport();
      await waitFor(() => {
        expect(exportBtn).not.toHaveAttribute('aria-busy');
      });

      // 2. Editor modal submit button
      await user.click(screen.getByRole('button', { name: /new preset/i }));
      const createDialog = await screen.findByRole('dialog');
      const nameInput = within(createDialog).getByLabelText(/preset name/i);
      await user.click(nameInput);
      await user.paste('Pending Focus Preset');
      const createSubmitBtn = within(createDialog).getByRole('button', { name: /create preset/i });
      createSubmitBtn.focus();
      await user.click(createSubmitBtn);
      await waitFor(() => {
        expect(createSubmitBtn).toHaveAttribute('aria-disabled', 'true');
        expect(createSubmitBtn).toHaveAttribute('aria-busy', 'true');
      });
      expect(createSubmitBtn).not.toBeDisabled();
      expect(createSubmitBtn).toHaveTextContent(/saving…/i);
      expect(document.activeElement).toBe(createSubmitBtn);
      const createForm = createDialog.querySelector('form');
      expect(createForm).not.toBeNull();
      fireEvent.submit(createForm!);
      expect(createCalls).toBe(1);
      resolveCreate();
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      // 3. Propagate button
      await user.click(screen.getByRole('button', { name: /Clinical Patient Token/i }));
      const inspector = screen.getByRole('complementary', {
        name: /preset details and usage audit/i,
      });
      const propagateBtn = await within(inspector).findByRole('button', {
        name: /propagate to \d+ policy draft/i,
      });
      propagateBtn.focus();
      await user.click(propagateBtn);
      await waitFor(() => {
        expect(propagateBtn).toHaveAttribute('aria-disabled', 'true');
        expect(propagateBtn).toHaveAttribute('aria-busy', 'true');
      });
      expect(propagateBtn).not.toBeDisabled();
      expect(propagateBtn).toHaveTextContent(/propagating…/i);
      expect(document.activeElement).toBe(propagateBtn);
      await user.click(propagateBtn);
      expect(propagateCalls).toBe(1);
      resolvePropagate();
      await waitFor(() => {
        expect(propagateBtn).not.toHaveAttribute('aria-busy');
      });

      // 4. Delete preset button
      await user.click(within(inspector).getByRole('button', { name: /^delete$/i }));
      const deleteDialog = await screen.findByRole('dialog');
      const deleteSubmitBtn = within(deleteDialog).getByRole('button', { name: /delete preset/i });
      deleteSubmitBtn.focus();
      await user.click(deleteSubmitBtn);
      await waitFor(() => {
        expect(deleteSubmitBtn).toHaveAttribute('aria-disabled', 'true');
        expect(deleteSubmitBtn).toHaveAttribute('aria-busy', 'true');
      });
      expect(deleteSubmitBtn).not.toBeDisabled();
      expect(deleteSubmitBtn).toHaveTextContent(/deleting…/i);
      expect(document.activeElement).toBe(deleteSubmitBtn);
      await user.click(deleteSubmitBtn);
      expect(deleteCalls).toBe(1);
      resolveDelete();
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      // 5. Import presets button
      await user.click(screen.getByRole('button', { name: /import json/i }));
      const importDialog = await screen.findByRole('dialog');
      const textarea = within(importDialog).getByLabelText(/preset bundle json/i);
      fireEvent.change(textarea, {
        target: {
          value: JSON.stringify({
            schema_version: 1,
            presets: [{ name: 'Imported Preset', action: 'redact', description: '' }],
          }),
        },
      });
      const importSubmitBtn = within(importDialog).getByRole('button', { name: /import presets/i });
      importSubmitBtn.focus();
      await user.click(importSubmitBtn);
      await waitFor(() => {
        expect(importSubmitBtn).toHaveAttribute('aria-disabled', 'true');
        expect(importSubmitBtn).toHaveAttribute('aria-busy', 'true');
      });
      expect(importSubmitBtn).not.toBeDisabled();
      expect(importSubmitBtn).toHaveTextContent(/importing…/i);
      expect(document.activeElement).toBe(importSubmitBtn);
      const importForm = importDialog.querySelector('form');
      expect(importForm).not.toBeNull();
      fireEvent.submit(importForm!);
      expect(importCalls).toBe(1);
      resolveImport();
      await waitFor(() => {
        expect(importSubmitBtn).not.toHaveAttribute('aria-busy');
      });
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
    }
  });

  it('uses persistent live regions for edit and propagation status and role="note" for legacy notices', async () => {
    const user = userEvent.setup();

    let propagationCallCount = 0;
    server.use(
      http.post(`${API_BASE}/transform-presets/:id/propagate`, ({ params }) => {
        propagationCallCount += 1;
        if (propagationCallCount === 1) {
          return HttpResponse.json({
            preset_id: String(params.id),
            preset_name: 'Clinical Patient Token',
            drafts_created: 1,
            drafts_updated: 0,
            total_columns_updated: 2,
            policies: [
              {
                policy_id: 'pol-1',
                policy_name: 'Clinical Policy',
                outcome: 'created_draft',
                version: 2,
                version_id: 'ver-2',
                updated_columns: 2,
              },
            ],
          });
        }
        return HttpResponse.json({
          preset_id: String(params.id),
          preset_name: 'Clinical Patient Token',
          drafts_created: 0,
          drafts_updated: 0,
          total_columns_updated: 0,
          policies: [
            {
              policy_id: 'pol-1',
              policy_name: 'Clinical Policy',
              outcome: 'skipped',
              version: null,
              version_id: null,
              updated_columns: 0,
            },
          ],
        });
      }),
    );

    renderAppAs('alex.steward', 'presets');
    await user.click(await screen.findByRole('button', { name: /Clinical Patient Token/i }));

    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });

    // Persistent LiveStatusRegion is mounted in the DOM before editing occurs.
    const persistentEditStatus = within(inspector).getByTestId('recent-edit-propagation-status');
    expect(persistentEditStatus).toHaveAttribute('role', 'status');
    expect(persistentEditStatus).toHaveAttribute('aria-live', 'polite');
    expect(persistentEditStatus).toHaveAttribute('aria-atomic', 'true');
    expect(persistentEditStatus).toHaveTextContent('');

    // Edit and save preset -> populates the same persistent status region node.
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));
    const editDialog = await screen.findByRole('dialog');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(persistentEditStatus).toHaveTextContent(
      /preset updated\. use the propagation bar below to roll this change into policy drafts/i,
    );

    // Propagate with updated drafts -> renders role="region" (not role="status") and announces via live-announcer.
    const propagateBtn = within(inspector).getByRole('button', {
      name: /propagate to \d+ policy draft/i,
    });
    await user.click(propagateBtn);
    const resultsRegion = await within(inspector).findByRole('region', {
      name: 'Propagation results',
    });
    expect(resultsRegion).toHaveTextContent(/propagated to 1 policy draft \(2 columns updated\)/i);
    expect(resultsRegion).not.toHaveAttribute('role', 'status');
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /propagated clinical patient token to 1 policy draft \(2 columns updated\)\./i,
    );

    // Propagate with zero drafts updated -> announces zero-drafts summary via live-announcer.
    await user.click(propagateBtn);
    await waitFor(() => {
      expect(screen.getByTestId('live-announcer')).toHaveTextContent(
        /no policy drafts needed updates for clinical patient token \(all selected columns already match\)\./i,
      );
    });
  });

  it('marks legacy-preset-consistent-with-banner with role="note" instead of role="status"', async () => {
    const legacyPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000972',
      name: 'Legacy Note Role Preset',
      description: 'Legacy preset with table-scoped binding',
      action: 'date_shift',
      key_name: null,
      transform_params: { max_days: 30, consistent_with: 'patient_id' },
      built_in: false,
      created_by: 'alex.steward',
      updated_by: 'alex.steward',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([legacyPreset])),
      http.get(`${API_BASE}/transform-presets/usage`, () => HttpResponse.json([])),
    );

    renderAppAs('alex.steward', 'presets');

    const banner = await screen.findByTestId('legacy-preset-consistent-with-banner');
    expect(banner).toHaveAttribute('role', 'note');
    expect(banner).not.toHaveAttribute('role', 'status');
  });

  it('keeps Policy Usage Audit and Propagation Bar usable when summary usageQuery fails but detail query succeeds', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/transform-presets/usage`, ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get('include_occurrences') === 'false') {
          return HttpResponse.json(
            { code: 'internal', message: 'Summary counts backend unavailable' },
            { status: 500 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'presets');

    const clinicalBtn = await screen.findByRole('button', { name: /Clinical Patient Token/i });
    const row = clinicalBtn.closest('tr');
    expect(row).not.toBeNull();

    // Catalog shows compact summary warning and dash placeholders for counts
    expect(await screen.findByText(/summary counts unavailable/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(within(row!).getAllByLabelText(/usage unavailable/i)).toHaveLength(2);
    });

    // Right-hand Policy Usage Audit and Propagation Bar still render from detail query and allow propagation
    await user.click(clinicalBtn);
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    expect(await within(inspector).findByText(/Baseline matches \(2\)/i)).toBeInTheDocument();
    expect(within(inspector).getByText(/Overrides \(1\)/i)).toBeInTheDocument();
    expect(within(inspector).queryByText(/usage audit unavailable/i)).not.toBeInTheDocument();

    const propagateBtn = within(inspector).getByRole('button', {
      name: /propagate to \d+ policy draft/i,
    });
    expect(propagateBtn).toBeEnabled();
    await user.click(propagateBtn);
    expect(
      await within(inspector).findByText(/no policy drafts needed updates|propagated to \d+/i),
    ).toBeInTheDocument();
  });

  it('shows inline error with retry and hides Propagation Bar when detail query fails while catalog summary counts remain visible', async () => {
    const user = userEvent.setup();
    server.use(
      http.get(`${API_BASE}/transform-presets/usage`, ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get('include_occurrences') === 'true') {
          return HttpResponse.json(
            { code: 'internal', message: 'Detail audit backend unavailable' },
            { status: 500 },
          );
        }
        return undefined;
      }),
    );

    renderAppAs('alex.steward', 'presets');

    const clinicalBtn = await screen.findByRole('button', { name: /Clinical Patient Token/i });
    const row = clinicalBtn.closest('tr');
    expect(row).not.toBeNull();

    // Catalog counts remain visible and no summary warning banner appears
    await waitFor(() => {
      expect(within(row!).getByText('2')).toBeInTheDocument();
      expect(within(row!).getByText('1')).toBeInTheDocument();
    });
    expect(screen.queryByText(/summary counts unavailable/i)).not.toBeInTheDocument();

    // Select preset -> inspector shows targeted retry banner and hides Propagation Bar
    await user.click(clinicalBtn);
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    expect(await within(inspector).findByText(/usage audit unavailable/i)).toBeInTheDocument();
    expect(
      within(inspector).queryByRole('button', { name: /propagate to \d+ policy draft/i }),
    ).not.toBeInTheDocument();

    // Retrying detail query recovers occurrences and Propagation Bar
    server.resetHandlers();
    await user.click(within(inspector).getByRole('button', { name: /retry/i }));
    expect(await within(inspector).findByText(/Baseline matches \(2\)/i)).toBeInTheDocument();
    expect(
      within(inspector).getByRole('button', { name: /propagate to \d+ policy draft/i }),
    ).toBeInTheDocument();
  });

  it('supports viewing, setting, validating, suggesting, and clearing link_group on fake presets in modal', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');

    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    // 1. Create a fake preset with invalid link_group -> blocks submit and focuses Link group input
    await user.click(screen.getByRole('button', { name: /new preset/i }));
    const createDialog = await screen.findByRole('dialog');
    await user.type(within(createDialog).getByLabelText(/preset name/i), 'Patient Identity Fake');
    await user.selectOptions(within(createDialog).getByLabelText(/transform action/i), 'fake');

    const linkGroupInput = within(createDialog).getByLabelText(/link group/i);
    await user.type(linkGroupInput, 'bad group!');
    expect(linkGroupInput).toHaveAttribute('aria-invalid', 'true');
    expect(
      within(createDialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();

    await user.click(within(createDialog).getByRole('button', { name: /create preset/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(linkGroupInput).toHaveFocus();

    // Clear invalid input, enter valid link_group, and save
    await user.click(within(createDialog).getByRole('button', { name: /clear link group/i }));
    expect(linkGroupInput).toHaveValue('');
    expect(linkGroupInput).not.toHaveAttribute('aria-invalid', 'true');

    await user.type(linkGroupInput, 'patient_identity');
    await user.click(within(createDialog).getByRole('button', { name: /create preset/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    expect(within(inspector).getByText(/link_group=patient_identity/i)).toBeInTheDocument();

    // 2. Edit the fake preset -> sees existing value, datalist suggestion, and can clear it
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));
    const editDialog = await screen.findByRole('dialog');
    const editLinkGroupInput = within(editDialog).getByLabelText(/^link group$/i);
    expect(editLinkGroupInput).toHaveValue('patient_identity');

    const datalistId = editLinkGroupInput.getAttribute('list');
    expect(datalistId).toBeTruthy();
    const datalist = document.getElementById(datalistId!);
    expect(datalist).not.toBeNull();
    expect(
      Array.from(datalist!.querySelectorAll('option')).map((opt) => opt.getAttribute('value')),
    ).toContain('patient_identity');

    await user.click(within(editDialog).getByRole('button', { name: /clear link group/i }));
    expect(editLinkGroupInput).toHaveValue('');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(within(inspector).queryByText(/link_group=patient_identity/i)).not.toBeInTheDocument();
  });

  it('displays formatted action labels without raw snake-case keys in modal picker, audit overrides, config card, and catalog', async () => {
    const user = userEvent.setup();
    const customDatePreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000995',
      name: 'Clinical Encounter Shift',
      description: 'Date shift preset with override audit',
      action: 'date_shift',
      key_name: null,
      transform_params: { max_days: 45 },
      built_in: false,
      created_by: 'u-steward',
      updated_by: 'u-steward',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([customDatePreset])),
      http.get(`${API_BASE}/transform-presets/usage`, () =>
        HttpResponse.json([
          {
            preset_id: customDatePreset.id,
            baseline_count: 0,
            override_count: 1,
            affected_policy_count: 1,
            occurrences: [
              {
                policy_id: 'pol-1',
                policy_name: 'Clinical Policy',
                policy_version: 2,
                policy_version_state: 'approved',
                schema: 'ehr',
                table: 'encounters',
                column: 'admit_date',
                is_override: true,
                action: 'custom_categorical',
                key_name: null,
                transform_params: { values: [{ value: 'Q1' }] },
              },
            ],
          },
        ]),
      ),
    );

    renderAppAs('alex.steward', 'presets');

    const presetBtn = await screen.findByRole('button', { name: /Clinical Encounter Shift/i });
    const row = presetBtn.closest('tr');
    expect(row).not.toBeNull();
    expect(within(row!).getByText('Date shift')).toBeInTheDocument();
    expect(within(row!).queryByText('date_shift')).not.toBeInTheDocument();

    // Configuration Card and Policy Usage Audit override row display formatted action labels
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    expect(await within(inspector).findByText('Custom categorical')).toBeInTheDocument();
    expect(within(inspector).queryByText(/custom_categorical/i)).not.toBeInTheDocument();
    expect(within(inspector).getByText('Date shift')).toBeInTheDocument();
    expect(within(inspector).queryByText('date_shift')).not.toBeInTheDocument();

    // Modal action picker displays clean labels without raw snake-case keys
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));
    const editDialog = await screen.findByRole('dialog');
    const actionSelect = within(editDialog).getByLabelText(/transform action/i);
    const optionTexts = Array.from(actionSelect.querySelectorAll('option')).map(
      (opt) => opt.textContent ?? '',
    );
    expect(optionTexts).toContain('Custom categorical');
    expect(optionTexts).toContain('Date shift');
    expect(optionTexts).toContain('Character scramble');
    for (const text of optionTexts) {
      expect(text).not.toContain('_');
    }
  });

  it('virtualizes large preset catalog and usage lists while preserving aria metadata, policy toggling, propagation, and navigation', async () => {
    const user = userEvent.setup();
    const totalPresets = 300;
    const totalBaseline = 1000;
    const totalOverrides = 500;
    const totalPolicies = 200;

    const presets: TransformPresetRecord[] = Array.from({ length: totalPresets }, (_, i) => ({
      id: `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
      name: `Synthetic Preset ${String(i + 1).padStart(3, '0')}`,
      description: `Synthetic description for preset ${i + 1}`,
      action: 'tokenize',
      key_name: 'patient-token-key',
      transform_params: { format_preserving: false },
      built_in: false,
      created_by: 'u-steward',
      updated_by: 'u-steward',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    }));

    const occurrences: TransformPresetOccurrence[] = [];
    for (let i = 0; i < totalBaseline; i += 1) {
      const polIdx = i % totalPolicies;
      occurrences.push({
        policy_id: `pol-${polIdx}`,
        policy_name: `Synthetic Policy ${String(polIdx + 1).padStart(3, '0')}`,
        policy_version: 2,
        policy_version_state: 'approved',
        schema: 'dbo',
        table: `table_${i % 25}`,
        column: `base_col_${i}`,
        is_row_override: false,
        row_rule_when: null,
        is_override: false,
        action: 'tokenize',
        key_name: 'patient-token-key',
        transform_params: { format_preserving: false },
      });
    }
    for (let i = 0; i < totalOverrides; i += 1) {
      const polIdx = i % totalPolicies;
      occurrences.push({
        policy_id: `pol-${polIdx}`,
        policy_name: `Synthetic Policy ${String(polIdx + 1).padStart(3, '0')}`,
        policy_version: 2,
        policy_version_state: 'approved',
        schema: 'dbo',
        table: `table_${i % 25}`,
        column: `ovr_col_${i}`,
        is_row_override: false,
        row_rule_when: null,
        is_override: true,
        action: 'json_mask',
        key_name: null,
        transform_params: {
          path_rules: [{ path: `$.field_${i}`, action: 'redact' }],
          on_parse_error: 'null',
        },
      });
    }

    const targetPreset = presets[1]!;
    const summaryUsage: TransformPresetUsage[] = presets.map((p) => ({
      preset_id: p.id,
      baseline_count: p.id === targetPreset.id ? totalBaseline : 0,
      override_count: p.id === targetPreset.id ? totalOverrides : 0,
      affected_policy_count: p.id === targetPreset.id ? totalPolicies : 0,
      occurrences: [],
    }));
    const detailUsage: TransformPresetUsage = {
      preset_id: targetPreset.id,
      baseline_count: totalBaseline,
      override_count: totalOverrides,
      affected_policy_count: totalPolicies,
      occurrences,
    };

    const capturedPropagateBodies: Array<{ policy_ids: string[]; include_overrides: boolean }> = [];

    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json(presets)),
      http.get(`${API_BASE}/transform-presets/usage`, ({ request }) => {
        const url = new URL(request.url);
        const includeOccurrences = url.searchParams.get('include_occurrences') === 'true';
        const presetId = url.searchParams.get('preset_id');
        if (includeOccurrences && presetId === targetPreset.id) {
          return HttpResponse.json([detailUsage]);
        }
        if (includeOccurrences && presetId) {
          return HttpResponse.json([
            {
              preset_id: presetId,
              baseline_count: 0,
              override_count: 0,
              affected_policy_count: 0,
              occurrences: [],
            },
          ]);
        }
        return HttpResponse.json(summaryUsage);
      }),
      http.post(`${API_BASE}/transform-presets/:id/propagate`, async ({ request }) => {
        const body = (await request.json()) as {
          policy_ids: string[];
          include_overrides: boolean;
        };
        capturedPropagateBodies.push(body);
        return HttpResponse.json({
          preset_id: targetPreset.id,
          preset_name: targetPreset.name,
          drafts_created: body.policy_ids.length,
          drafts_updated: 0,
          total_columns_updated: body.policy_ids.length,
          policies: [
            {
              policy_id: body.policy_ids[0] ?? 'pol-1',
              policy_name: 'Synthetic Policy 002',
              version_id: 'ver-new',
              version: 3,
              outcome: 'created_draft',
              updated_columns: 1,
            },
          ],
        });
      }),
    );

    const { container } = renderAppAs('alex.steward', 'presets');

    // Catalog table is virtualized with accurate aria-rowcount and bounded <tr> nodes
    const secondPresetBtn = await screen.findByRole('button', { name: /Synthetic Preset 002/i });
    const catalogTable = secondPresetBtn.closest('table');
    expect(catalogTable).not.toBeNull();
    expect(catalogTable).toHaveAttribute('aria-rowcount', String(totalPresets + 1));
    const mountedCatalogRows = container.querySelectorAll('tbody tr');
    expect(mountedCatalogRows.length).toBeGreaterThan(0);
    expect(mountedCatalogRows.length).toBeLessThan(40);

    // Select preset with 1,000 baseline + 500 overrides + 200 affected policies
    await user.click(secondPresetBtn);
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    await waitFor(() => {
      expect(within(inspector).getByText(/Baseline matches \(1000\)/i)).toBeInTheDocument();
      expect(within(inspector).getByText(/Overrides \(500\)/i)).toBeInTheDocument();
      expect(within(inspector).getByText(/Target policies \(200 of 200\)/i)).toBeInTheDocument();
    });

    // Verify bounded <li> counts and accurate aria-setsize / aria-posinset across all 3 lists
    const baselineRegion = within(inspector).getByTestId('preset-baseline-occurrences-list');
    const baselineItems = baselineRegion.querySelectorAll('li');
    expect(baselineItems.length).toBeGreaterThan(0);
    expect(baselineItems.length).toBeLessThan(40);
    expect(baselineItems[0]).toHaveAttribute('aria-setsize', String(totalBaseline));
    expect(baselineItems[0]).toHaveAttribute('aria-posinset', '1');

    const overrideRegion = within(inspector).getByTestId('preset-override-occurrences-list');
    const overrideItems = overrideRegion.querySelectorAll('li');
    expect(overrideItems.length).toBeGreaterThan(0);
    expect(overrideItems.length).toBeLessThan(40);
    expect(overrideItems[0]).toHaveAttribute('aria-setsize', String(totalOverrides));
    expect(overrideItems[0]).toHaveAttribute('aria-posinset', '1');

    const policiesRegion = within(inspector).getByTestId('preset-target-policies-list');
    const policyItems = policiesRegion.querySelectorAll('li');
    expect(policyItems.length).toBeGreaterThan(0);
    expect(policyItems.length).toBeLessThan(40);
    expect(policyItems[0]).toHaveAttribute('aria-setsize', String(totalPolicies));
    expect(policyItems[0]).toHaveAttribute('aria-posinset', '1');

    // Toggle first policy checkbox off and propagate the remaining 199 policies
    const firstPolicyCheckbox = within(policiesRegion).getAllByRole('checkbox')[0]!;
    expect(firstPolicyCheckbox).toBeChecked();
    await user.click(firstPolicyCheckbox);
    expect(firstPolicyCheckbox).not.toBeChecked();
    expect(within(inspector).getByText(/Target policies \(199 of 200\)/i)).toBeInTheDocument();

    const propagateBtn = within(inspector).getByRole('button', {
      name: /propagate to 199 policy drafts/i,
    });
    await user.click(propagateBtn);
    await waitFor(() => {
      expect(capturedPropagateBodies).toHaveLength(1);
    });
    expect(capturedPropagateBodies[0]?.policy_ids).toHaveLength(199);
    expect(capturedPropagateBodies[0]?.policy_ids).not.toContain('pol-0');
    expect(
      await within(inspector).findByText(/propagated to 199 policy drafts/i),
    ).toBeInTheDocument();

    // Verify occurrence Open link navigates to Policy Editor
    const firstOpenLink = within(baselineRegion).getAllByRole('link', { name: /open/i })[0]!;
    await user.click(firstOpenLink);
    expect(window.location.pathname).toBe('/policies');
    expect(window.location.search).toContain('policyId=pol-0');
  });

  it('resets Import JSON modal state on close and reopen across all close paths while blocking close during pending import', async () => {
    const user = userEvent.setup();
    let resolvePendingImport!: () => void;
    let importAttempts = 0;

    server.use(
      http.post(`${API_BASE}/transform-presets/import`, async () => {
        importAttempts += 1;
        if (importAttempts === 2) {
          await new Promise<void>((resolve) => {
            resolvePendingImport = resolve;
          });
        }
        return HttpResponse.json({
          created_count: 1,
          renamed_count: 0,
          skipped_count: 0,
          error_count: 0,
          results: [
            {
              index: 0,
              original_name: 'Clean Reopen Preset',
              final_name: 'Clean Reopen Preset',
              status: 'created',
              error: null,
            },
          ],
        });
      }),
    );

    renderAppAs('alex.steward', 'presets');
    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    const samplePayload = JSON.stringify({
      schema_version: 1,
      presets: [{ name: 'Clean Reopen Preset', action: 'redact', description: '' }],
    });

    // 1. Submit an import, verify result stays visible, then close via footer Close button
    await user.click(screen.getByRole('button', { name: /import json/i }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/preset bundle json/i), {
      target: { value: samplePayload },
    });
    await user.selectOptions(within(dialog).getByLabelText(/on name collision/i), 'rename');
    await user.click(within(dialog).getByRole('button', { name: /import presets/i }));

    expect(
      await within(dialog).findByText(/1 created · 0 renamed · 0 skipped · 0 failed/i),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /^close$/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Reopen -> textarea, conflict mode, and previous result are reset
    await user.click(screen.getByRole('button', { name: /import json/i }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText(/preset bundle json/i)).toHaveValue('');
    expect(within(dialog).getByLabelText(/on name collision/i)).toHaveValue('skip');
    expect(within(dialog).queryByText(/import summary:/i)).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /import presets/i })).toBeDisabled();

    // 2. Populate state and close via header close button
    fireEvent.change(within(dialog).getByLabelText(/preset bundle json/i), {
      target: { value: samplePayload },
    });
    await user.selectOptions(within(dialog).getByLabelText(/on name collision/i), 'rename');
    await user.click(within(dialog).getByRole('button', { name: /close import dialog/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /import json/i }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText(/preset bundle json/i)).toHaveValue('');
    expect(within(dialog).getByLabelText(/on name collision/i)).toHaveValue('skip');

    // 3. Populate state and close via Escape (ModalDialog onClose)
    fireEvent.change(within(dialog).getByLabelText(/preset bundle json/i), {
      target: { value: samplePayload },
    });
    await user.selectOptions(within(dialog).getByLabelText(/on name collision/i), 'rename');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /import json/i }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText(/preset bundle json/i)).toHaveValue('');
    expect(within(dialog).getByLabelText(/on name collision/i)).toHaveValue('skip');

    // 4. While import is pending, Escape cannot dismiss or clear the dialog
    fireEvent.change(within(dialog).getByLabelText(/preset bundle json/i), {
      target: { value: samplePayload },
    });
    await user.selectOptions(within(dialog).getByLabelText(/on name collision/i), 'rename');
    await user.click(within(dialog).getByRole('button', { name: /import presets/i }));
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: /importing…/i })).toHaveAttribute(
        'aria-busy',
        'true',
      );
    });

    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/preset bundle json/i)).toHaveValue(samplePayload);
    expect(within(dialog).getByLabelText(/on name collision/i)).toHaveValue('rename');

    resolvePendingImport();
    expect(
      await within(dialog).findByText(/1 created · 0 renamed · 0 skipped · 0 failed/i),
    ).toBeInTheDocument();
  });

  it('surfaces FileReader error and abort failures in the Import JSON modal alert', async () => {
    const user = userEvent.setup();
    let mode: 'error' | 'abort' = 'error';
    const readAsTextSpy = vi.spyOn(FileReader.prototype, 'readAsText').mockImplementation(function (
      this: FileReader,
    ) {
      this.dispatchEvent(new Event(mode));
    });

    try {
      renderAppAs('alex.steward', 'presets');
      await screen.findByRole('button', { name: /Clinical Patient Token/i });

      await user.click(screen.getByRole('button', { name: /import json/i }));
      const dialog = await screen.findByRole('dialog');
      const fileInput = dialog.querySelector('input[type="file"]');
      expect(fileInput).not.toBeNull();

      // Run a successful import first so we can verify failed file reads clear importResult
      fireEvent.change(within(dialog).getByLabelText(/preset bundle json/i), {
        target: {
          value: JSON.stringify({
            schema_version: 1,
            presets: [{ name: 'Pre-Error Preset', action: 'redact', description: '' }],
          }),
        },
      });
      await user.click(within(dialog).getByRole('button', { name: /import presets/i }));
      expect(await within(dialog).findByText(/import summary:/i)).toBeInTheDocument();

      // Trigger FileReader error
      mode = 'error';
      const unreadableFile = new File(['{}'], 'broken.json', { type: 'application/json' });
      fireEvent.change(fileInput!, { target: { files: [unreadableFile] } });

      const errorAlert = await within(dialog).findByRole('alert');
      expect(errorAlert).toHaveTextContent(/could not read the selected file/i);
      expect(within(dialog).queryByText(/import summary:/i)).not.toBeInTheDocument();

      // Trigger FileReader abort
      mode = 'abort';
      const abortedFile = new File(['{}'], 'aborted.json', { type: 'application/json' });
      fireEvent.change(fileInput!, { target: { files: [abortedFile] } });

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        /reading the selected file was cancelled/i,
      );
    } finally {
      readAsTextSpy.mockRestore();
    }
  });

  it('scopes propagation override checkbox count and include_overrides flag to selected policies', async () => {
    const user = userEvent.setup();
    const preset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000988',
      name: 'Scoped Override Preset',
      description: 'Preset with overrides across a subset of policies',
      action: 'tokenize',
      key_name: 'patient-token-key',
      transform_params: { format_preserving: false },
      built_in: false,
      created_by: 'alex.steward',
      updated_by: 'alex.steward',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    const occurrences: TransformPresetOccurrence[] = [
      // Policy A: 1 baseline, 2 overrides
      {
        policy_id: 'pol-a',
        policy_name: 'Policy Alpha',
        policy_version: 1,
        policy_version_state: 'approved',
        schema: 'dbo',
        table: 'patients',
        column: 'mrn',
        is_row_override: false,
        row_rule_when: null,
        is_override: false,
        action: 'tokenize',
        key_name: 'patient-token-key',
        transform_params: { format_preserving: false },
      },
      {
        policy_id: 'pol-a',
        policy_name: 'Policy Alpha',
        policy_version: 1,
        policy_version_state: 'approved',
        schema: 'dbo',
        table: 'patients',
        column: 'ssn',
        is_row_override: false,
        row_rule_when: null,
        is_override: true,
        action: 'redact',
        key_name: null,
        transform_params: null,
      },
      {
        policy_id: 'pol-a',
        policy_name: 'Policy Alpha',
        policy_version: 1,
        policy_version_state: 'approved',
        schema: 'dbo',
        table: 'patients',
        column: 'email',
        is_row_override: false,
        row_rule_when: null,
        is_override: true,
        action: 'redact',
        key_name: null,
        transform_params: null,
      },
      // Policy B: 1 baseline, 1 override
      {
        policy_id: 'pol-b',
        policy_name: 'Policy Beta',
        policy_version: 2,
        policy_version_state: 'approved',
        schema: 'dbo',
        table: 'members',
        column: 'member_id',
        is_row_override: false,
        row_rule_when: null,
        is_override: false,
        action: 'tokenize',
        key_name: 'patient-token-key',
        transform_params: { format_preserving: false },
      },
      {
        policy_id: 'pol-b',
        policy_name: 'Policy Beta',
        policy_version: 2,
        policy_version_state: 'approved',
        schema: 'dbo',
        table: 'members',
        column: 'phone',
        is_row_override: false,
        row_rule_when: null,
        is_override: true,
        action: 'redact',
        key_name: null,
        transform_params: null,
      },
      // Policy C: 1 baseline, 0 overrides
      {
        policy_id: 'pol-c',
        policy_name: 'Policy Gamma',
        policy_version: 1,
        policy_version_state: 'approved',
        schema: 'dbo',
        table: 'claims',
        column: 'claim_ref',
        is_row_override: false,
        row_rule_when: null,
        is_override: false,
        action: 'tokenize',
        key_name: 'patient-token-key',
        transform_params: { format_preserving: false },
      },
    ];

    const capturedBodies: Array<{ policy_ids: string[]; include_overrides: boolean }> = [];

    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([preset])),
      http.get(`${API_BASE}/transform-presets/usage`, () =>
        HttpResponse.json([
          {
            preset_id: preset.id,
            baseline_count: 3,
            override_count: 3,
            affected_policy_count: 3,
            occurrences,
          },
        ]),
      ),
      http.post(`${API_BASE}/transform-presets/:id/propagate`, async ({ request }) => {
        const body = (await request.json()) as {
          policy_ids: string[];
          include_overrides: boolean;
        };
        capturedBodies.push(body);
        return HttpResponse.json({
          preset_id: preset.id,
          preset_name: preset.name,
          drafts_created: 1,
          drafts_updated: 0,
          total_columns_updated: 1,
          policies: [
            {
              policy_id: 'pol-c',
              policy_name: 'Policy Gamma',
              outcome: 'created_draft',
              version: 2,
              version_id: 'ver-c2',
              updated_columns: 1,
            },
          ],
        });
      }),
    );

    renderAppAs('alex.steward', 'presets');
    await screen.findByRole('button', { name: /Scoped Override Preset/i });

    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });

    // Initially all 3 policies selected -> 3 overrides in both Usage Audit and Propagation Bar
    expect(await within(inspector).findByText(/Overrides \(3\)/i)).toBeInTheDocument();
    expect(
      within(inspector).getByRole('checkbox', { name: /include 3 overridden columns/i }),
    ).toBeInTheDocument();

    // Uncheck Policy Alpha (2 overrides) -> Propagation Bar shows 1 override, Usage Audit stays at 3
    await user.click(within(inspector).getByRole('checkbox', { name: /Policy Alpha/i }));
    expect(within(inspector).getByText(/Overrides \(3\)/i)).toBeInTheDocument();
    const overrideCheckbox = within(inspector).getByRole('checkbox', {
      name: /^include 1 overridden column$/i,
    });
    expect(overrideCheckbox).toBeInTheDocument();

    // Check includeOverrides, then uncheck Policy Beta (the last policy with overrides)
    await user.click(overrideCheckbox);
    expect(overrideCheckbox).toBeChecked();
    await user.click(within(inspector).getByRole('checkbox', { name: /Policy Beta/i }));

    // Usage Audit still shows preset-wide Overrides (3), while Propagation Bar hides the checkbox
    expect(within(inspector).getByText(/Overrides \(3\)/i)).toBeInTheDocument();
    expect(
      within(inspector).queryByRole('checkbox', { name: /include \d+ overridden column/i }),
    ).not.toBeInTheDocument();

    // Propagate remaining Policy Gamma -> sends include_overrides: false
    await user.click(
      within(inspector).getByRole('button', { name: /propagate to 1 policy draft/i }),
    );
    await waitFor(() => {
      expect(capturedBodies).toHaveLength(1);
    });
    expect(capturedBodies[0]).toEqual({
      policy_ids: ['pol-c'],
      include_overrides: false,
    });
  });

  it('shows Policy Editor guidance instead of a blank editor for algebraic, cross_table_sum, and template presets and preserves transform_params on save', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');
    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    await user.click(screen.getByRole('button', { name: /import json/i }));
    const importDialog = await screen.findByRole('dialog');
    fireEvent.change(within(importDialog).getByLabelText(/preset bundle json/i), {
      target: {
        value: JSON.stringify({
          schema_version: 1,
          presets: [
            {
              name: 'Imported Algebraic Preset',
              description: 'Initial algebraic',
              action: 'algebraic',
              key_name: null,
              transform_params: {
                expression: 'subtotal + tax',
                algebraic_on_null: 'propagate_null',
                on_divide_by_zero: 'null',
              },
            },
            {
              name: 'Imported Cross Table Sum Preset',
              description: 'Initial sum',
              action: 'cross_table_sum',
              key_name: null,
              transform_params: {
                child_table: 'dbo.transactions',
                child_column: 'amount',
                child_key_columns: ['customer_id'],
                parent_key_columns: ['customer_id'],
                on_empty_group: 'zero',
              },
            },
            {
              name: 'Imported Template Preset',
              description: 'Initial template',
              action: 'template',
              key_name: null,
              transform_params: {
                template: '{{ first_name | upcase }}',
                preserve_nulls: true,
                on_null_reference: 'empty',
              },
            },
          ],
        }),
      },
    });
    await user.click(within(importDialog).getByRole('button', { name: /import presets/i }));
    expect(await within(importDialog).findByText(/3 created/i)).toBeInTheDocument();
    await user.click(within(importDialog).getByRole('button', { name: /^close$/i }));

    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });

    for (const item of [
      {
        name: 'Imported Algebraic Preset',
        action: 'algebraic',
        nextDesc: 'Updated algebraic metadata',
        preservedParamRegex: /expression=subtotal \+ tax/i,
      },
      {
        name: 'Imported Cross Table Sum Preset',
        action: 'cross_table_sum',
        nextDesc: 'Updated sum metadata',
        preservedParamRegex: /child_column=amount/i,
      },
      {
        name: 'Imported Template Preset',
        action: 'template',
        nextDesc: 'Updated template metadata',
        preservedParamRegex: /template=\{\{ first_name \| upcase \}\}/i,
      },
    ]) {
      await user.click(await screen.findByRole('button', { name: new RegExp(item.name, 'i') }));
      await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));

      const editDialog = await screen.findByRole('dialog');
      const actionSelect = within(editDialog).getByLabelText(/transform action/i);
      expect(actionSelect).toBeDisabled();
      expect(actionSelect).toHaveValue(item.action);
      expect(
        within(editDialog).getByText(
          /table-contextual transform rules .* must be edited in the policy editor drawer/i,
        ),
      ).toBeInTheDocument();

      await user.clear(within(editDialog).getByLabelText(/description/i));
      await user.type(within(editDialog).getByLabelText(/description/i), item.nextDesc);
      await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(within(inspector).getByText(item.nextDesc)).toBeInTheDocument();
      expect(within(inspector).getByText(item.preservedParamRegex)).toBeInTheDocument();
    }
  });

  it('preserves composite Policy Editor guidance and transform_params for html_mask and csv_mask presets', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');
    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    await user.click(screen.getByRole('button', { name: /import json/i }));
    const importDialog = await screen.findByRole('dialog');
    fireEvent.change(within(importDialog).getByLabelText(/preset bundle json/i), {
      target: {
        value: JSON.stringify({
          schema_version: 1,
          presets: [
            {
              name: 'Imported HTML Mask Preset',
              description: 'Initial html mask',
              action: 'html_mask',
              key_name: null,
              transform_params: {
                path_rules: [{ path: '//span[@class="ssn"]', action: 'redact' }],
              },
            },
            {
              name: 'Imported CSV Mask Preset',
              description: 'Initial csv mask',
              action: 'csv_mask',
              key_name: null,
              transform_params: {
                delimiter: ',',
                index_rules: [{ index: 1, action: 'redact' }],
              },
            },
          ],
        }),
      },
    });
    await user.click(within(importDialog).getByRole('button', { name: /import presets/i }));
    expect(await within(importDialog).findByText(/2 created/i)).toBeInTheDocument();
    await user.click(within(importDialog).getByRole('button', { name: /^close$/i }));

    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });

    for (const item of [
      {
        name: 'Imported HTML Mask Preset',
        action: 'html_mask',
        nextDesc: 'Updated html mask metadata',
        preservedParamRegex: /\/\/span/i,
      },
      {
        name: 'Imported CSV Mask Preset',
        action: 'csv_mask',
        nextDesc: 'Updated csv mask metadata',
        preservedParamRegex: /"index":1/i,
      },
    ]) {
      await user.click(await screen.findByRole('button', { name: new RegExp(item.name, 'i') }));
      await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));

      const editDialog = await screen.findByRole('dialog');
      const actionSelect = within(editDialog).getByLabelText(/transform action/i);
      expect(actionSelect).toBeDisabled();
      expect(actionSelect).toHaveValue(item.action);
      expect(
        within(editDialog).getByText(
          /composite transform rules .* must be edited in the policy editor drawer/i,
        ),
      ).toBeInTheDocument();

      await user.clear(within(editDialog).getByLabelText(/description/i));
      await user.type(within(editDialog).getByLabelText(/description/i), item.nextDesc);
      await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
      expect(within(inspector).getByText(item.nextDesc)).toBeInTheDocument();
      expect(within(inspector).getByText(item.preservedParamRegex)).toBeInTheDocument();
    }
  });

  it('links consistent-mode hint to KeyReferenceField via aria-describedby only when Consistent mode is enabled', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');

    await screen.findByRole('button', { name: /Clinical Patient Token/i });
    await user.click(screen.getByRole('button', { name: /new preset/i }));
    const dialog = await screen.findByRole('dialog');

    await user.selectOptions(
      within(dialog).getByLabelText(/transform action/i),
      'character_scramble',
    );

    // Consistent mode starts disabled: no key field yet until Consistent mode is toggled on.
    const consistentCheckbox = within(dialog).getByRole('checkbox', { name: /consistent/i });
    expect(consistentCheckbox).not.toBeChecked();
    await user.click(consistentCheckbox);
    expect(consistentCheckbox).toBeChecked();

    const keyControl = await within(dialog).findByLabelText(/logical key name \(optional\)/i);
    const hint = within(dialog).getByText('Preserved when Consistent mode is enabled');
    expect(hint.id).toBeTruthy();
    expect(keyControl).toHaveAttribute('aria-describedby', hint.id);
    expect(keyControl).toHaveAccessibleDescription('Preserved when Consistent mode is enabled');

    // Switching to tokenize (where consistent is not enabled) keeps KeyReferenceField without a dangling hint ID.
    await user.selectOptions(within(dialog).getByLabelText(/transform action/i), 'tokenize');
    const tokenizeKeyControl = await within(dialog).findByLabelText(
      /logical key name \(optional\)/i,
    );
    expect(
      within(dialog).queryByText('Preserved when Consistent mode is enabled'),
    ).not.toBeInTheDocument();
    expect(tokenizeKeyControl).not.toHaveAttribute('aria-describedby');
  });

  it('blocks creating a find_and_replace preset when params are invalid and succeeds with valid Rust regex', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');

    const createTrigger = await screen.findByRole('button', { name: /new preset/i });
    await user.click(createTrigger);

    const dialog = screen.getByRole('dialog', { name: /new transform preset/i });
    await user.type(within(dialog).getByLabelText('Preset name'), 'Env Host Rewrite');
    await user.selectOptions(within(dialog).getByLabelText('Transform action'), 'find_and_replace');

    const submitBtn = within(dialog).getByRole('button', { name: /create preset/i });
    const findInput = within(dialog).getByLabelText(/^find$/i);
    const replaceInput = within(dialog).getByLabelText(/^replace$/i);
    const regexCheckbox = within(dialog).getByLabelText(/use regular expression/i);

    // Seeded empty find immediately disables submission and shows required error.
    expect(within(dialog).getByText(/find text is required/i)).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();

    // Unsupported lookaround regex keeps submission disabled.
    await user.click(regexCheckbox);
    fireEvent.change(findInput, { target: { value: '(?!staging)prod' } });
    expect(within(dialog).getByText(/lookahead/i)).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();

    // Valid Rust inline-flag regex enables submission, then oversized replace disables it again.
    fireEvent.change(findInput, { target: { value: '(?i)prod\\.example' } });
    expect(submitBtn).toBeEnabled();

    fireEvent.change(replaceInput, { target: { value: 'a'.repeat(4097) } });
    expect(
      within(dialog).getByText(/replacement text exceeds maximum of 4096 bytes/i),
    ).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();

    // Fixing replace allows creating the preset.
    fireEvent.change(replaceInput, { target: { value: 'staging.example' } });
    expect(submitBtn).toBeEnabled();
    await user.click(submitBtn);

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /new transform preset/i }),
      ).not.toBeInTheDocument();
    });
    expect(await screen.findByRole('button', { name: /Env Host Rewrite/i })).toBeInTheDocument();
  });

  it('blocks saving a continuous DP preset until clip bounds and DP parameters are valid', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'presets');
    await screen.findByRole('button', { name: /Clinical Patient Token/i });

    // Import a continuous preset so it can be edited in the Presets modal.
    await user.click(screen.getByRole('button', { name: /import json/i }));
    const importDialog = await screen.findByRole('dialog');
    fireEvent.change(within(importDialog).getByLabelText(/preset bundle json/i), {
      target: {
        value: JSON.stringify({
          schema_version: 1,
          presets: [
            {
              name: 'Income DP Continuous',
              description: 'Continuous salary synthesis',
              action: 'continuous',
              key_name: null,
              transform_params: null,
            },
          ],
        }),
      },
    });
    await user.click(within(importDialog).getByRole('button', { name: /import presets/i }));
    expect(await within(importDialog).findByText(/1 created/i)).toBeInTheDocument();
    await user.click(within(importDialog).getByRole('button', { name: /^close$/i }));

    await user.click(await screen.findByRole('button', { name: /Income DP Continuous/i }));
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));

    const dialog = await screen.findByRole('dialog', { name: /edit transform preset/i });
    const submitBtn = within(dialog).getByRole('button', { name: /save changes/i });
    const dpSwitch = within(dialog).getByRole('switch', { name: /differential privacy/i });

    // Without DP enabled and without inverted bounds, saving is allowed.
    expect(submitBtn).toBeEnabled();

    // Enabling DP without min/max clip bounds disables submission immediately.
    await user.click(dpSwitch);
    expect(
      within(dialog).getByText(
        /differential privacy requires finite min clip and max clip bounds/i,
      ),
    ).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();

    const epsilonInput = within(dialog).getByLabelText(/^epsilon$/i);
    const minPartInput = within(dialog).getByLabelText(/^min partition size$/i);
    const minClipInput = within(dialog).getByLabelText(/^min clip$/i);
    const maxClipInput = within(dialog).getByLabelText(/^max clip$/i);

    // Inverted clip bounds keep submission disabled.
    fireEvent.change(minClipInput, { target: { value: '100' } });
    fireEvent.change(maxClipInput, { target: { value: '50' } });
    expect(submitBtn).toBeDisabled();

    // Valid clip bounds with out-of-range epsilon keep submission disabled.
    fireEvent.change(maxClipInput, { target: { value: '500' } });
    expect(submitBtn).toBeEnabled();
    fireEvent.change(epsilonInput, { target: { value: '15' } });
    expect(submitBtn).toBeDisabled();

    // Valid epsilon with out-of-range min_partition_size keeps submission disabled.
    fireEvent.change(epsilonInput, { target: { value: '1.5' } });
    expect(submitBtn).toBeEnabled();
    fireEvent.change(minPartInput, { target: { value: '1' } });
    expect(submitBtn).toBeDisabled();

    // Valid general DP values re-enable and save the preset cleanly.
    fireEvent.change(minPartInput, { target: { value: '10' } });
    expect(submitBtn).toBeEnabled();
    await user.click(submitBtn);

    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /edit transform preset/i }),
      ).not.toBeInTheDocument();
    });
    expect(within(inspector).getByText(/epsilon=1\.5/i)).toBeInTheDocument();
  });

  it('supports viewing, action-scoped autocomplete, validating, editing, and clearing link_group on continuous presets', async () => {
    const user = userEvent.setup();
    let presets: TransformPresetRecord[] = [
      {
        id: '00000000-0000-0000-0000-000000000971',
        name: 'Linked Fake Persona',
        description: 'Fake preset with fake link group',
        action: 'fake',
        key_name: null,
        transform_params: { kind: 'first_name', link_group: 'fake_persona_group' },
        built_in: false,
        created_by: 'u-steward',
        updated_by: 'u-steward',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      {
        id: '00000000-0000-0000-0000-000000000972',
        name: 'Compensation Continuous',
        description: 'Continuous preset with link group',
        action: 'continuous',
        key_name: null,
        transform_params: { link_group: 'comp_pair', max_partitions: 100 },
        built_in: false,
        created_by: 'u-steward',
        updated_by: 'u-steward',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      {
        id: '00000000-0000-0000-0000-000000000973',
        name: 'Vitals Continuous',
        description: 'Second continuous preset with link group',
        action: 'continuous',
        key_name: null,
        transform_params: { link_group: 'vitals_pair', max_partitions: 50 },
        built_in: false,
        created_by: 'u-steward',
        updated_by: 'u-steward',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ];
    const updatedBodies: Array<Record<string, unknown>> = [];

    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json(presets)),
      http.get(`${API_BASE}/transform-presets/usage`, () => HttpResponse.json([])),
      http.patch(`${API_BASE}/transform-presets/:presetId`, async ({ params, request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        updatedBodies.push(body);
        presets = presets.map((p) =>
          p.id === params.presetId
            ? {
                ...p,
                name: (body.name as string) ?? p.name,
                description: (body.description as string) ?? p.description,
                transform_params:
                  (body.transform_params as TransformPresetRecord['transform_params']) ?? null,
              }
            : p,
        );
        const updated = presets.find((p) => p.id === params.presetId);
        return HttpResponse.json(updated);
      }),
    );

    renderAppAs('alex.steward', 'presets');

    // Select the continuous preset and open Edit modal.
    await user.click(await screen.findByRole('button', { name: /Compensation Continuous/i }));
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    expect(within(inspector).getByText(/link_group=comp_pair/i)).toBeInTheDocument();

    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));
    const editDialog = await screen.findByRole('dialog');
    const linkGroupInput = within(editDialog).getByLabelText(/^link group$/i);
    expect(linkGroupInput).toHaveValue('comp_pair');

    // Autocomplete datalist includes continuous link groups and excludes fake link groups.
    const datalistId = linkGroupInput.getAttribute('list');
    expect(datalistId).toBeTruthy();
    const datalist = document.getElementById(datalistId!);
    expect(datalist).not.toBeNull();
    const optionValues = Array.from(datalist!.querySelectorAll('option')).map((opt) =>
      opt.getAttribute('value'),
    );
    expect(optionValues).toEqual(['comp_pair', 'vitals_pair']);
    expect(optionValues).not.toContain('fake_persona_group');

    // Invalid link_group shows inline error, blocks submit, and focuses Link group input.
    await user.clear(linkGroupInput);
    await user.type(linkGroupInput, 'bad continuous!');
    expect(linkGroupInput).toHaveAttribute('aria-invalid', 'true');
    expect(
      within(editDialog).getByText(/ascii letters, numbers, underscores, and hyphens/i),
    ).toBeInTheDocument();
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(linkGroupInput).toHaveFocus();
    expect(updatedBodies).toHaveLength(0);

    // Clear link_group and save -> clears link_group in persisted preset.
    await user.click(within(editDialog).getByRole('button', { name: /clear link group/i }));
    expect(linkGroupInput).toHaveValue('');
    expect(linkGroupInput).toHaveFocus();
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(updatedBodies).toHaveLength(1);
    expect(
      (updatedBodies[0]?.transform_params as Record<string, unknown> | null)?.link_group,
    ).toBeUndefined();
    expect(within(inspector).queryByText(/link_group=comp_pair/i)).not.toBeInTheDocument();

    // Verify editing the fake preset scopes autocomplete to fake link groups only.
    await user.click(screen.getByRole('button', { name: /Linked Fake Persona/i }));
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));
    const fakeEditDialog = await screen.findByRole('dialog');
    const fakeLinkInput = within(fakeEditDialog).getByLabelText(/^link group$/i);
    const fakeDatalist = document.getElementById(fakeLinkInput.getAttribute('list')!);
    expect(
      Array.from(fakeDatalist!.querySelectorAll('option')).map((opt) => opt.getAttribute('value')),
    ).toEqual(['fake_persona_group']);
  });

  it('excludes geo from new preset creation and shows table-contextual guidance while preserving params for existing geo presets', async () => {
    const user = userEvent.setup();
    const existingGeoPreset: TransformPresetRecord = {
      id: '00000000-0000-4000-8000-000000000977',
      name: 'Patient Home Geo Grid',
      description: 'Original geo grid description',
      action: 'geo',
      key_name: null,
      transform_params: {
        role: 'latitude',
        geo_group: 'patient_home',
        grid_size_km: 15,
        min_cell_count: 10,
        preserve_nulls: true,
      },
      built_in: false,
      created_by: 'alex.steward',
      created_at: '2026-04-01T00:00:00Z',
      updated_at: '2026-04-01T00:00:00Z',
    };
    const updatedBodies: Record<string, unknown>[] = [];

    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([existingGeoPreset])),
      http.get(`${API_BASE}/transform-presets/usage`, () => {
        const usage: TransformPresetUsage = {
          preset_id: existingGeoPreset.id,
          affected_policy_count: 0,
          baseline_count: 0,
          override_count: 0,
          occurrences: [],
        };
        return HttpResponse.json([usage]);
      }),
      http.patch(`${API_BASE}/transform-presets/${existingGeoPreset.id}`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        updatedBodies.push(body);
        return HttpResponse.json({
          ...existingGeoPreset,
          ...body,
          updated_at: '2026-04-02T00:00:00Z',
        });
      }),
    );

    renderAppAs('alex.steward', 'presets');

    const geoPresetBtn = await screen.findByRole('button', { name: /Patient Home Geo Grid/i });

    // 1. New Preset dialog excludes geo from leaf actions and mentions paired geo in the hint.
    await user.click(screen.getByRole('button', { name: /new preset/i }));
    const createDialog = await screen.findByRole('dialog');
    const createActionSelect = within(createDialog).getByLabelText(/transform action/i);
    expect(within(createActionSelect).queryByRole('option', { name: /^Geo$/i })).toBeNull();
    expect(
      within(createDialog).getByText(/paired geo rules in policy editor/i),
    ).toBeInTheDocument();
    await user.click(within(createDialog).getByRole('button', { name: /^cancel$/i }));

    // 2. Editing an existing geo preset shows table-contextual guidance instead of an empty editor and preserves existing rules on save.
    await user.click(geoPresetBtn);
    const inspector = screen.getByRole('complementary', {
      name: /preset details and usage audit/i,
    });
    await user.click(within(inspector).getByRole('button', { name: /^edit$/i }));

    const editDialog = await screen.findByRole('dialog');
    const editActionSelect = within(editDialog).getByLabelText(/transform action/i);
    expect(editActionSelect).toBeDisabled();
    expect(editActionSelect).toHaveValue('geo');
    expect(
      within(editDialog).getByText(
        /table-contextual transform rules \(geo\) must be edited in the policy editor drawer/i,
      ),
    ).toBeInTheDocument();

    const descInput = within(editDialog).getByLabelText(/description/i);
    await user.clear(descInput);
    await user.type(descInput, 'Updated geo metadata note');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    expect(updatedBodies).toHaveLength(1);
    expect(updatedBodies[0]).toMatchObject({
      action: 'geo',
      description: 'Updated geo metadata note',
      transform_params: {
        role: 'latitude',
        geo_group: 'patient_home',
        grid_size_km: 15,
        min_cell_count: 10,
        preserve_nulls: true,
      },
    });
  });
});
