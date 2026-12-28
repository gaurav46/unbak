import { useRef, useState, type RefObject } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  restoreFocusOrFallback,
  useDismissFocusRestore,
  useListRemovalFocus,
  useListReorderFocus,
} from './useDismissFocusRestore';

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
  fallbackRef,
  fallbackToMainContent,
  restoreOnUnmount = true,
}: {
  onDismiss: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  fallbackRef?: RefObject<HTMLElement | null>;
  fallbackToMainContent?: boolean;
  restoreOnUnmount?: boolean;
}) {
  const armFocusRestore = useDismissFocusRestore({
    returnFocusRef,
    fallbackRef,
    fallbackToMainContent,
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
    expect(firstCallback).toBe(callbacks.at(-1));
  });

  it('uses fallbackRef when returnFocusRef is disabled and skips #main-content when fallbackToMainContent is false', async () => {
    const user = userEvent.setup();

    function ModalDismissHarness({
      disableFallback = false,
      fallbackToMainContent = false,
    }: {
      disableFallback?: boolean;
      fallbackToMainContent?: boolean;
    }) {
      const [visible, setVisible] = useState(true);
      const cancelRef = useRef<HTMLButtonElement | null>(null);
      const headingRef = useRef<HTMLHeadingElement | null>(null);
      const armFocusRestore = useDismissFocusRestore({
        isVisible: visible,
        returnFocusRef: cancelRef,
        fallbackRef: headingRef,
        fallbackToMainContent,
      });

      return (
        <main id="main-content" tabIndex={-1}>
          <div role="dialog" aria-label="Sample modal">
            <h2 ref={headingRef} tabIndex={disableFallback ? undefined : -1}>
              Modal title
            </h2>
            {visible && (
              <button
                type="button"
                onClick={() => {
                  armFocusRestore();
                  setVisible(false);
                }}
              >
                Retry action
              </button>
            )}
            <button ref={cancelRef} type="button" disabled>
              Cancel
            </button>
          </div>
        </main>
      );
    }

    const withFallback = render(<ModalDismissHarness />);
    await user.click(screen.getByRole('button', { name: 'Retry action' }));
    expect(screen.getByRole('heading', { name: 'Modal title' })).toHaveFocus();
    withFallback.unmount();

    const modalSafe = render(<ModalDismissHarness disableFallback fallbackToMainContent={false} />);
    await user.click(screen.getByRole('button', { name: 'Retry action' }));
    expect(document.getElementById('main-content')).not.toHaveFocus();
    modalSafe.unmount();
  });

  it('respects fallbackRef and fallbackToMainContent: false on unmount when restoreOnUnmount is true', async () => {
    const user = userEvent.setup();

    function UnmountModalHarness({
      disableFallback = false,
      fallbackToMainContent = false,
    }: {
      disableFallback?: boolean;
      fallbackToMainContent?: boolean;
    }) {
      const [mounted, setMounted] = useState(true);
      const cancelRef = useRef<HTMLButtonElement | null>(null);
      const headingRef = useRef<HTMLHeadingElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <div role="dialog" aria-label="Unmount modal">
            <h2 ref={headingRef} tabIndex={disableFallback ? undefined : -1}>
              Unmount heading
            </h2>
            {mounted && (
              <SelfUnmountingBanner
                returnFocusRef={cancelRef}
                fallbackRef={headingRef}
                fallbackToMainContent={fallbackToMainContent}
                onDismiss={() => setMounted(false)}
              />
            )}
            <button ref={cancelRef} type="button" disabled>
              Cancel
            </button>
          </div>
        </main>
      );
    }

    const withFallback = render(<UnmountModalHarness />);
    await user.click(screen.getByRole('button', { name: 'Dismiss card' }));
    expect(screen.getByRole('heading', { name: 'Unmount heading' })).toHaveFocus();
    withFallback.unmount();

    const noMainEscape = render(
      <UnmountModalHarness disableFallback fallbackToMainContent={false} />,
    );
    await user.click(screen.getByRole('button', { name: 'Dismiss card' }));
    expect(document.getElementById('main-content')).not.toHaveFocus();
    noMainEscape.unmount();
  });

  it('invokes onFallbackFocus when returnFocusRef and fallbackRef are unavailable', async () => {
    const user = userEvent.setup();

    function InnerBanner({
      onFallbackFocus,
      onDismiss,
    }: {
      onFallbackFocus: () => boolean;
      onDismiss: () => void;
    }) {
      const armFocusRestore = useDismissFocusRestore({
        onFallbackFocus,
        fallbackToMainContent: false,
        restoreOnUnmount: true,
      });

      return (
        <button
          type="button"
          onClick={() => {
            armFocusRestore();
            onDismiss();
          }}
        >
          Dismiss inner
        </button>
      );
    }

    function CustomFallbackHarness() {
      const [mounted, setMounted] = useState(true);
      const modalCloseRef = useRef<HTMLButtonElement | null>(null);

      return (
        <main id="main-content" tabIndex={-1}>
          <div role="dialog" aria-label="Custom fallback modal">
            <button ref={modalCloseRef} type="button">
              Modal close
            </button>
            {mounted && (
              <InnerBanner
                onFallbackFocus={() => {
                  modalCloseRef.current?.focus();
                  return document.activeElement === modalCloseRef.current;
                }}
                onDismiss={() => setMounted(false)}
              />
            )}
          </div>
        </main>
      );
    }

    render(<CustomFallbackHarness />);
    await user.click(screen.getByRole('button', { name: 'Dismiss inner' }));
    expect(screen.getByRole('button', { name: 'Modal close' })).toHaveFocus();
  });

  it('restores focus when the active control becomes natively disabled or aria-disabled on hide', async () => {
    const user = userEvent.setup();

    function DisabledActiveHarness({ softDisable = false }: { softDisable?: boolean }) {
      const [dirty, setDirty] = useState(true);
      const submitRef = useRef<HTMLButtonElement | null>(null);
      const armFocusRestore = useDismissFocusRestore({
        isVisible: dirty,
        returnFocusRef: submitRef,
      });

      return (
        <main id="main-content" tabIndex={-1}>
          <button
            type="button"
            disabled={!softDisable && !dirty}
            aria-disabled={softDisable && !dirty ? 'true' : undefined}
            onClick={() => {
              armFocusRestore();
              setDirty(false);
            }}
          >
            Save draft
          </button>
          <button ref={submitRef} type="button" disabled={dirty}>
            Submit for Approval
          </button>
        </main>
      );
    }

    const nativeDisabled = render(<DisabledActiveHarness />);
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(screen.getByRole('button', { name: 'Submit for Approval' })).toHaveFocus();
    nativeDisabled.unmount();

    const ariaDisabled = render(<DisabledActiveHarness softDisable />);
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(screen.getByRole('button', { name: 'Submit for Approval' })).toHaveFocus();
    ariaDisabled.unmount();
  });
});

