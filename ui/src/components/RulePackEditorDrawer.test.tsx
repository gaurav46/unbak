import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { RulePackEditorDrawer } from './RulePackEditorDrawer';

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
});
