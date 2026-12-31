import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import { useDismissiblePopover } from './useDismissiblePopover';

const FOCUSABLE_MENU_ITEM_SELECTOR =
  '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])';

const ARIA_DISABLED_MENU_ITEM_SELECTOR =
  '[role="menuitem"][aria-disabled="true"], [role="menuitemradio"][aria-disabled="true"], [role="menuitemcheckbox"][aria-disabled="true"]';

export interface UseMenuButtonOptions {
  /** Optional external ref callback forwarded whenever the trigger element mounts or unmounts. */
  onTriggerRef?: (el: HTMLButtonElement | null) => void;
  /** When true, suspends outside click, Escape, and focusin dismissal while the menu stays open. */
  suspendDismiss?: boolean;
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
  const { onTriggerRef, suspendDismiss = false } = options;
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

  const getFocusableItems = useCallback((): HTMLElement[] => {
    const menu = menuRef.current;
    if (!menu) return [];
    return Array.from(menu.querySelectorAll<HTMLElement>(FOCUSABLE_MENU_ITEM_SELECTOR));
  }, []);

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;

    const handleClickCapture = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const disabledItem = target.closest(ARIA_DISABLED_MENU_ITEM_SELECTOR);
      if (disabledItem && menu.contains(disabledItem)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    menu.addEventListener('click', handleClickCapture, true);
    return () => {
      menu.removeEventListener('click', handleClickCapture, true);
    };
  }, [open]);

  useDismissiblePopover({
    open,
    onDismiss: close,
    containerRef,
    triggerRef,
    suspendDismiss,
    onOpenFocus: () => {
      const items = getFocusableItems();
      if (items.length > 0) {
        const target = focusTargetOnOpenRef.current === 'last' ? items.at(-1) : items[0];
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
      if (
        event.currentTarget.disabled ||
        event.currentTarget.getAttribute('aria-disabled') === 'true'
      ) {
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        focusTargetOnOpenRef.current = 'first';
        if (open) {
          const items = getFocusableItems();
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
          const items = getFocusableItems();
          if (items.length > 0) {
            items.at(-1)?.focus();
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
    [open, getFocusableItems],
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

      const items = getFocusableItems();
      if (items.length === 0) return;
      const currentIndex = items.findIndex((item) => item === document.activeElement);

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        const next = items[(currentIndex + 1 + items.length) % items.length];
        next?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        const prev = currentIndex <= 0 ? items.at(-1) : items[currentIndex - 1];
        prev?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items.at(-1)?.focus();
      } else if (event.key === 'Enter' || event.key === ' ') {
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
        if (currentItem?.getAttribute('aria-disabled') === 'true') {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (event.key === ' ' && currentItem && currentItem.tagName !== 'BUTTON') {
          event.preventDefault();
          currentItem.click();
        }
      }
    },
    [getFocusableItems],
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