interface ListHarnessItem {
  id: string;
  label: string;
  disabled?: boolean;
}

function ListRemovalHarness({
  initialItems,
  disableFallback = false,
  useOrderedFallbacks = false,
  fallbackToMainContent = true,
}: {
  initialItems: readonly ListHarnessItem[];
  disableFallback?: boolean;
  useOrderedFallbacks?: boolean;
  fallbackToMainContent?: boolean;
}) {
  const [items, setItems] = useState<readonly ListHarnessItem[]>(initialItems);
  const primaryFallbackRef = useRef<HTMLButtonElement | null>(null);
  const secondaryFallbackRef = useRef<HTMLButtonElement | null>(null);
  const otherRef = useRef<HTMLButtonElement | null>(null);

  const { armRemovalFocus, getItemRef } = useListRemovalFocus({
    itemCount: items.length,
    fallbackRef: useOrderedFallbacks ? undefined : primaryFallbackRef,
    fallbackRefs: useOrderedFallbacks ? [primaryFallbackRef, secondaryFallbackRef] : undefined,
    fallbackToMainContent,
  });

  return (
    <main id="main-content" tabIndex={-1}>
      <button ref={primaryFallbackRef} type="button" disabled={disableFallback}>
        Primary fallback
      </button>
      <button ref={secondaryFallbackRef} type="button">
        Secondary fallback
      </button>
      <button ref={otherRef} type="button">
        Other control
      </button>
      <button
        type="button"
        onClick={() => {
          setItems((prev) => prev.slice(1));
        }}
      >
        Remove first unarmed
      </button>
      <ul>
        {items.map((item, idx) => (
          <li key={item.id}>
            <button
              ref={getItemRef(idx)}
              type="button"
              disabled={item.disabled}
              onClick={() => {
                armRemovalFocus(idx);
                setItems((prev) => prev.filter((candidate) => candidate.id !== item.id));
              }}
            >
              Remove {item.label}
            </button>
          </li>
        ))}
      </ul>
    </main>
  );
}

