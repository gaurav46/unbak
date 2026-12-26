import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import type { TransformPresetRecord } from '../api/types';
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
    const lastPatchBody = capturedPatchBodies[capturedPatchBodies.length - 1];
    expect(lastPatchBody).toBeDefined();
    expect(lastPatchBody?.transform_params).toEqual({ max_days: 60 });
    expect(
      (lastPatchBody?.transform_params as Record<string, unknown> | undefined)?.consistent_with,
    ).toBeUndefined();

    await waitFor(() => {
      expect(screen.queryByTestId('legacy-preset-consistent-with-banner')).not.toBeInTheDocument();
    });
  });
});
