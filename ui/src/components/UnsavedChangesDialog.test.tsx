import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

function DialogHarness({
  initialSaving = false,
  canSave = true,
  saveDisabledReason,
  onDiscard = vi.fn(),
  onSaveAndContinue = vi.fn(),
}: {
  initialSaving?: boolean;
  canSave?: boolean;
  saveDisabledReason?: string;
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
        title="Unsaved policy changes"
        description={
          <>
            You have unsaved draft edits on <strong>Lower-Env Clinical De-ID</strong>. Save them as
            draft v4, discard them, or stay on this policy?
          </>
        }
        saveLabel="Save as v4 & continue"
        canSave={canSave}
        saveDisabledReason={saveDisabledReason}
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
        title="Unsaved policy changes"
        description="You have unsaved draft edits on Lower-Env Clinical De-ID."
        saveLabel="Save as v4 & continue"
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
        title="Unsaved policy changes"
        description="You have unsaved draft edits on Lower-Env Clinical De-ID."
        saveLabel="Save as v5 & continue"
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
        title="Unsaved policy changes"
        description="You have unsaved draft edits on Lower-Env Clinical De-ID."
        saveLabel="Save as v4 & continue"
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

  it('renders generic copy and disables Save & continue when canSave is false while keeping Stay and Discard available', async () => {
    const user = userEvent.setup();
    const onStay = vi.fn();
    const onDiscard = vi.fn();
    const onSaveAndContinue = vi.fn();

    render(
      <UnsavedChangesDialog
        open
        title="Unsaved role changes"
        description={
          <>
            You have unsaved edits on <strong>Administrator</strong>. Save them, discard them, or
            stay on this role?
          </>
        }
        canSave={false}
        saveDisabledReason="Confirm adding new high-risk permissions before saving."
        saving={false}
        saveError={null}
        onStay={onStay}
        onDiscard={onDiscard}
        onSaveAndContinue={onSaveAndContinue}
      />,
    );

    expect(screen.getByRole('dialog', { name: /unsaved role changes/i })).toBeInTheDocument();
    expect(screen.getByText(/you have unsaved edits on/i)).toBeInTheDocument();
    expect(
      screen.getByText(/confirm adding new high-risk permissions before saving\./i, {
        selector: 'p',
      }),
    ).toBeInTheDocument();

    const saveBtn = screen.getByRole('button', { name: /save & continue/i });
    expect(saveBtn).not.toBeDisabled();
    expect(saveBtn).toHaveAttribute('aria-disabled', 'true');
    expect(saveBtn).toHaveAccessibleDescription(
      'Confirm adding new high-risk permissions before saving.',
    );
    await user.click(saveBtn);
    expect(onSaveAndContinue).not.toHaveBeenCalled();

    const stayBtn = screen.getByRole('button', { name: /^stay$/i });
    const discardBtn = screen.getByRole('button', { name: /discard changes/i });
    expect(stayBtn).toBeEnabled();
    expect(discardBtn).toBeEnabled();

    await user.click(discardBtn);
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it('supports custom discardLabel and saveLabel actions', async () => {
    const user = userEvent.setup();
    const onDiscard = vi.fn();
    const onSaveAndContinue = vi.fn();

    render(
      <UnsavedChangesDialog
        open
        title="Uncopied personal API token"
        description="You have not copied worker-prod yet."
        discardLabel="Leave without copying"
        saveLabel="Copy token & continue"
        saving={false}
        saveError={null}
        onStay={vi.fn()}
        onDiscard={onDiscard}
        onSaveAndContinue={onSaveAndContinue}
      />,
    );

    const discardBtn = screen.getByRole('button', { name: /^leave without copying$/i });
    const saveBtn = screen.getByRole('button', { name: /^copy token & continue$/i });
    expect(discardBtn).toBeVisible();
    expect(saveBtn).toBeVisible();

    await user.click(discardBtn);
    expect(onDiscard).toHaveBeenCalledTimes(1);

    await user.click(saveBtn);
    expect(onSaveAndContinue).toHaveBeenCalledTimes(1);
  });

  it('restores focus to returnFocusRef when the original trigger unmounts before Stay', async () => {
    const user = userEvent.setup();

    function UnmountingTriggerHarness() {
      const [showTrigger, setShowTrigger] = useState(true);
      const [open, setOpen] = useState(false);
      const fallbackRef = useRef<HTMLButtonElement | null>(null);

      return (
        <div>
          <button ref={fallbackRef} type="button">
            Fallback target
          </button>
          {showTrigger && (
            <button
              type="button"
              onClick={() => {
                setShowTrigger(false);
                setOpen(true);
              }}
            >
              Transient trigger
            </button>
          )}
          <UnsavedChangesDialog
            open={open}
            title="Unsaved policy changes"
            description="You have unsaved draft edits."
            saving={false}
            saveError={null}
            returnFocusRef={fallbackRef}
            onStay={() => setOpen(false)}
            onDiscard={() => setOpen(false)}
            onSaveAndContinue={vi.fn()}
          />
        </div>
      );
    }

    render(<UnmountingTriggerHarness />);
    await user.click(screen.getByRole('button', { name: /transient trigger/i }));
    expect(screen.getByRole('button', { name: /^stay$/i })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: /^stay$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /fallback target/i })).toHaveFocus();
  });
});
