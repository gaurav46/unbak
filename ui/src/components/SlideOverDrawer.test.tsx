import { useRef, useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SlideOverDrawer } from './SlideOverDrawer';

describe('SlideOverDrawer', () => {
  it('applies the semantic slide-over scrim and panel framing by default', () => {
    render(
      <SlideOverDrawer open onClose={() => {}} labelledBy="drawer-title">
        <h2 id="drawer-title">Drawer Title</h2>
        <p>Drawer body</p>
      </SlideOverDrawer>,
    );

    const backdrop = screen.getByRole('presentation');
    expect(backdrop).toHaveClass(
      'fixed',
      'inset-0',
      'z-50',
      'flex',
      'justify-end',
      'bg-scrim/40',
      'dark:bg-scrim/60',
    );
    expect(backdrop).not.toHaveClass('bg-slate-900/25');
    expect(backdrop).not.toHaveClass('bg-slate-900/40');

    const dialog = screen.getByRole('dialog', { name: 'Drawer Title' });
    expect(dialog).toHaveClass(
      'flex',
      'h-full',
      'w-full',
      'max-w-[460px]',
      'flex-col',
      'border-l',
      'border-outline',
      'bg-white',
      'shadow-2xl',
    );
  });

  it('merges custom widthClassName and panelClassName onto the dialog panel', () => {
    render(
      <SlideOverDrawer
        open
        onClose={() => {}}
        labelledBy="drawer-title"
        widthClassName="max-w-[540px]"
        panelClassName="custom-panel"
        dialogTestId="custom-drawer"
      >
        <h2 id="drawer-title">Wide Drawer</h2>
      </SlideOverDrawer>,
    );

    const dialog = screen.getByTestId('custom-drawer');
    expect(dialog).toHaveClass('max-w-[540px]', 'custom-panel', 'border-l', 'border-outline');
    expect(dialog).not.toHaveClass('max-w-[460px]');
  });

  it('forwards ModalDialog accessibility, slot, form, preventClose, and focus restoration props', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: React.SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
    });

    function Harness({ preventClose = false }: { preventClose?: boolean }) {
      const [open, setOpen] = useState(false);
      const inputRef = useRef<HTMLInputElement | null>(null);
      const restoreFocusRef = useRef(true);

      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open Drawer
          </button>
          <SlideOverDrawer
            open={open}
            onClose={() => setOpen(false)}
            labelledBy="slot-drawer-title"
            describedBy="slot-drawer-desc"
            initialFocusRef={inputRef}
            restoreFocusRef={restoreFocusRef}
            preventClose={preventClose}
            dialogTestId="slot-drawer"
            bodyClassName="custom-body"
            bodyAriaLabel="Drawer form fields"
            formProps={{ noValidate: true, onSubmit }}
            header={
              <div>
                <h2 id="slot-drawer-title">Slotted Drawer</h2>
                <p id="slot-drawer-desc">Drawer description</p>
              </div>
            }
            footer={<button type="submit">Save Drawer</button>}
          >
            <input ref={inputRef} aria-label="Rule name" defaultValue="mrn" />
          </SlideOverDrawer>
        </div>
      );
    }

    const { rerender } = render(<Harness preventClose />);
    const trigger = screen.getByRole('button', { name: 'Open Drawer' });
    await user.click(trigger);

    const dialog = screen.getByTestId('slot-drawer');
    expect(dialog).toHaveAttribute('aria-labelledby', 'slot-drawer-title');
    expect(dialog).toHaveAttribute('aria-describedby', 'slot-drawer-desc');
    expect(screen.getByRole('textbox', { name: 'Rule name' })).toHaveFocus();

    const scrollBody = screen.getByRole('region', { name: 'Drawer form fields' });
    expect(scrollBody).toHaveClass('custom-body');

    await user.click(screen.getByRole('button', { name: 'Save Drawer' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // preventClose blocks Escape and backdrop click
    await user.keyboard('{Escape}');
    expect(screen.getByTestId('slot-drawer')).toBeInTheDocument();
    await user.click(screen.getByRole('presentation'));
    expect(screen.getByTestId('slot-drawer')).toBeInTheDocument();

    // Clearing preventClose allows Escape dismissal and restores focus to trigger
    rerender(<Harness preventClose={false} />);
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('slot-drawer')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('returns null when open is false', () => {
    render(
      <SlideOverDrawer open={false} onClose={() => {}} labelledBy="closed-title">
        <h2 id="closed-title">Closed Drawer</h2>
      </SlideOverDrawer>,
    );

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('presentation')).not.toBeInTheDocument();
  });
});
