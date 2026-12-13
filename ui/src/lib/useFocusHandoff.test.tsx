import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { useFocusHandoff } from './useFocusHandoff';

function DeferredListHarness() {
  const [items, setItems] = useState(['item-1', 'item-2']);
  const focusHandoff = useFocusHandoff([items]);

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          focusHandoff.requestFocus(['item-2', 'empty', 'fallback']);
          setItems(['item-2']);
        }}
      >
        Remove first
      </button>
      <button
        type="button"
        onClick={() => {
          focusHandoff.requestFocus(['empty', 'fallback'], { waitForRemoval: ['item-2'] });
        }}
      >
        Queue empty focus
      </button>
      <button type="button" onClick={() => setItems([])}>
        Commit empty refresh
      </button>
      <button type="button" onClick={() => focusHandoff.cancelFocus()}>
        Cancel pending
      </button>

      <div ref={focusHandoff.register('fallback')} tabIndex={-1}>
        Fallback landmark
      </div>

      {items.length === 0 ? (
        <h2 ref={focusHandoff.register('empty')} tabIndex={-1}>
          Empty state heading
        </h2>
      ) : (
        items.map((id) => (
          <h2 key={id} ref={focusHandoff.register(id)} tabIndex={-1}>
            Heading {id}
          </h2>
        ))
      )}
    </div>
  );
}

describe('useFocusHandoff', () => {
  it('moves focus to the next registered heading immediately when available', async () => {
    const user = userEvent.setup();
    render(<DeferredListHarness />);

    await user.click(screen.getByRole('button', { name: 'Remove first' }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Heading item-2' }));
  });

  it('defers focus across query refresh until removed items unmount and empty heading mounts', async () => {
    const user = userEvent.setup();
    render(<DeferredListHarness />);

    await user.click(screen.getByRole('button', { name: 'Remove first' }));
    await user.click(screen.getByRole('button', { name: 'Queue empty focus' }));
    // Still mounted -> does not jump to fallback prematurely.
    expect(document.activeElement).not.toBe(screen.getByText('Fallback landmark'));

    await user.click(screen.getByRole('button', { name: 'Commit empty refresh' }));
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Empty state heading' }),
    );
  });

  it('cancels a pending focus handoff when cancelFocus is called', async () => {
    const user = userEvent.setup();
    render(<DeferredListHarness />);

    await user.click(screen.getByRole('button', { name: 'Remove first' }));
    await user.click(screen.getByRole('button', { name: 'Queue empty focus' }));
    await user.click(screen.getByRole('button', { name: 'Cancel pending' }));
    const commitBtn = screen.getByRole('button', { name: 'Commit empty refresh' });
    await user.click(commitBtn);

    expect(document.activeElement).toBe(commitBtn);
  });

  it('returns a referentially stable handle across re-renders', () => {
    const handles: ReturnType<typeof useFocusHandoff>[] = [];
    function StabilityProbe({ value }: { value: number }) {
      const handle = useFocusHandoff([value]);
      handles.push(handle);
      return <div>{value}</div>;
    }

    const { rerender } = render(<StabilityProbe value={1} />);
    rerender(<StabilityProbe value={2} />);
    expect(handles.length).toBeGreaterThanOrEqual(2);
    expect(handles[0]).toBe(handles[1]);
  });
});
