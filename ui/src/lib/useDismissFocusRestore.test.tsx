import { useRef, useState, type RefObject } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { restoreFocusOrFallback, useDismissFocusRestore } from './useDismissFocusRestore';

function VisibilityHarness({
  initialVisible = true,
  useReturnRef = true,
  disableTarget = false,
  restoreOnUnmount = false,
}: {
  initialVisible?: boolean;
  useReturnRef?: boolean;
  disableTarget?: boolean;
  restoreOnUnmount?: boolean;
}) {
  const [visible, setVisible] = useState(initialVisible);
  const targetRef = useRef<HTMLButtonElement | null>(null);
  const otherRef = useRef<HTMLButtonElement | null>(null);
  const armFocusRestore = useDismissFocusRestore({
    isVisible: visible,
    returnFocusRef: useReturnRef ? targetRef : undefined,
    restoreOnUnmount,
  });

  return (
    <main id="main-content" tabIndex={-1}>
      <button ref={targetRef} type="button" disabled={disableTarget}>
        Target action
      </button>
      <button ref={otherRef} type="button">
        Other control
      </button>
      <button type="button" onClick={() => setVisible(true)}>
        Show banner
      </button>
      <button type="button" onClick={() => setVisible(false)}>
        Hide unarmed
      </button>
      <button
        type="button"
        onClick={() => {
          armFocusRestore();
          otherRef.current?.focus();
          setVisible(false);
        }}
      >
        Hide armed with focus elsewhere
      </button>
      {visible && (
        <div>
          <button
            type="button"
            onClick={() => {
              armFocusRestore();
              setVisible(false);
            }}
          >
            Dismiss banner
          </button>
        </div>
      )}
    </main>
  );
}

function SelfUnmountingBanner({
  onDismiss,
  returnFocusRef,
  restoreOnUnmount = true,
}: {
  onDismiss: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  restoreOnUnmount?: boolean;
}) {
  const armFocusRestore = useDismissFocusRestore({
    returnFocusRef,
    restoreOnUnmount,
  });

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          armFocusRestore();
          onDismiss();
        }}
      >
        Dismiss card
      </button>
      <button type="button" onClick={onDismiss}>
        Close unarmed
      </button>
    </div>
  );
}

