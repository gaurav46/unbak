import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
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
});
