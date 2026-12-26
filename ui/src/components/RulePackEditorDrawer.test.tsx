import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ClassificationRulePackRecord } from '../api/types';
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

    // While saving, all footer actions are disabled.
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
    expect(screen.getByRole('button', { name: /saving…/i })).toBeDisabled();
  });
});
