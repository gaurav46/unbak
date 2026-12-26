import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider } from '../context/SessionContext';
import { issueMockSession } from '../mocks/handlers';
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
});
