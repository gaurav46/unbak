/** Selector matching natively tabbable and explicitly focusable interactive elements. */
export const FOCUSABLE_SELECTOR =
  'a[href]:not([tabindex="-1"]), area[href]:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([type="hidden"]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), iframe:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/**
 * Returns `true` when `el` is enabled and visible within `boundary` (not disabled,
 * `aria-disabled="true"`, hidden, inside a `[hidden]`/`[inert]` ancestor, or styled with
 * `display: none` / `visibility: hidden`).
 */
export function isElementFocusable(el: HTMLElement, boundary: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (el.hidden || el.closest('[hidden], [inert]')) {
    return false;
  }

  let current: HTMLElement | null = el;
  while (current && current !== boundary) {
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    current = current.parentElement;
  }

  return true;
}

function isSequentiallyTabbable(el: HTMLElement): boolean {
  if (el.hasAttribute('tabindex')) {
    return el.tabIndex >= 0;
  }
  if (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false') {
    return true;
  }
  return el.tabIndex >= 0;
}

/** Returns all currently focusable descendants of `container` in document order. */
export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => isSequentiallyTabbable(el) && isElementFocusable(el, container),
  );
}

/**
 * Traps `Tab` and `Shift+Tab` keyboard focus inside `container`.
 *
 * Handles empty focusable lists (focusing `container`), non-tabbable active descendants via
 * `compareDocumentPosition`, and wraparound between the first and last focusable controls.
 */
export function trapTabFocus(event: KeyboardEvent, container: HTMLElement): void {
  if (event.key !== 'Tab') return;

  const focusable = getFocusableElements(container);
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) {
    event.preventDefault();
    container.focus();
    return;
  }

  const active = document.activeElement;
  const activeIndex = active instanceof HTMLElement ? focusable.indexOf(active) : -1;

  if (
    activeIndex === -1 &&
    active instanceof HTMLElement &&
    active !== container &&
    container.contains(active)
  ) {
    event.preventDefault();
    if (event.shiftKey) {
      let prevTarget: HTMLElement | undefined;
      for (let i = focusable.length - 1; i >= 0; i -= 1) {
        const candidate = focusable[i];
        if (
          candidate &&
          active.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_PRECEDING
        ) {
          prevTarget = candidate;
          break;
        }
      }
      (prevTarget ?? last).focus();
    } else {
      const nextTarget = focusable.find((el) =>
        Boolean(active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
      );
      (nextTarget ?? first).focus();
    }
    return;
  }

  if (event.shiftKey) {
    if (activeIndex <= 0) {
      event.preventDefault();
      last.focus();
    }
  } else if (activeIndex === -1 || activeIndex === focusable.length - 1) {
    event.preventDefault();
    first.focus();
  }
}