describe('useDismissFocusRestore', () => {
  it('restores focus to returnFocusRef on armed true-to-false visibility transition', async () => {
    const user = userEvent.setup();
    render(<VisibilityHarness />);

    await user.click(screen.getByRole('button', { name: 'Dismiss banner' }));
    expect(screen.getByRole('button', { name: 'Target action' })).toHaveFocus();
  });

  it('does not move focus on an unarmed visibility transition', async () => {
    const user = userEvent.setup();
    render(<VisibilityHarness />);

    const otherButton = screen.getByRole('button', { name: 'Other control' });
    otherButton.focus();
    expect(otherButton).toHaveFocus();

    const hideUnarmed = screen.getByRole('button', { name: 'Hide unarmed' });
    await user.click(hideUnarmed);
    expect(hideUnarmed).toHaveFocus();
  });

  it('preserves activeElement and clears pending flag when focus is already elsewhere on hide', async () => {
    const user = userEvent.setup();
    render(<VisibilityHarness />);

    await user.click(screen.getByRole('button', { name: 'Hide armed with focus elsewhere' }));
    expect(screen.getByRole('button', { name: 'Other control' })).toHaveFocus();

    // Re-show and hide unarmed while focus drops to document.body: pending flag must have been cleared.
    await user.click(screen.getByRole('button', { name: 'Show banner' }));
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    const hideBtn = screen.getByRole('button', { name: 'Hide unarmed' });
    fireEvent.click(hideBtn);
    expect(screen.getByRole('button', { name: 'Target action' })).not.toHaveFocus();
  });

  it('falls back to #main-content when returnFocusRef is omitted, disabled, or detached', async () => {
    const user = userEvent.setup();

    const omitted = render(<VisibilityHarness useReturnRef={false} />);
    await user.click(screen.getByRole('button', { name: 'Dismiss banner' }));
    expect(document.getElementById('main-content')).toHaveFocus();
    omitted.unmount();

    const disabled = render(<VisibilityHarness disableTarget />);
    await user.click(screen.getByRole('button', { name: 'Dismiss banner' }));
    expect(document.getElementById('main-content')).toHaveFocus();
    disabled.unmount();

    render(
      <main id="main-content" tabIndex={-1}>
        <span>Workspace</span>
      </main>,
    );
    const detachedButton = document.createElement('button');
    restoreFocusOrFallback({ current: detachedButton });
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('restores focus on unmount when restoreOnUnmount is true and armed, using the latest returnFocusRef', async () => {
    const user = userEvent.setup();

    function UnmountHarness() {
      const [mounted, setMounted] = useState(true);
      const [useSecondTarget, setUseSecondTarget] = useState(false);
      const firstRef = useRef<HTMLButtonElement | null>(null);
      const secondRef = useRef<HTMLButtonElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <button ref={firstRef} type="button">
            First target
          </button>
          <button ref={secondRef} type="button">
            Second target
          </button>
          <button type="button" onClick={() => setUseSecondTarget(true)}>
            Switch target
          </button>
          {mounted && (
            <SelfUnmountingBanner
              returnFocusRef={useSecondTarget ? secondRef : firstRef}
              onDismiss={() => setMounted(false)}
            />
          )}
        </main>
      );
    }

    render(<UnmountHarness />);
    await user.click(screen.getByRole('button', { name: 'Switch target' }));
    await user.click(screen.getByRole('button', { name: 'Dismiss card' }));
    expect(screen.getByRole('button', { name: 'Second target' })).toHaveFocus();
  });

  it('does not restore focus on unmount when restoreOnUnmount is false (default) or unarmed', async () => {
    const user = userEvent.setup();

    function UnmountGuardHarness({ restoreOnUnmount }: { restoreOnUnmount: boolean }) {
      const [mounted, setMounted] = useState(true);
      const targetRef = useRef<HTMLButtonElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <button ref={targetRef} type="button">
            Target action
          </button>
          {mounted && (
            <SelfUnmountingBanner
              returnFocusRef={targetRef}
              restoreOnUnmount={restoreOnUnmount}
              onDismiss={() => setMounted(false)}
            />
          )}
        </main>
      );
    }

    const optOut = render(<UnmountGuardHarness restoreOnUnmount={false} />);
    await user.click(screen.getByRole('button', { name: 'Dismiss card' }));
    expect(screen.getByRole('button', { name: 'Target action' })).not.toHaveFocus();
    optOut.unmount();

    const unarmed = render(<UnmountGuardHarness restoreOnUnmount />);
    await user.click(screen.getByRole('button', { name: 'Close unarmed' }));
    expect(screen.getByRole('button', { name: 'Target action' })).not.toHaveFocus();
    unarmed.unmount();
  });

  it('returns a referentially stable armFocusRestore callback that does not trigger re-renders', () => {
    const callbacks: (() => void)[] = [];

    function StabilityProbe({ visible }: { visible: boolean }) {
      const armFocusRestore = useDismissFocusRestore({ isVisible: visible });
      callbacks.push(armFocusRestore);
      return <div>{String(visible)}</div>;
    }

    const { rerender } = render(<StabilityProbe visible />);
    const rendersAfterMount = callbacks.length;
    const firstCallback = callbacks[0];
    expect(firstCallback).toBeDefined();
    firstCallback?.();
    expect(callbacks.length).toBe(rendersAfterMount);

    rerender(<StabilityProbe visible={false} />);
    expect(callbacks.length).toBeGreaterThan(rendersAfterMount);
    expect(firstCallback).toBe(callbacks[callbacks.length - 1]);
  });
});