describe('useListRemovalFocus', () => {
  it('moves focus to the surviving item at the same index when removing a middle item', async () => {
    const user = userEvent.setup();
    render(
      <ListRemovalHarness
        initialItems={[
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
          { id: 'c', label: 'Gamma' },
        ]}
      />,
    );

    const removeBeta = screen.getByRole('button', { name: 'Remove Beta' });
    removeBeta.focus();
    expect(removeBeta).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Remove Gamma' })).toHaveFocus();
  });

  it('moves focus to the preceding item when removing the last item', async () => {
    const user = userEvent.setup();
    render(
      <ListRemovalHarness
        initialItems={[
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
          { id: 'c', label: 'Gamma' },
        ]}
      />,
    );

    const removeGamma = screen.getByRole('button', { name: 'Remove Gamma' });
    removeGamma.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Remove Beta' })).toHaveFocus();
  });

  it('moves focus to fallbackRef when the last remaining item is removed', async () => {
    const user = userEvent.setup();
    render(<ListRemovalHarness initialItems={[{ id: 'a', label: 'Alpha' }]} />);

    const removeAlpha = screen.getByRole('button', { name: 'Remove Alpha' });
    removeAlpha.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Primary fallback' })).toHaveFocus();
  });

  it('skips disabled item and fallback targets in deterministic order', async () => {
    const user = userEvent.setup();
    const first = render(
      <ListRemovalHarness
        initialItems={[
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
          { id: 'c', label: 'Gamma', disabled: true },
        ]}
      />,
    );

    // Removing Beta: Gamma shifts into index 1 but is disabled, so focus skips to Alpha (index 0).
    const removeBeta = screen.getByRole('button', { name: 'Remove Beta' });
    removeBeta.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Remove Alpha' })).toHaveFocus();
    first.unmount();

    // Ordered fallbackRefs: Primary fallback is disabled, so focus moves to Secondary fallback.
    render(
      <ListRemovalHarness
        initialItems={[{ id: 'a', label: 'Alpha' }]}
        disableFallback
        useOrderedFallbacks
      />,
    );
    const removeAlpha = screen.getByRole('button', { name: 'Remove Alpha' });
    removeAlpha.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Secondary fallback' })).toHaveFocus();
  });

  it('falls back to #main-content by default, but never leaves a modal when fallbackToMainContent is false', async () => {
    const user = userEvent.setup();

    const defaultFallback = render(
      <ListRemovalHarness initialItems={[{ id: 'a', label: 'Alpha' }]} disableFallback />,
    );
    const removeDefault = screen.getByRole('button', { name: 'Remove Alpha' });
    removeDefault.focus();
    await user.keyboard('{Enter}');
    expect(document.getElementById('main-content')).toHaveFocus();
    defaultFallback.unmount();

    render(
      <ListRemovalHarness
        initialItems={[{ id: 'a', label: 'Alpha' }]}
        disableFallback
        fallbackToMainContent={false}
      />,
    );
    const removeModalSafe = screen.getByRole('button', { name: 'Remove Alpha' });
    removeModalSafe.focus();
    await user.keyboard('{Enter}');
    expect(document.getElementById('main-content')).not.toHaveFocus();
  });

  it('does not move focus on unarmed removals or when focus is already on another valid control', async () => {
    const user = userEvent.setup();
    render(
      <ListRemovalHarness
        initialItems={[
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
        ]}
      />,
    );

    const removeUnarmed = screen.getByRole('button', { name: 'Remove first unarmed' });
    await user.click(removeUnarmed);
    expect(removeUnarmed).toHaveFocus();
  });

  it('restores focus to fallback when the focused delete button stays mounted but becomes disabled', async () => {
    const user = userEvent.setup();

    function MinOneListHarness() {
      const [items, setItems] = useState(['First', 'Second']);
      const addRef = useRef<HTMLButtonElement | null>(null);
      const { armRemovalFocus, getItemRef } = useListRemovalFocus({
        itemCount: items.length,
        fallbackRef: addRef,
        fallbackToMainContent: false,
      });

      return (
        <div role="dialog" aria-label="Rule editor">
          <button ref={addRef} type="button">
            Add rule
          </button>
          {items.map((label, idx) => (
            <button
              key={`slot-${idx}`}
              ref={getItemRef(idx)}
              type="button"
              disabled={items.length <= 1}
              onClick={() => {
                armRemovalFocus(idx);
                setItems((prev) => prev.filter((_, i) => i !== idx));
              }}
            >
              Delete {label}
            </button>
          ))}
        </div>
      );
    }

    render(<MinOneListHarness />);
    const deleteFirst = screen.getByRole('button', { name: 'Delete First' });
    deleteFirst.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Add rule' })).toHaveFocus();
  });

  it('uses updated fallbackRef on same-commit prop changes when restoring focus', async () => {
    const user = userEvent.setup();

    function SameCommitFallbackHarness() {
      const [items, setItems] = useState(['Only']);
      const [useSecondFallback, setUseSecondFallback] = useState(false);
      const firstFallbackRef = useRef<HTMLButtonElement | null>(null);
      const secondFallbackRef = useRef<HTMLButtonElement | null>(null);
      const { armRemovalFocus, getItemRef } = useListRemovalFocus({
        itemCount: items.length,
        fallbackRef: useSecondFallback ? secondFallbackRef : firstFallbackRef,
        fallbackToMainContent: false,
      });

      return (
        <div>
          <button ref={firstFallbackRef} type="button">
            First fallback
          </button>
          <button ref={secondFallbackRef} type="button">
            Second fallback
          </button>
          {items.map((label, idx) => (
            <button
              key={label}
              ref={getItemRef(idx)}
              type="button"
              onClick={() => {
                armRemovalFocus(idx);
                setUseSecondFallback(true);
                setItems([]);
              }}
            >
              Remove {label}
            </button>
          ))}
        </div>
      );
    }

    render(<SameCommitFallbackHarness />);
    const removeBtn = screen.getByRole('button', { name: 'Remove Only' });
    removeBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Second fallback' })).toHaveFocus();
  });
});

