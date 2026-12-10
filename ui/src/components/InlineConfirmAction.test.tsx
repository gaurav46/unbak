import { useRef, useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { InlineConfirmAction } from './InlineConfirmAction';

function ConfirmListHarness() {
  const [items, setItems] = useState(['alpha', 'beta']);
  const [status, setStatus] = useState<string | null>(null);
  const statusRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  return (
    <div>
      <h2 ref={headingRef} tabIndex={-1}>
        Items
      </h2>
      {status && (
        <div ref={statusRef} tabIndex={-1} role="status">
          {status}
        </div>
      )}
      {items.map((item) => (
        <div key={item} data-testid={`row-${item}`}>
          <span>{item}</span>
          <InlineConfirmAction
            triggerLabel={`Delete ${item}`}
            triggerDisabled={item === 'beta'}
            triggerTitle={item === 'beta' ? 'Protected item' : undefined}
            onConfirm={() => {
              setItems((prev) => prev.filter((x) => x !== item));
              setStatus(`Deleted ${item}`);
            }}
            fallbackFocusRef={headingRef}
          />
        </div>
      ))}
    </div>
  );
}

describe('InlineConfirmAction', () => {
  it('focuses Cancel on open, restores focus to Delete on Cancel or Escape, and preserves disabled state', async () => {
    const user = userEvent.setup();
    render(<ConfirmListHarness />);

    const disabledTrigger = screen.getByRole('button', { name: /delete beta/i });
    expect(disabledTrigger).toBeDisabled();
    expect(disabledTrigger).toHaveAttribute('title', 'Protected item');

    const deleteTrigger = screen.getByRole('button', { name: /delete alpha/i });
    await user.click(deleteTrigger);

    const cancelBtn = screen.getByRole('button', { name: /^cancel$/i });
    expect(cancelBtn).toHaveFocus();

    // Cancel restores focus to Delete trigger.
    await user.click(cancelBtn);
    expect(screen.getByRole('button', { name: /delete alpha/i })).toHaveFocus();

    // Escape restores focus to Delete trigger.
    await user.click(screen.getByRole('button', { name: /delete alpha/i }));
    expect(screen.getByRole('button', { name: /^cancel$/i })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: /delete alpha/i })).toHaveFocus();
  });

  it('moves focus to fallbackFocusRef after confirming removes the row', async () => {
    const user = userEvent.setup();
    render(<ConfirmListHarness />);

    await user.click(screen.getByRole('button', { name: /delete alpha/i }));
    await user.click(screen.getByRole('button', { name: /confirm delete/i }));

    expect(screen.queryByTestId('row-alpha')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /items/i })).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });
});
