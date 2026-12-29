import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { API_BASE } from '../api/client';
import type {
  ClassificationRulePackRecord,
  SecretRef,
  TransformPresetRecord,
  UserProfile,
} from '../api/types';
import { LiveAnnouncerProvider } from '../context/LiveAnnouncerContext';
import { SessionProvider, useSession } from '../context/SessionContext';
import { LEAF_COLUMN_ACTIONS } from '../lib/transformParams';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { RulePackEditorDrawer } from './RulePackEditorDrawer';

function makeRulePack(
  overrides: Partial<ClassificationRulePackRecord> = {},
): ClassificationRulePackRecord {
  return {
    id: 'pack-1',
    name: 'clinical-custom-ids',
    version: '1.2.0',
    description: 'Custom clinical member identifiers.',
    built_in: false,
    enabled: true,
    rules: [
      {
        id: 'custom.member_mrn',
        description: 'Member MRN',
        label: 'phi.direct',
        name_pattern: '(?:^|_)member_mrn(?:$|_)',
        preferred_types: ['string'],
        required_types: [],
        base_score: 0.9,
        type_match_bonus: 0.05,
      },
    ],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('RulePackEditorDrawer', () => {
  it('uses semantic scrim backdrop classes in light and dark mode instead of bg-slate-900/40', () => {
    render(
      <RulePackEditorDrawer
        open
        mode="create"
        initialPack={null}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={() => {}}
      />,
    );

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass('justify-end', 'bg-scrim/40', 'dark:bg-scrim/60');
    expect(backdrop).not.toHaveClass('bg-slate-900/40');
    expect(backdrop).not.toHaveClass('bg-slate-900/25');

    const dialog = screen.getByRole('dialog', { name: /add rule pack/i });
    expect(dialog).toHaveClass('max-w-[460px]', 'border-l', 'border-outline');
  });

  it('exposes named rule fieldsets without including Remove in the group name', async () => {
    const user = userEvent.setup();
    render(
      <RulePackEditorDrawer
        open
        mode="create"
        initialPack={null}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={() => {}}
      />,
    );

    expect(screen.getByRole('group', { name: 'Rule #1' }).tagName).toBe('FIELDSET');

    await user.click(screen.getByRole('button', { name: /add rule/i }));

    const rule1 = screen.getByRole('group', { name: 'Rule #1' });
    const rule2 = screen.getByRole('group', { name: 'Rule #2' });
    expect(rule1.tagName).toBe('FIELDSET');
    expect(rule2.tagName).toBe('FIELDSET');
    expect(within(rule1).getByRole('button', { name: 'Remove rule 1' })).toBeInTheDocument();
    expect(within(rule2).getByRole('button', { name: 'Remove rule 2' })).toBeInTheDocument();
  });

  it('groups preferred and required column-type toggles with independent aria-pressed state per rule', async () => {
    const user = userEvent.setup();
    render(
      <RulePackEditorDrawer
        open
        mode="create"
        initialPack={null}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={() => {}}
      />,
    );

    await user.click(screen.getByRole('button', { name: /add rule/i }));

    const rule1 = screen.getByRole('group', { name: 'Rule #1' });
    const rule2 = screen.getByRole('group', { name: 'Rule #2' });

    const preferred1 = within(rule1).getByRole('group', { name: 'Preferred Column Types' });
    const required1 = within(rule1).getByRole('group', {
      name: 'Required Column Types (optional)',
    });
    const preferred2 = within(rule2).getByRole('group', { name: 'Preferred Column Types' });
    const required2 = within(rule2).getByRole('group', {
      name: 'Required Column Types (optional)',
    });

    expect(preferred1.getAttribute('aria-labelledby')).not.toBe(
      preferred2.getAttribute('aria-labelledby'),
    );
    expect(required1.getAttribute('aria-labelledby')).not.toBe(
      required2.getAttribute('aria-labelledby'),
    );

    const pref1String = within(preferred1).getByRole('button', { name: 'string' });
    const pref1Integer = within(preferred1).getByRole('button', { name: 'integer' });
    const req1String = within(required1).getByRole('button', { name: 'string' });
    const req1Integer = within(required1).getByRole('button', { name: 'integer' });
    const pref2Integer = within(preferred2).getByRole('button', { name: 'integer' });
    const req2String = within(required2).getByRole('button', { name: 'string' });

    expect(pref1String).toHaveAttribute('aria-pressed', 'true');
    expect(pref1Integer).toHaveAttribute('aria-pressed', 'false');
    expect(req1String).toHaveAttribute('aria-pressed', 'false');
    expect(req1Integer).toHaveAttribute('aria-pressed', 'false');

    await user.click(pref1Integer);
    expect(pref1Integer).toHaveAttribute('aria-pressed', 'true');
    expect(req1Integer).toHaveAttribute('aria-pressed', 'false');
    expect(pref2Integer).toHaveAttribute('aria-pressed', 'false');

    await user.click(req1String);
    expect(req1String).toHaveAttribute('aria-pressed', 'true');
    expect(pref1String).toHaveAttribute('aria-pressed', 'true');
    expect(req2String).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps keyboard focus inside the dialog when removing rules via Enter', async () => {
    const user = userEvent.setup();
    render(
      <main id="main-content" tabIndex={-1}>
        <RulePackEditorDrawer
          open
          mode="create"
          initialPack={null}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={() => {}}
        />
      </main>,
    );

    const dialog = screen.getByRole('dialog');
    const addRuleBtn = within(dialog).getByRole('button', { name: /add rule/i });
    await user.click(addRuleBtn);
    await user.click(addRuleBtn);

    // 3 rules: remove middle rule (Rule 2) -> focus moves to surviving Remove rule 2 (was Rule 3).
    const removeRule2 = within(dialog).getByRole('button', { name: 'Remove rule 2' });
    removeRule2.focus();
    await user.keyboard('{Enter}');
    expect(within(dialog).getByRole('button', { name: 'Remove rule 2' })).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);

    // 2 rules: remove last rule (Rule 2) -> only 1 rule remains and Remove buttons unmount;
    // focus moves to Add Rule inside the open dialog, never to document.body or #main-content.
    await user.keyboard('{Enter}');
    expect(addRuleBtn).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.getElementById('main-content')).not.toHaveFocus();
  });

  it('closes immediately when clean on Cancel, Escape, and backdrop click', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={makeRulePack()}
        saving={false}
        serverError={null}
        onClose={onClose}
        onSubmit={() => {}}
      />,
    );

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('rule-pack-discard-confirm-bar')).not.toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('guards dirty dismissal on backdrop click, Escape, and Cancel with inline confirmation', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onClearServerError = vi.fn();

    render(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={makeRulePack()}
        saving={false}
        serverError="Previous server failure"
        onClearServerError={onClearServerError}
        onClose={onClose}
        onSubmit={() => {}}
      />,
    );

    const nameInput = screen.getByLabelText(/pack name/i);
    await user.type(nameInput, '-v2');

    // 1. Backdrop click opens inline discard confirmation bar and focuses Keep editing.
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(onClose).not.toHaveBeenCalled();
    const confirmBar = screen.getByTestId('rule-pack-discard-confirm-bar');
    const keepEditingBtn = within(confirmBar).getByRole('button', { name: /keep editing/i });
    expect(keepEditingBtn).toHaveFocus();

    // Pressing Escape dismisses the confirmation bar without closing the drawer.
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('rule-pack-discard-confirm-bar')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(nameInput).toHaveValue('clinical-custom-ids-v2');

    // 2. Escape while dirty opens the confirmation bar; Keep editing hides it and preserves edits.
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('rule-pack-discard-confirm-bar')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /keep editing/i })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: /keep editing/i }));
    expect(screen.queryByTestId('rule-pack-discard-confirm-bar')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(nameInput).toHaveValue('clinical-custom-ids-v2');

    // 3. Cancel while dirty opens the bar; Discard changes closes and clears server error.
    onClearServerError.mockClear();
    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.getByTestId('rule-pack-discard-confirm-bar')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /discard changes/i }));
    expect(onClearServerError).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('preserves Pack Name and remaining rule validation errors when removing another rule', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(
      <RulePackEditorDrawer
        open
        mode="create"
        initialPack={null}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={onSubmit}
      />,
    );

    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /add rule/i }));
    await user.click(within(dialog).getByRole('button', { name: /add rule/i }));

    // Fill Rule #2 validly so Rule #1, Rule #3, and Pack Name have errors.
    const rule2 = within(dialog).getByRole('group', { name: 'Rule #2' });
    await user.type(within(rule2).getByLabelText(/rule id/i), 'custom.middle_rule');
    await user.type(within(rule2).getByLabelText(/regex pattern/i), 'middle_col');

    await user.click(within(dialog).getByRole('button', { name: /create rule pack/i }));
    expect(onSubmit).not.toHaveBeenCalled();

    expect(screen.getByText('Pack name is required.')).toBeInTheDocument();
    expect(screen.getByText('Rule #1 requires a rule ID.')).toBeInTheDocument();
    expect(screen.getByText('Rule #3 requires a rule ID.')).toBeInTheDocument();

    // Delete Rule #2 -> Pack Name, Rule #1, and Rule #3 (now Rule #2) errors stay intact.
    await user.click(within(dialog).getByRole('button', { name: 'Remove rule 2' }));

    expect(screen.getByText('Pack name is required.')).toBeInTheDocument();
    expect(screen.getByText('Rule #1 requires a rule ID.')).toBeInTheDocument();
    expect(screen.getByText('Rule #3 requires a rule ID.')).toBeInTheDocument();
  });

  it('clears stale serverError immediately on any field edit', async () => {
    const user = userEvent.setup();
    const onClearServerError = vi.fn();

    render(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={makeRulePack()}
        saving={false}
        serverError="Rule pack version conflict on server."
        onClearServerError={onClearServerError}
        onClose={() => {}}
        onSubmit={() => {}}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Rule pack version conflict on server.');

    await user.type(screen.getByLabelText(/^description$/i), ' Updated');
    expect(onClearServerError).toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('validates regex syntax locally on blur and submit and uses plain-language helper copy', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(
      <RulePackEditorDrawer
        open
        mode="create"
        initialPack={null}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={onSubmit}
      />,
    );

    // Plain-language helper copy with no NFA/DFA jargon.
    expect(
      screen.getByText(
        /keep patterns short and simple so discovery workers compile them reliably/i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/NFA|DFA/i)).not.toBeInTheDocument();

    await user.type(screen.getByLabelText(/pack name/i), 'syntax-check-pack');
    await user.type(screen.getByLabelText(/rule id/i), 'custom.bad_group');
    const patternInput = screen.getByLabelText(/regex pattern/i);
    await user.type(patternInput, '(?:^|_)(member_mrn');

    // Blur triggers polite inline regex syntax error.
    await user.tab();
    const errorText = screen.getByText(/invalid regular expression: missing closing parenthesis/i);
    expect(errorText).toBeInTheDocument();
    expect(errorText.closest('[aria-live="polite"]')).not.toBeNull();

    // Submit blocks network call while regex is invalid.
    await user.click(screen.getByRole('button', { name: /create rule pack/i }));
    expect(onSubmit).not.toHaveBeenCalled();

    // Fixing the pattern allows submission.
    await user.clear(patternInput);
    await user.type(patternInput, '(?:^|_)member_mrn(?:$|_)');
    await user.click(screen.getByRole('button', { name: /create rule pack/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('shows stale-pack banner without remounting on live updates, supports Reload latest, Dismiss, and deleted state', async () => {
    const user = userEvent.setup();
    const initialPack = makeRulePack({ updated_at: '2026-01-01T00:00:00Z' });
    const onClose = vi.fn();

    const { rerender } = render(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={initialPack}
        latestPack={initialPack}
        saving={false}
        serverError={null}
        onClose={onClose}
        onSubmit={() => {}}
      />,
    );

    expect(screen.queryByTestId('rule-pack-stale-banner')).not.toBeInTheDocument();

    // Steward edits Description locally.
    const descInput = screen.getByLabelText(/^description$/i);
    await user.clear(descInput);
    await user.type(descInput, 'My unsaved local description');

    // Another session updates the pack on the server.
    const updatedPack = makeRulePack({
      version: '1.3.0',
      description: 'Teammate server description',
      updated_at: '2026-01-02T00:00:00Z',
    });
    rerender(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={initialPack}
        latestPack={updatedPack}
        saving={false}
        serverError={null}
        onClose={onClose}
        onSubmit={() => {}}
      />,
    );

    // Banner appears and unsaved edits are NOT wiped.
    const banner = screen.getByTestId('rule-pack-stale-banner');
    expect(banner).toHaveTextContent(/this pack was updated since you opened it/i);
    expect(descInput).toHaveValue('My unsaved local description');

    // Dismiss hides banner for this version so steward can continue editing.
    await user.click(within(banner).getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByTestId('rule-pack-stale-banner')).not.toBeInTheDocument();
    expect(descInput).toHaveValue('My unsaved local description');

    // A newer update re-shows the banner.
    const newerPack = makeRulePack({
      version: '1.4.0',
      description: 'Newest server description',
      updated_at: '2026-01-03T00:00:00Z',
    });
    rerender(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={initialPack}
        latestPack={newerPack}
        saving={false}
        serverError={null}
        onClose={onClose}
        onSubmit={() => {}}
      />,
    );

    const newerBanner = screen.getByTestId('rule-pack-stale-banner');
    await user.click(within(newerBanner).getByRole('button', { name: /reload latest/i }));
    expect(screen.queryByTestId('rule-pack-stale-banner')).not.toBeInTheDocument();
    expect(descInput).toHaveValue('Newest server description');
    expect(screen.getByLabelText(/version/i)).toHaveValue('1.4.0');

    // After reloading latest, form is clean so Cancel closes directly.
    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // If the pack is deleted on the server (latestPack === null), show deleted banner without Reload latest.
    rerender(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={initialPack}
        latestPack={null}
        saving={false}
        serverError={null}
        onClose={onClose}
        onSubmit={() => {}}
      />,
    );

    const deletedBanner = screen.getByTestId('rule-pack-stale-banner');
    expect(deletedBanner).toHaveTextContent(/this pack was deleted since you opened it/i);
    expect(within(deletedBanner).queryByRole('button', { name: /reload latest/i })).toBeNull();
  });

  it('renders Save & Re-scan only when canRescan and onSubmitAndRescan are provided and validates before submitting', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const onSubmitAndRescan = vi.fn();
    const initialPack = makeRulePack();

    const { rerender } = render(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={initialPack}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={onSubmit}
        canRescan={false}
        onSubmitAndRescan={onSubmitAndRescan}
      />,
    );

    expect(screen.queryByRole('button', { name: /save & re-scan/i })).not.toBeInTheDocument();

    rerender(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={initialPack}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={onSubmit}
        canRescan
        onSubmitAndRescan={onSubmitAndRescan}
      />,
    );

    const saveAndRescanBtn = screen.getByRole('button', { name: /save & re-scan/i });
    expect(saveAndRescanBtn).toBeEnabled();

    // Invalid regex blocks onSubmitAndRescan just like standard submit.
    const patternInput = screen.getByLabelText(/regex pattern/i);
    await user.clear(patternInput);
    await user.type(patternInput, '[[broken');
    await user.click(saveAndRescanBtn);
    expect(onSubmitAndRescan).not.toHaveBeenCalled();
    expect(screen.getByText(/invalid regular expression/i)).toBeInTheDocument();

    // Fix regex and click Save & Re-scan.
    await user.clear(patternInput);
    await user.type(patternInput, '(?:^|_)mrn(?:$|_)');
    await user.click(saveAndRescanBtn);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSubmitAndRescan).toHaveBeenCalledTimes(1);
    expect(onSubmitAndRescan).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'clinical-custom-ids',
        rules: [expect.objectContaining({ name_pattern: '(?:^|_)mrn(?:$|_)' })],
      }),
    );

    // While saving, sibling actions are natively disabled and the pending button stays focusable via aria-disabled.
    rerender(
      <RulePackEditorDrawer
        open
        mode="edit"
        initialPack={initialPack}
        saving
        serverError={null}
        onClose={() => {}}
        onSubmit={onSubmit}
        canRescan
        onSubmitAndRescan={onSubmitAndRescan}
      />,
    );
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /save rule pack/i })).toBeDisabled();
    const savingButton = screen.getByRole('button', { name: /saving…/i });
    expect(savingButton).not.toBeDisabled();
    expect(savingButton).toHaveAttribute('aria-disabled', 'true');
    expect(savingButton).toHaveAttribute('aria-busy', 'true');
  });

  it('binds existing presets, allows clearing, and creates and auto-binds a preset inline', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn<(payload: { rules: unknown[] }) => void>();

    const builtinPreset: TransformPresetRecord = {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'Format-Preserving Token',
      description: 'Deterministic Feistel FPE',
      action: 'tokenize',
      key_name: null,
      transform_params: { format_preserving: true },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    const customPreset: TransformPresetRecord = {
      id: '11111111-1111-1111-1111-111111111111',
      name: 'Tokenize Clinical MRN',
      description: 'MRN tokenization',
      action: 'tokenize',
      key_name: 'patient-token-key',
      transform_params: null,
      built_in: false,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    const createdPreset: TransformPresetRecord = {
      id: '22222222-2222-2222-2222-222222222222',
      name: 'MRN HMAC Keyed',
      description: '',
      action: 'tokenize',
      key_name: 'mrn-hmac-key',
      transform_params: null,
      built_in: false,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-02T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    };

    const presetsState = [builtinPreset, customPreset];
    const createdPayloads: unknown[] = [];
    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json(presetsState)),
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        createdPayloads.push(await request.json());
        presetsState.push(createdPreset);
        return HttpResponse.json(createdPreset, { status: 201 });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <RulePackEditorDrawer
          open
          mode="edit"
          initialPack={makeRulePack()}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={onSubmit}
        />
      </QueryClientProvider>,
    );

    const rule1 = screen.getByRole('group', { name: 'Rule #1' });
    const presetSelect = within(rule1).getByLabelText('Recommended Transform Preset');

    await waitFor(() => {
      expect(
        within(presetSelect).getByRole('option', { name: 'Tokenize Clinical MRN' }),
      ).toBeInTheDocument();
    });

    // Select an existing custom preset and verify summary strip renders.
    await user.selectOptions(presetSelect, customPreset.id);
    expect(presetSelect).toHaveValue(customPreset.id);
    expect(screen.getByTestId('rule-preset-summary-0')).toHaveTextContent(
      /Tokenize.*patient-token-key/i,
    );

    // Clear the selection back to None.
    await user.selectOptions(presetSelect, '');
    expect(presetSelect).toHaveValue('');
    expect(screen.queryByTestId('rule-preset-summary-0')).not.toBeInTheDocument();

    // Open inline Quick-Create Preset, create a preset, and verify it auto-binds to Rule #1.
    await user.click(within(rule1).getByRole('button', { name: /new preset/i }));
    const quickCard = screen.getByTestId('rule-quick-create-preset-0');
    await user.type(within(quickCard).getByLabelText('Preset Name'), 'MRN HMAC Keyed');
    await user.type(within(quickCard).getByLabelText('Tokenization Key'), 'mrn-hmac-key');
    await user.click(within(quickCard).getByRole('button', { name: /save & bind/i }));

    await waitFor(() => {
      expect(screen.queryByTestId('rule-quick-create-preset-0')).not.toBeInTheDocument();
    });
    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]).toMatchObject({
      name: 'MRN HMAC Keyed',
      action: 'tokenize',
      key_name: 'mrn-hmac-key',
    });
    expect(presetSelect).toHaveValue(createdPreset.id);
    expect(screen.getByTestId('rule-preset-summary-0')).toHaveTextContent(/mrn-hmac-key/i);

    // Submit rule pack and verify recommended_preset_id is included on the submitted rule.
    await user.click(screen.getByRole('button', { name: /save rule pack/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0].rules[0]).toMatchObject({
      id: 'custom.member_mrn',
      recommended_preset_id: createdPreset.id,
    });
  });

  it('wires aria-controls, links Preset Name errors via FormField, shows FormErrorSummary on API failure, restores focus, and announces bound presets', async () => {
    const user = userEvent.setup();
    const createdPreset: TransformPresetRecord = {
      id: '33333333-3333-3333-3333-333333333333',
      name: 'Clinical MRN Token',
      description: '',
      action: 'tokenize',
      key_name: 'clinical-mrn-key',
      transform_params: null,
      built_in: false,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-02T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    };

    let shouldFailCreate = true;
    let createRequestCount = 0;
    const pendingCreate: { resolve: (() => void) | null } = { resolve: null };
    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([])),
      http.post(`${API_BASE}/transform-presets`, async () => {
        createRequestCount += 1;
        await new Promise<void>((resolve) => {
          pendingCreate.resolve = resolve;
        });
        pendingCreate.resolve = null;
        if (shouldFailCreate) {
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Preset name already exists.' } },
            { status: 409 },
          );
        }
        return HttpResponse.json(createdPreset, { status: 201 });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <main id="main-content" tabIndex={-1}>
            <RulePackEditorDrawer
              open
              mode="edit"
              initialPack={makeRulePack()}
              saving={false}
              serverError={null}
              onClose={() => {}}
              onSubmit={() => {}}
            />
          </main>
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const rule1 = within(dialog).getByRole('group', { name: 'Rule #1' });
    const presetSelect = within(rule1).getByLabelText('Recommended Transform Preset');
    const newPresetBtn = within(rule1).getByRole('button', { name: /new preset/i });

    // Closed: aria-expanded is false and aria-controls is omitted (no dangling ID reference).
    expect(newPresetBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPresetBtn).not.toHaveAttribute('aria-controls');

    // Open quick-create: aria-controls points to the mounted panel's ID.
    await user.click(newPresetBtn);
    const quickCard = screen.getByTestId('rule-quick-create-preset-0');
    expect(quickCard.id).toBeTruthy();
    expect(newPresetBtn).toHaveAttribute('aria-expanded', 'true');
    expect(newPresetBtn).toHaveAttribute('aria-controls', quickCard.id);

    // Cancel unmounts the panel, removes aria-controls, and restores focus to New Preset.
    const cancelBtn = within(quickCard).getByRole('button', { name: /^cancel$/i });
    cancelBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('rule-quick-create-preset-0')).not.toBeInTheDocument();
    expect(newPresetBtn).toHaveAttribute('aria-expanded', 'false');
    expect(newPresetBtn).not.toHaveAttribute('aria-controls');
    expect(newPresetBtn).toHaveFocus();
    expect(document.getElementById('main-content')).not.toHaveFocus();

    // Re-open and submit with empty Preset Name -> FormField binds error & focuses Preset Name.
    await user.click(newPresetBtn);
    const reopenedCard = screen.getByTestId('rule-quick-create-preset-0');
    const presetNameInput = within(reopenedCard).getByLabelText('Preset Name');
    await user.click(within(reopenedCard).getByRole('button', { name: /save & bind/i }));

    expect(presetNameInput).toHaveFocus();
    expect(presetNameInput).toHaveAttribute('aria-invalid', 'true');
    const describedById = presetNameInput.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    const fieldErrorEl = document.getElementById(describedById!);
    expect(fieldErrorEl).not.toBeNull();
    expect(fieldErrorEl).toHaveAttribute('role', 'alert');
    expect(fieldErrorEl).toHaveTextContent('Preset name is required.');

    // Typing clears the field error; while in flight, Save & Bind stays focusable with aria-disabled and aria-busy.
    await user.type(presetNameInput, 'Clinical MRN Token');
    expect(presetNameInput).not.toHaveAttribute('aria-invalid', 'true');
    const saveBindBtn = within(reopenedCard).getByRole('button', { name: /save & bind/i });
    saveBindBtn.focus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(saveBindBtn).toHaveTextContent('Creating…');
    });
    expect(saveBindBtn).toHaveFocus();
    expect(saveBindBtn).not.toBeDisabled();
    expect(saveBindBtn).toHaveAttribute('aria-disabled', 'true');
    expect(saveBindBtn).toHaveAttribute('aria-busy', 'true');
    expect(createRequestCount).toBe(1);

    // Duplicate activation while pending is blocked without firing a second request.
    await user.click(saveBindBtn);
    expect(createRequestCount).toBe(1);

    // API failure renders FormErrorSummary without marking input invalid and retains focus on Save & Bind.
    pendingCreate.resolve?.();
    const apiAlert = await within(reopenedCard).findByRole('alert');
    expect(apiAlert).toHaveTextContent(/preset name already exists|failed to create/i);
    expect(presetNameInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(saveBindBtn).toHaveTextContent('Save & Bind');
    expect(saveBindBtn).not.toBeDisabled();
    expect(saveBindBtn).not.toHaveAttribute('aria-disabled');
    expect(saveBindBtn).not.toHaveAttribute('aria-busy');
    expect(saveBindBtn).toHaveFocus();

    // Retry succeeds -> stays focused while pending, then closes panel, restores focus to preset select, and announces.
    shouldFailCreate = false;
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(saveBindBtn).toHaveTextContent('Creating…');
    });
    expect(saveBindBtn).toHaveFocus();
    expect(saveBindBtn).toHaveAttribute('aria-disabled', 'true');
    expect(saveBindBtn).toHaveAttribute('aria-busy', 'true');

    pendingCreate.resolve?.();
    await waitFor(() => {
      expect(screen.queryByTestId('rule-quick-create-preset-0')).not.toBeInTheDocument();
    });
    expect(createRequestCount).toBe(2);
    expect(presetSelect).toHaveValue(createdPreset.id);
    expect(presetSelect).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.getElementById('main-content')).not.toHaveFocus();
    expect(screen.getByTestId('live-announcer')).toHaveTextContent(
      /preset "clinical mrn token" created and bound\./i,
    );
  });

  it('restores focus inside the drawer when dismissing or reloading from the stale-pack banner', async () => {
    const user = userEvent.setup();
    const initialPack = makeRulePack({ updated_at: '2026-01-01T00:00:00Z' });
    const updatedPack = makeRulePack({
      version: '1.3.0',
      description: 'Teammate server description',
      updated_at: '2026-01-02T00:00:00Z',
    });
    const newerPack = makeRulePack({
      version: '1.4.0',
      description: 'Newest server description',
      updated_at: '2026-01-03T00:00:00Z',
    });

    const { rerender } = render(
      <main id="main-content" tabIndex={-1}>
        <RulePackEditorDrawer
          open
          mode="edit"
          initialPack={initialPack}
          latestPack={initialPack}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={() => {}}
        />
      </main>,
    );

    const dialog = screen.getByRole('dialog');
    const nameInput = within(dialog).getByLabelText(/pack name/i);

    // Show stale banner and activate Dismiss via keyboard -> focus returns to Pack Name.
    rerender(
      <main id="main-content" tabIndex={-1}>
        <RulePackEditorDrawer
          open
          mode="edit"
          initialPack={initialPack}
          latestPack={updatedPack}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={() => {}}
        />
      </main>,
    );

    const banner = screen.getByTestId('rule-pack-stale-banner');
    const dismissBtn = within(banner).getByRole('button', { name: /dismiss/i });
    dismissBtn.focus();
    await user.keyboard('{Enter}');

    expect(screen.queryByTestId('rule-pack-stale-banner')).not.toBeInTheDocument();
    expect(nameInput).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.getElementById('main-content')).not.toHaveFocus();

    // Show stale banner again and activate Reload latest via keyboard -> focus returns to Pack Name.
    rerender(
      <main id="main-content" tabIndex={-1}>
        <RulePackEditorDrawer
          open
          mode="edit"
          initialPack={initialPack}
          latestPack={newerPack}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={() => {}}
        />
      </main>,
    );

    const newerBanner = screen.getByTestId('rule-pack-stale-banner');
    const reloadBtn = within(newerBanner).getByRole('button', { name: /reload latest/i });
    reloadBtn.focus();
    await user.keyboard('{Enter}');

    expect(screen.queryByTestId('rule-pack-stale-banner')).not.toBeInTheDocument();
    expect(nameInput).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.getElementById('main-content')).not.toHaveFocus();
  });

  it('leaves focus restoration to useListRemovalFocus when removing a rule with its quick-create panel open', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([])));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <main id="main-content" tabIndex={-1}>
          <RulePackEditorDrawer
            open
            mode="create"
            initialPack={null}
            saving={false}
            serverError={null}
            onClose={() => {}}
            onSubmit={() => {}}
          />
        </main>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole('dialog');
    const addRuleBtn = within(dialog).getByRole('button', { name: /add rule/i });
    await user.click(addRuleBtn);

    const rule2 = within(dialog).getByRole('group', { name: 'Rule #2' });
    await user.click(within(rule2).getByRole('button', { name: /new preset/i }));
    expect(screen.getByTestId('rule-quick-create-preset-1')).toBeInTheDocument();

    const removeRule2 = within(rule2).getByRole('button', { name: 'Remove rule 2' });
    removeRule2.focus();
    await user.keyboard('{Enter}');

    expect(screen.queryByTestId('rule-quick-create-preset-1')).not.toBeInTheDocument();
    expect(addRuleBtn).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.getElementById('main-content')).not.toHaveFocus();
  });

  it('shows inline error with Retry on preset fetch failure without flagging a bound preset as deleted, and recovers on Retry', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn<(payload: { rules: unknown[] }) => void>();
    const boundPresetId = '11111111-1111-1111-1111-111111111111';
    const customPreset: TransformPresetRecord = {
      id: boundPresetId,
      name: 'Tokenize Clinical MRN',
      description: 'MRN tokenization',
      action: 'tokenize',
      key_name: 'patient-token-key',
      transform_params: null,
      built_in: false,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    let fetchCount = 0;
    server.use(
      http.get(`${API_BASE}/transform-presets`, () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return HttpResponse.json(
            { message: 'Database temporarily unavailable' },
            { status: 500 },
          );
        }
        return HttpResponse.json([customPreset]);
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const packWithPreset = makeRulePack({
      rules: [
        {
          id: 'custom.member_mrn',
          description: 'Member MRN',
          label: 'phi.direct',
          name_pattern: '(?:^|_)member_mrn(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.9,
          type_match_bonus: 0.05,
          recommended_preset_id: boundPresetId,
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <RulePackEditorDrawer
          open
          mode="edit"
          initialPack={packWithPreset}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={onSubmit}
        />
      </QueryClientProvider>,
    );

    const rule1 = screen.getByRole('group', { name: 'Rule #1' });
    const presetSelect = within(rule1).getByLabelText('Recommended Transform Preset');

    // Error alert with Retry appears; deleted-preset warning does NOT appear.
    const errorBanner = await within(rule1).findByTestId('rule-preset-error-0');
    expect(errorBanner).toHaveTextContent(
      /could not load transform presets\. your saved preset binding is preserved\./i,
    );
    expect(within(rule1).queryByText(/no longer available/i)).not.toBeInTheDocument();

    // Select keeps the bound preset as a neutral Saved preset option.
    expect(presetSelect).toHaveValue(boundPresetId);
    expect(
      within(presetSelect).getByRole('option', { name: 'Saved preset (11111111…)' }),
    ).toBeInTheDocument();

    // Users can still save other edits while presets fail to load without unbinding the preset.
    await user.click(screen.getByRole('button', { name: /save rule pack/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0].rules[0]).toMatchObject({
      id: 'custom.member_mrn',
      recommended_preset_id: boundPresetId,
    });

    // Clicking Retry refetches presets, clears the error alert, and resolves the preset name.
    await user.click(within(errorBanner).getByRole('button', { name: /retry/i }));
    await waitFor(() => {
      expect(within(rule1).queryByTestId('rule-preset-error-0')).not.toBeInTheDocument();
    });
    expect(
      within(presetSelect).getByRole('option', { name: 'Tokenize Clinical MRN' }),
    ).toBeInTheDocument();
    expect(presetSelect).toHaveValue(boundPresetId);
    expect(screen.getByTestId('rule-preset-summary-0')).toHaveTextContent(
      /Tokenize.*patient-token-key/i,
    );
  });

  it('blocks Save Rule Pack and Save & Re-scan when a bound preset UUID was deleted and clears the error on change', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn<(payload: { rules: unknown[] }) => void>();
    const onSubmitAndRescan = vi.fn<(payload: { rules: unknown[] }) => void>();
    const deletedPresetId = '99999999-9999-9999-9999-999999999999';
    const validPreset: TransformPresetRecord = {
      id: '11111111-1111-1111-1111-111111111111',
      name: 'Tokenize Clinical MRN',
      description: 'MRN tokenization',
      action: 'tokenize',
      key_name: 'patient-token-key',
      transform_params: null,
      built_in: false,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    server.use(http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([validPreset])));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const packWithDeletedPreset = makeRulePack({
      rules: [
        {
          id: 'custom.member_mrn',
          description: 'Member MRN',
          label: 'phi.direct',
          name_pattern: '(?:^|_)member_mrn(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.9,
          type_match_bonus: 0.05,
          recommended_preset_id: deletedPresetId,
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <RulePackEditorDrawer
          open
          mode="edit"
          initialPack={packWithDeletedPreset}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={onSubmit}
          canRescan
          onSubmitAndRescan={onSubmitAndRescan}
        />
      </QueryClientProvider>,
    );

    const rule1 = screen.getByRole('group', { name: 'Rule #1' });
    const presetSelect = within(rule1).getByLabelText('Recommended Transform Preset');

    // Wait for presets to load so the missing preset warning renders.
    await waitFor(() => {
      expect(
        within(presetSelect).getByRole('option', { name: 'Unavailable preset (99999999…)' }),
      ).toBeInTheDocument();
    });
    expect(
      within(rule1).getByText(/previously bound preset is no longer available/i),
    ).toBeInTheDocument();

    // Save Rule Pack is blocked, marks the select invalid, and focuses it.
    await user.click(screen.getByRole('button', { name: /save rule pack/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(presetSelect).toHaveAttribute('aria-invalid', 'true');
    expect(presetSelect).toHaveFocus();
    expect(
      within(rule1).getByText(/selected transform preset is no longer available/i),
    ).toBeInTheDocument();

    // Save & Re-scan is also blocked.
    await user.click(screen.getByRole('button', { name: /save & re-scan/i }));
    expect(onSubmitAndRescan).not.toHaveBeenCalled();

    // Selecting a valid preset clears the error and allows submission.
    await user.selectOptions(presetSelect, validPreset.id);
    expect(presetSelect).not.toHaveAttribute('aria-invalid', 'true');
    expect(
      within(rule1).queryByText(/selected transform preset is no longer available/i),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /save rule pack/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0].rules[0]).toMatchObject({
      id: 'custom.member_mrn',
      recommended_preset_id: validPreset.id,
    });
  });

  it('hides New Preset without policies:author and closes quick-create immediately if permission is revoked live', async () => {
    const user = userEvent.setup();
    server.use(http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([])));

    // 1. User with classifications:rules:manage but without policies:author cannot create presets.
    const baseSession = issueMockSession('alex.steward');
    const rulesOnlySession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.filter((p) => p !== 'policies:author'),
      },
    };
    const queryClientNoPerm = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClientNoPerm}>
        <SessionProvider initialSession={rulesOnlySession}>
          <RulePackEditorDrawer
            open
            mode="edit"
            initialPack={makeRulePack()}
            saving={false}
            serverError={null}
            onClose={() => {}}
            onSubmit={() => {}}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const rule1NoPerm = screen.getByRole('group', { name: 'Rule #1' });
    await waitFor(() => {
      expect(
        within(rule1NoPerm).getByLabelText('Recommended Transform Preset'),
      ).toBeInTheDocument();
    });
    expect(within(rule1NoPerm).queryByRole('button', { name: /new preset/i })).toBeNull();
    unmount();

    // 2. User with policies:author sees New Preset; revoking it live closes the open quick-create panel.
    let updateProfile: ((updated: UserProfile) => void) | null = null;
    function ProfileUpdater() {
      const { applyLiveProfileUpdate } = useSession();
      updateProfile = applyLiveProfileUpdate;
      return null;
    }

    const queryClientWithPerm = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const stewardWithPolicyAuthor = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: baseSession.user.permissions.includes('policies:author')
          ? baseSession.user.permissions
          : [...baseSession.user.permissions, 'policies:author' as const],
      },
    };

    render(
      <QueryClientProvider client={queryClientWithPerm}>
        <SessionProvider initialSession={stewardWithPolicyAuthor}>
          <ProfileUpdater />
          <RulePackEditorDrawer
            open
            mode="edit"
            initialPack={makeRulePack()}
            saving={false}
            serverError={null}
            onClose={() => {}}
            onSubmit={() => {}}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const rule1WithPerm = screen.getByRole('group', { name: 'Rule #1' });
    const newPresetBtn = within(rule1WithPerm).getByRole('button', { name: /new preset/i });
    await user.click(newPresetBtn);
    expect(screen.getByTestId('rule-quick-create-preset-0')).toBeInTheDocument();

    // Revoke policies:author via live session update.
    act(() => {
      updateProfile?.({
        ...stewardWithPolicyAuthor.user,
        permissions: stewardWithPolicyAuthor.user.permissions.filter(
          (p) => p !== 'policies:author',
        ),
      });
    });

    expect(screen.queryByTestId('rule-quick-create-preset-0')).not.toBeInTheDocument();
    expect(within(rule1WithPerm).queryByRole('button', { name: /new preset/i })).toBeNull();
  });

  it('accepts Rust inline flags and Unicode property escapes while rejecting lookarounds and backreferences', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(
      <RulePackEditorDrawer
        open
        mode="create"
        initialPack={null}
        saving={false}
        serverError={null}
        onClose={() => {}}
        onSubmit={onSubmit}
      />,
    );

    expect(
      screen.getByText(/uses rust regex syntax \(case-insensitive by default\)/i),
    ).toBeInTheDocument();

    await user.click(screen.getByLabelText(/pack name/i));
    await user.paste('rust-regex-pack');
    await user.click(screen.getByLabelText(/rule id/i));
    await user.paste('custom.rust_mrn');
    const patternInput = screen.getByLabelText(/regex pattern/i);

    // Lookahead is rejected on blur and blocks submit.
    await user.click(patternInput);
    await user.paste('(?=mrn)mrn_id');
    await user.tab();
    expect(screen.getByText(/lookahead assertions are not supported/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /create rule pack/i }));
    expect(onSubmit).not.toHaveBeenCalled();

    // Lookbehind is rejected on blur.
    await user.clear(patternInput);
    await user.paste('(?<=patient_)id');
    await user.tab();
    expect(screen.getByText(/lookbehind assertions are not supported/i)).toBeInTheDocument();

    // Backreference is rejected on blur.
    await user.clear(patternInput);
    await user.paste('(mrn)_\\1');
    await user.tab();
    expect(
      screen.getByText(/backreferences \(\\1–\\9\) are not supported by rust regex/i),
    ).toBeInTheDocument();

    // Rust inline flags + Unicode property escapes are accepted on blur and submit.
    await user.clear(patternInput);
    await user.paste('(?i)(?:^|_)\\p{L}+_mrn(?:$|_)');
    await user.tab();
    expect(patternInput).not.toHaveAttribute('aria-invalid', 'true');

    await user.click(screen.getByRole('button', { name: /create rule pack/i }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        rules: [
          expect.objectContaining({
            name_pattern: '(?i)(?:^|_)\\p{L}+_mrn(?:$|_)',
          }),
        ],
      }),
    );
  });

  it('loads tokenization keys via useKeys when keys:read is granted, exposes all leaf actions, and submits non-null transform_params', async () => {
    const user = userEvent.setup();
    const workspaceKeys: SecretRef[] = [
      {
        id: 'key-1',
        name: 'patient-token-key',
        purpose: 'tokenization',
        algorithm: 'aes-256-gcm',
        version: 1,
        kek_id: 'dev-kek-01',
        storage_backend: 'internal_envelope',
        created_at: '2026-01-01T00:00:00Z',
        rotated_at: null,
        used_by: [],
      },
      {
        id: 'key-2',
        name: 'source-db-password',
        purpose: 'connector_credential',
        algorithm: 'aes-256-gcm',
        version: 1,
        kek_id: 'dev-kek-01',
        storage_backend: 'internal_envelope',
        created_at: '2026-01-01T00:00:00Z',
        rotated_at: null,
        used_by: [],
      },
    ];
    const createdPreset: TransformPresetRecord = {
      id: '44444444-4444-4444-4444-444444444444',
      name: 'Scramble Clinical MRN',
      description: '',
      action: 'character_scramble',
      key_name: 'patient-token-key',
      transform_params: { consistent: true },
      built_in: false,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-02T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    };

    const createdPayloads: unknown[] = [];
    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/keys`, () => HttpResponse.json(workspaceKeys)),
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        createdPayloads.push(await request.json());
        return HttpResponse.json(createdPreset, { status: 201 });
      }),
    );

    const baseSession = issueMockSession('casey.admin');
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={baseSession}>
          <RulePackEditorDrawer
            open
            mode="edit"
            initialPack={makeRulePack()}
            saving={false}
            serverError={null}
            onClose={() => {}}
            onSubmit={() => {}}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const rule1 = screen.getByRole('group', { name: 'Rule #1' });
    await user.click(within(rule1).getByRole('button', { name: /new preset/i }));
    const quickCard = screen.getByTestId('rule-quick-create-preset-0');

    // Action select exposes all LEAF_COLUMN_ACTIONS and composite-actions hint.
    const actionSelect = within(quickCard).getByLabelText('Action');
    const optionValues = Array.from(actionSelect.querySelectorAll('option')).map(
      (opt) => opt.value,
    );
    expect(optionValues).toEqual([...LEAF_COLUMN_ACTIONS]);
    expect(
      within(quickCard).getByText(/composite json, xml, and regex actions are authored/i),
    ).toBeInTheDocument();

    // Tokenization Key renders as a select populated with tokenization keys only (not connector credentials).
    const initialKeySelect = within(quickCard).getByLabelText('Tokenization Key');
    expect(initialKeySelect.tagName).toBe('SELECT');
    await waitFor(() => {
      expect(
        within(initialKeySelect).getByRole('option', { name: 'patient-token-key' }),
      ).toBeInTheDocument();
    });
    expect(
      within(initialKeySelect).queryByRole('option', { name: 'source-db-password' }),
    ).toBeNull();

    // Switching to character_scramble hides Tokenization Key until Consistent is checked.
    await user.type(within(quickCard).getByLabelText('Preset Name'), 'Scramble Clinical MRN');
    await user.selectOptions(actionSelect, 'character_scramble');
    expect(within(quickCard).queryByLabelText('Tokenization Key')).toBeNull();
    expect(within(quickCard).getByText('Transform parameters')).toBeInTheDocument();

    await user.click(within(quickCard).getByLabelText('Consistent'));
    const scrambleKeySelect = within(quickCard).getByLabelText('Tokenization Key');
    expect(scrambleKeySelect.tagName).toBe('SELECT');
    await user.selectOptions(scrambleKeySelect, 'patient-token-key');

    await user.click(within(quickCard).getByRole('button', { name: /save & bind/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('rule-quick-create-preset-0')).not.toBeInTheDocument();
    });

    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]).toEqual({
      name: 'Scramble Clinical MRN',
      description: '',
      action: 'character_scramble',
      key_name: 'patient-token-key',
      transform_params: { consistent: true },
    });
  });

  it('falls back to a text input for Tokenization Key when keys:read is missing and flushes numeric params on save', async () => {
    const user = userEvent.setup();
    let keysFetchCount = 0;
    const createdPayloads: unknown[] = [];
    const createdPreset: TransformPresetRecord = {
      id: '55555555-5555-5555-5555-555555555555',
      name: 'Shift DOB 45d',
      description: '',
      action: 'date_shift',
      key_name: 'manual-date-key',
      transform_params: { max_days: 45 },
      built_in: false,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-02T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
    };

    server.use(
      http.get(`${API_BASE}/transform-presets`, () => HttpResponse.json([])),
      http.get(`${API_BASE}/keys`, () => {
        keysFetchCount += 1;
        return HttpResponse.json([]);
      }),
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        createdPayloads.push(await request.json());
        return HttpResponse.json(createdPreset, { status: 201 });
      }),
    );

    const baseSession = issueMockSession('alex.steward');
    const noKeysSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: [
          ...baseSession.user.permissions.filter((p) => p !== 'keys:read'),
          ...(baseSession.user.permissions.includes('policies:author')
            ? []
            : (['policies:author'] as const)),
        ],
      },
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider initialSession={noKeysSession}>
          <RulePackEditorDrawer
            open
            mode="edit"
            initialPack={makeRulePack()}
            saving={false}
            serverError={null}
            onClose={() => {}}
            onSubmit={() => {}}
          />
        </SessionProvider>
      </QueryClientProvider>,
    );

    const rule1 = screen.getByRole('group', { name: 'Rule #1' });
    await user.click(within(rule1).getByRole('button', { name: /new preset/i }));
    const quickCard = screen.getByTestId('rule-quick-create-preset-0');

    // Without keys:read, Tokenization Key is a plain text input and /keys is never called.
    const keyInput = within(quickCard).getByLabelText('Tokenization Key');
    expect(keyInput.tagName).toBe('INPUT');
    expect(keysFetchCount).toBe(0);

    await user.type(within(quickCard).getByLabelText('Preset Name'), 'Shift DOB 45d');
    await user.selectOptions(within(quickCard).getByLabelText('Action'), 'date_shift');
    await user.type(within(quickCard).getByLabelText('Tokenization Key'), 'manual-date-key');
    await user.type(within(quickCard).getByLabelText(/max shift/i), '45');

    await user.click(within(quickCard).getByRole('button', { name: /save & bind/i }));
    await waitFor(() => {
      expect(screen.queryByTestId('rule-quick-create-preset-0')).not.toBeInTheDocument();
    });

    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]).toEqual({
      name: 'Shift DOB 45d',
      description: '',
      action: 'date_shift',
      key_name: 'manual-date-key',
      transform_params: { max_days: 45 },
    });
  });

  it('keeps focus on presets Retry while fetching, blocks duplicate retries, and moves focus to the rule preset Select or close button when presetsError clears', async () => {
    const user = userEvent.setup();
    const customPreset: TransformPresetRecord = {
      id: '22222222-2222-2222-2222-222222222222',
      name: 'Tokenize MRN',
      description: 'MRN tokenization',
      action: 'tokenize',
      key_name: 'patient-token-key',
      transform_params: null,
      built_in: false,
      created_by: null,
      updated_by: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };

    let fetchCount = 0;
    const retryGate: { finish: (() => void) | null } = { finish: null };
    server.use(
      http.get(`${API_BASE}/transform-presets`, () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return HttpResponse.json({ message: 'Transient error' }, { status: 500 });
        }
        return new Promise<Response>((resolve) => {
          retryGate.finish = () => {
            resolve(HttpResponse.json([customPreset]));
          };
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const multiRulePack = makeRulePack({
      rules: [
        {
          id: 'custom.member_mrn',
          description: 'Member MRN',
          label: 'phi.direct',
          name_pattern: '(?:^|_)member_mrn(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.9,
          type_match_bonus: 0.05,
        },
        {
          id: 'custom.account_id',
          description: 'Account ID',
          label: 'phi.direct',
          name_pattern: '(?:^|_)account_id(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.9,
          type_match_bonus: 0.05,
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <RulePackEditorDrawer
          open
          mode="edit"
          initialPack={multiRulePack}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={() => {}}
        />
      </QueryClientProvider>,
    );

    const rule2 = screen.getByRole('group', { name: 'Rule #2' });
    const rule2Select = within(rule2).getByLabelText('Recommended Transform Preset');
    const rule2ErrorBanner = await within(rule2).findByTestId('rule-preset-error-1');
    const retryBtn = within(rule2ErrorBanner).getByRole('button', { name: /retry/i });

    retryBtn.focus();
    expect(retryBtn).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(fetchCount).toBe(2);

    await waitFor(() => {
      expect(retryBtn).toHaveAttribute('aria-busy', 'true');
    });
    expect(retryBtn).toHaveTextContent('Retrying…');
    expect(retryBtn).not.toBeDisabled();
    expect(retryBtn).toHaveAttribute('aria-disabled', 'true');
    expect(retryBtn).toHaveFocus();

    // Duplicate activations while fetching must be suppressed.
    await user.click(retryBtn);
    await user.keyboard('{Enter}');
    expect(fetchCount).toBe(2);
    expect(retryBtn).toHaveFocus();

    // When presetsError clears and the banner unmounts, focus moves to Rule #2's preset Select.
    retryGate.finish?.();
    await waitFor(() => {
      expect(within(rule2).queryByTestId('rule-preset-error-1')).not.toBeInTheDocument();
    });
    expect(rule2Select).toHaveFocus();
  });

  it('falls back to the drawer close button when presetsError clears and the retried rule preset Select is unavailable', async () => {
    const user = userEvent.setup();
    let fetchCount = 0;
    const retryGate: { finish: (() => void) | null } = { finish: null };
    server.use(
      http.get(`${API_BASE}/transform-presets`, () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return HttpResponse.json({ message: 'Transient error' }, { status: 500 });
        }
        return new Promise<Response>((resolve) => {
          retryGate.finish = () => {
            resolve(HttpResponse.json([]));
          };
        });
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const multiRulePack = makeRulePack({
      rules: [
        {
          id: 'custom.member_mrn',
          description: 'Member MRN',
          label: 'phi.direct',
          name_pattern: '(?:^|_)member_mrn(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.9,
          type_match_bonus: 0.05,
        },
        {
          id: 'custom.account_id',
          description: 'Account ID',
          label: 'phi.direct',
          name_pattern: '(?:^|_)account_id(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.9,
          type_match_bonus: 0.05,
        },
      ],
    });

    render(
      <QueryClientProvider client={queryClient}>
        <RulePackEditorDrawer
          open
          mode="edit"
          initialPack={multiRulePack}
          saving={false}
          serverError={null}
          onClose={() => {}}
          onSubmit={() => {}}
        />
      </QueryClientProvider>,
    );

    const rule2 = screen.getByRole('group', { name: 'Rule #2' });
    const rule2ErrorBanner = await within(rule2).findByTestId('rule-preset-error-1');
    const retryBtn = within(rule2ErrorBanner).getByRole('button', { name: /retry/i });

    retryBtn.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(retryBtn).toHaveAttribute('aria-busy', 'true');
    });

    // Remove Rule #2 while the retry is in flight, then drop focus to body as if its banner unmounted.
    // Defer ModalDialog's MutationObserver rAF recovery so the banner-clear fallback effect itself is verified deterministically.
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
    try {
      fireEvent.click(within(rule2).getByRole('button', { name: 'Remove rule 2' }));
      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.activeElement).toBe(document.body);

      retryGate.finish?.();
      await waitFor(() => {
        expect(screen.queryByTestId('rule-preset-error-0')).not.toBeInTheDocument();
      });
      expect(screen.getByRole('button', { name: 'Close rule pack editor' })).toHaveFocus();
    } finally {
      rafSpy.mockRestore();
    }
  });

  it('blocks quick-create find_and_replace preset submission when params are invalid and enables it once valid', async () => {
    const user = userEvent.setup();
    const capturedBodies: unknown[] = [];
    server.use(
      http.post(`${API_BASE}/transform-presets`, async ({ request }) => {
        const body = await request.json();
        capturedBodies.push(body);
        return HttpResponse.json(
          {
            id: '00000000-0000-0000-0000-000000000999',
            name: 'Quick Host Rewrite',
            description: '',
            action: 'find_and_replace',
            key_name: null,
            transform_params: {
              find: '(?i)prod\\.example',
              replace: 'staging.example',
              use_regex: true,
            },
            built_in: false,
            created_at: '2026-12-28T00:00:00Z',
            updated_at: '2026-12-28T00:00:00Z',
          },
          { status: 201 },
        );
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    render(
      <LiveAnnouncerProvider>
        <QueryClientProvider client={queryClient}>
          <RulePackEditorDrawer
            open
            mode="edit"
            initialPack={makeRulePack()}
            saving={false}
            serverError={null}
            onClose={() => {}}
            onSubmit={() => {}}
          />
        </QueryClientProvider>
      </LiveAnnouncerProvider>,
    );

    const rule1 = screen.getByRole('group', { name: 'Rule #1' });
    await user.click(within(rule1).getByRole('button', { name: /new preset/i }));
    const quickCard = screen.getByTestId('rule-quick-create-preset-0');

    await user.type(within(quickCard).getByLabelText('Preset Name'), 'Quick Host Rewrite');
    await user.selectOptions(within(quickCard).getByLabelText('Action'), 'find_and_replace');

    const saveBindBtn = within(quickCard).getByRole('button', { name: /save & bind/i });
    const findInput = within(quickCard).getByLabelText('Find');
    const replaceInput = within(quickCard).getByLabelText('Replace');
    const regexCheckbox = within(quickCard).getByLabelText('Use regular expression');

    // Empty find disables Save & Bind immediately.
    expect(saveBindBtn).toBeDisabled();

    // Unsupported backreference keeps Save & Bind disabled.
    await user.click(regexCheckbox);
    fireEvent.change(findInput, { target: { value: '(prod)\\1' } });
    expect(within(quickCard).getByText(/backreferences/i)).toBeInTheDocument();
    expect(saveBindBtn).toBeDisabled();

    // Valid Rust inline-flag regex enables Save & Bind and creates the preset.
    fireEvent.change(findInput, { target: { value: '(?i)prod\\.example' } });
    fireEvent.change(replaceInput, { target: { value: 'staging.example' } });
    expect(saveBindBtn).toBeEnabled();

    await user.click(saveBindBtn);
    await waitFor(() => {
      expect(capturedBodies).toHaveLength(1);
    });
    expect(capturedBodies[0]).toEqual({
      name: 'Quick Host Rewrite',
      description: '',
      action: 'find_and_replace',
      key_name: null,
      transform_params: {
        find: '(?i)prod\\.example',
        replace: 'staging.example',
        use_regex: true,
      },
    });
  });
});