function ListReorderHarness({
  initialItems,
  keyMode = 'stable',
  disableTargetMoveButtons = false,
  disableItemFallback = false,
  fallbackToMainContent = true,
}: {
  initialItems: readonly ListHarnessItem[];
  keyMode?: 'stable' | 'index';
  disableTargetMoveButtons?: boolean;
  disableItemFallback?: boolean;
  fallbackToMainContent?: boolean;
}) {
  const [items, setItems] = useState<readonly ListHarnessItem[]>(initialItems);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const { queueReorderFocus, getButtonRef, getItemFallbackRef } = useListReorderFocus({
    fallbackRef: disableItemFallback ? undefined : addRef,
    fallbackToMainContent,
  });

  function move(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    queueReorderFocus(target, delta === -1 ? 'up' : 'down');
    setItems((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      if (!item) return prev;
      copy.splice(target, 0, item);
      return copy;
    });
  }

  return (
    <main id="main-content" tabIndex={-1}>
      <button ref={addRef} type="button" disabled={disableItemFallback}>
        Add item
      </button>
      <ol>
        {items.map((item, idx) => (
          <li key={keyMode === 'stable' ? item.id : `slot-${idx}`}>
            <button
              ref={getButtonRef(idx, 'up')}
              type="button"
              disabled={idx === 0 || (disableTargetMoveButtons && idx === 0)}
              onClick={() => move(idx, -1)}
            >
              Move {idx + 1} up
            </button>
            <button
              ref={getButtonRef(idx, 'down')}
              type="button"
              disabled={idx === items.length - 1 || (disableTargetMoveButtons && idx === 0)}
              onClick={() => move(idx, 1)}
            >
              Move {idx + 1} down
            </button>
            <button ref={getItemFallbackRef(idx)} type="button" disabled={disableItemFallback}>
              Remove {idx + 1}
            </button>
          </li>
        ))}
      </ol>
    </main>
  );
}

