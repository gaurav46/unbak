import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

function DialogHarness({
  initialSaving = false,
  onDiscard = vi.fn(),
  onSaveAndContinue = vi.fn(),
}: {
  initialSaving?: boolean;
  onDiscard?: () => void;
  onSaveAndContinue?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(initialSaving);
  const [tick, setTick] = useState(0);

  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open guard
      </button>
      <button type="button" onClick={() => setTick((n) => n + 1)}>
        Re-render parent ({tick})
      </button>
      <button type="button" onClick={() => setSaving((s) => !s)}>
        Toggle saving
      </button>
      <UnsavedChangesDialog
        open={open}
        policyName="Lower-Env Clinical De-ID"
        nextVersion={4}
        saving={saving}
        saveError={null}
        onStay={() => {
          // Intentionally un-memoized inline arrow to verify re-renders never steal focus.
          setOpen(false);
        }}
        onDiscard={() => {
          onDiscard();
          setOpen(false);
        }}
        onSaveAndContinue={onSaveAndContinue}
      />
    </div>
  );
}

describe('UnsavedChangesDialog', () => {
  it('moves focus to Stay on open, traps Tab/Shift+Tab cyclically, and restores focus on Stay/Escape/backdrop', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);

    const trigger = screen.getByRole('button', { name: /open guard/i });
    await user.click(trigger);

    const stayBtn = screen.getByRole('button', { name: /^stay$/i });
    const discardBtn = screen.getByRole('button', { name: /discard changes/i });
    const saveBtn = screen.getByRole('button', { name: /save as v4 & continue/i });
    expect(stayBtn).toHaveFocus();

    // Shift+Tab from first button wraps to last button.
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(saveBtn).toHaveFocus();

    // Tab from last button wraps to first button.
    await user.keyboard('{Tab}');
    expect(stayBtn).toHaveFocus();

    // Tab moves to Discard changes; closing via Escape restores focus to trigger.
    await user.keyboard('{Tab}');
    expect(discardBtn).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-open and close via Stay button -> restores focus to trigger.
    await user.click(trigger);
    expect(screen.getByRole('button', { name: /^stay$/i })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: /^stay$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-open and close via backdrop click -> restores focus to trigger.
    await user.click(trigger);
    const backdrop = screen.getByRole('presentation');
    fireEvent.mouseDown(backdrop);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('does not yank focus back to Stay on parent re-renders with un-memoized onStay', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <UnsavedChangesDialog
        open
        policyName="Lower-Env Clinical De-ID"
        nextVersion={4}
        saving={false}
        saveError={null}
        onStay={() => {}}
        onDiscard={() => {}}
        onSaveAndContinue={() => {}}
      />,
    );

    const discardBtn = screen.getByRole('button', { name: /discard changes/i });
    await user.keyboard('{Tab}');
    expect(discardBtn).toHaveFocus();

    // Re-render with a fresh inline onStay and updated props while open stays true.
    rerender(
      <UnsavedChangesDialog
        open
        policyName="Lower-Env Clinical De-ID"
        nextVersion={5}
        saving={false}
        saveError="Transient error"
        onStay={() => {}}
        onDiscard={() => {}}
        onSaveAndContinue={() => {}}
      />,
    );

    expect(discardBtn).toHaveFocus();
  });

  it('prevents Escape/backdrop dismiss and keeps Tab trapped while saving', async () => {
    const user = userEvent.setup();
    const onStay = vi.fn();
    render(
      <UnsavedChangesDialog
        open
        policyName="Lower-Env Clinical De-ID"
        nextVersion={4}
        saving
        saveError={null}
        onStay={onStay}
        onDiscard={vi.fn()}
        onSaveAndContinue={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog');
    await user.keyboard('{Escape}');
    fireEvent.mouseDown(screen.getByRole('presentation'));
    expect(onStay).not.toHaveBeenCalled();

    await user.keyboard('{Tab}');
    expect(dialog).toHaveFocus();
  });
});
