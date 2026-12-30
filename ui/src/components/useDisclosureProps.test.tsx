import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { useDisclosureProps } from './useDisclosureProps';

function SinglePanelHarness({
  initialOpen = false,
  panelId,
  hasPopup,
}: {
  initialOpen?: boolean;
  panelId?: string;
  hasPopup?: 'dialog' | 'menu' | 'listbox';
}) {
  const [open, setOpen] = useState(initialOpen);
  const { triggerProps, panelProps } = useDisclosureProps({ open, panelId, hasPopup });

  return (
    <div>
      <button {...triggerProps} type="button" onClick={() => setOpen((prev) => !prev)}>
        Toggle details
      </button>
      {open && <div {...panelProps}>Expanded content</div>}
    </div>
  );
}

function MultiTargetHarness({
  initialOpen = false,
  mountedIds,
}: {
  initialOpen?: boolean;
  mountedIds: readonly string[];
}) {
  const [open, setOpen] = useState(initialOpen);
  const { triggerProps } = useDisclosureProps({ open, controlledIds: mountedIds });

  return (
    <div>
      <button {...triggerProps} type="button" onClick={() => setOpen((prev) => !prev)}>
        Toggle group
      </button>
      {open &&
        mountedIds
          .filter((id) => id.trim().length > 0)
          .map((id) => (
            <div key={id} id={id}>
              Row {id}
            </div>
          ))}
    </div>
  );
}

describe('useDisclosureProps', () => {
  it('omits aria-controls while collapsed and links to a generated panel id when expanded', async () => {
    const user = userEvent.setup();
    render(<SinglePanelHarness />);

    const trigger = screen.getByRole('button', { name: 'Toggle details' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');
    expect(trigger).not.toHaveAttribute('aria-haspopup');

    await user.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const controlsId = trigger.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const panel = document.getElementById(controlsId!);
    expect(panel).toBeInTheDocument();
    expect(panel).toHaveTextContent('Expanded content');

    await user.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');
  });

  it('uses an explicit panelId and optional aria-haspopup when provided', () => {
    render(<SinglePanelHarness initialOpen panelId="custom-dialog-panel" hasPopup="dialog" />);

    const trigger = screen.getByRole('button', { name: 'Toggle details' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('aria-controls', 'custom-dialog-panel');
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(document.getElementById('custom-dialog-panel')).toHaveTextContent('Expanded content');
  });

  it('joins mounted multi-target IDs when expanded and omits aria-controls when none are mounted', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<MultiTargetHarness mountedIds={['row-1', '  ', 'row-2']} />);

    const trigger = screen.getByRole('button', { name: 'Toggle group' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).not.toHaveAttribute('aria-controls');

    await user.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('aria-controls', 'row-1 row-2');
    for (const id of trigger.getAttribute('aria-controls')!.split(/\s+/)) {
      expect(document.getElementById(id)).toBeInTheDocument();
    }

    // When virtualized child rows scroll out of view, aria-controls is omitted rather than dangling.
    rerender(<MultiTargetHarness mountedIds={[]} />);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).not.toHaveAttribute('aria-controls');
  });
});