describe('useListReorderFocus', () => {
  it('moves focus to the opposite move button at top and bottom boundaries in a stable-keyed list', async () => {
    const user = userEvent.setup();
    render(
      <ListReorderHarness
        initialItems={[
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
        ]}
      />,
    );

    const move2Up = screen.getByRole('button', { name: 'Move 2 up' });
    move2Up.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Move 1 down' })).toHaveFocus();

    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Move 2 up' })).toHaveFocus();
  });

  it('keeps focus on the same-direction move button during mid-list moves in stable and index-keyed lists', async () => {
    const user = userEvent.setup();

    for (const keyMode of ['stable', 'index'] as const) {
      const rendered = render(
        <ListReorderHarness
          keyMode={keyMode}
          initialItems={[
            { id: 'a', label: 'Alpha' },
            { id: 'b', label: 'Beta' },
            { id: 'c', label: 'Gamma' },
          ]}
        />,
      );

      // Move item 3 up to middle (index 1): same-direction up button stays focused.
      const move3Up = screen.getByRole('button', { name: 'Move 3 up' });
      move3Up.focus();
      await user.keyboard('{Enter}');
      expect(screen.getByRole('button', { name: 'Move 2 up' })).toHaveFocus();

      // Move item 2 up to top (index 0): up button disables, so focus moves to Move 1 down.
      await user.keyboard('{Enter}');
      expect(screen.getByRole('button', { name: 'Move 1 down' })).toHaveFocus();

      // Move item 1 down to middle (index 1): same-direction down button stays focused.
      await user.keyboard(' ');
      expect(screen.getByRole('button', { name: 'Move 2 down' })).toHaveFocus();

      rendered.unmount();
    }
  });

  it('falls back to the item fallback control and then #main-content when target move buttons are disabled', async () => {
    const user = userEvent.setup();

    const withItemFallback = render(
      <ListReorderHarness
        initialItems={[
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
        ]}
        disableTargetMoveButtons
      />,
    );
    const move2Up = screen.getByRole('button', { name: 'Move 2 up' });
    move2Up.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Remove 1' })).toHaveFocus();
    withItemFallback.unmount();

    const withMainFallback = render(
      <ListReorderHarness
        initialItems={[
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
        ]}
        disableTargetMoveButtons
        disableItemFallback
      />,
    );
    screen.getByRole('button', { name: 'Move 2 up' }).focus();
    await user.keyboard('{Enter}');
    expect(document.getElementById('main-content')).toHaveFocus();
    withMainFallback.unmount();

    render(
      <ListReorderHarness
        initialItems={[
          { id: 'a', label: 'Alpha' },
          { id: 'b', label: 'Beta' },
        ]}
        disableTargetMoveButtons
        disableItemFallback
        fallbackToMainContent={false}
      />,
    );
    screen.getByRole('button', { name: 'Move 2 up' }).focus();
    await user.keyboard('{Enter}');
    expect(document.getElementById('main-content')).not.toHaveFocus();
  });
});
