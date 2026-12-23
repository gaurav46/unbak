import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import { useDismissiblePopover } from './useDismissiblePopover';

const ENABLED_MENU_ITEM_SELECTOR = '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])';

export interface UseMenuButtonOptions {
  /** Optional external ref callback forwarded whenever the trigger element mounts or unmounts. */
  onTriggerRef?: (el: HTMLButtonElement | null) => void;
}

export interface UseMenuButtonResult {
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  close: () => void;
  containerRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  setTriggerRef: (el: HTMLButtonElement | null) => void;
  menuRef: RefObject<HTMLDivElement | null>;
  handleTriggerClick: () => void;
  handleTriggerKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  handleMenuKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

/**
 * Shared state, WAI-ARIA keyboard navigation, and popover dismissal hook for `role="menu"` buttons.
 *
 * Delegates outside `mousedown`, document-level `Escape` (with trigger focus restoration),
 * `focusin` containment, and initial open focus to `useDismissiblePopover`.
 */
export function useMenuButton(options: UseMenuButtonOptions = {}): UseMenuButtonResult {
  const { onTriggerRef } = options;
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const focusTargetOnOpenRef = useRef<'first' | 'last'>('first');

  const close = useCallback(() => {
    setOpen(false);
  }, []);

  const setTriggerRef = useCallback(
    (el: HTMLButtonElement | null) => {
      triggerRef.current = el;
      onTriggerRef?.(el);
    },
    [onTriggerRef],
  );

  const getEnabledItems = useCallback((): HTMLElement[] => {
    const menu = menuRef.current;
    if (!menu) return [];
    return Array.from(menu.querySelectorAll<HTMLElement>(ENABLED_MENU_ITEM_SELECTOR));
  }, []);

  useDismissiblePopover({
    open,
    onDismiss: close,
    containerRef,
    triggerRef,
    onOpenFocus: () => {
      const items = getEnabledItems();
      if (items.length > 0) {
        const target = focusTargetOnOpenRef.current === 'last' ? items[items.length - 1] : items[0];
        target?.focus();
      } else {
        menuRef.current?.focus();
      }
    },
  });

  const handleTriggerClick = useCallback(() => {
    focusTargetOnOpenRef.current = 'first';
    setOpen((prev) => !prev);
  }, []);

  const handleTriggerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        focusTargetOnOpenRef.current = 'first';
        if (open) {
          const items = getEnabledItems();
          if (items.length > 0) {
            items[0]?.focus();
          } else {
            menuRef.current?.focus();
          }
        } else {
          setOpen(true);
        }
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        focusTargetOnOpenRef.current = 'last';
        if (open) {
          const items = getEnabledItems();
          if (items.length > 0) {
            items[items.length - 1]?.focus();
          } else {
            menuRef.current?.focus();
          }
        } else {
          setOpen(true);
        }
      } else if (event.key === 'Escape' && open) {
        event.preventDefault();
        setOpen(false);
      }
    },
    [open, getEnabledItems],
  );

  const handleMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key === 'Tab') {
        setOpen(false);
        return;
      }

      const items = getEnabledItems();
      if (items.length === 0) return;
      const currentIndex = items.findIndex((item) => item === document.activeElement);

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = items[(currentIndex + 1 + items.length) % items.length];
        next?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = currentIndex <= 0 ? items[items.length - 1] : items[currentIndex - 1];
        prev?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items[items.length - 1]?.focus();
      } else if (event.key === ' ') {
        if (
          event.defaultPrevented ||
          event.repeat ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey
        ) {
          return;
        }
        const currentItem = currentIndex >= 0 ? items[currentIndex] : undefined;
        if (currentItem && currentItem.tagName !== 'BUTTON') {
          event.preventDefault();
          currentItem.click();
        }
      }
    },
    [getEnabledItems],
  );

  return {
    open,
    setOpen,
    close,
    containerRef,
    triggerRef,
    setTriggerRef,
    menuRef,
    handleTriggerClick,
    handleTriggerKeyDown,
    handleMenuKeyDown,
  };
}
