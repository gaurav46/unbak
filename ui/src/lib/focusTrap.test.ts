import { afterEach, describe, expect, it } from 'vitest';
import {
  FOCUSABLE_SELECTOR,
  getFocusableElements,
  isElementFocusable,
  trapTabFocus,
} from './focusTrap';

function createContainer(html: string): HTMLDivElement {
  const container = document.createElement('div');
  container.tabIndex = -1;
  container.innerHTML = html;
  document.body.appendChild(container);
  return container;
}

function makeTabEvent(shiftKey = false): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true });
}

describe('focusTrap', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  describe('FOCUSABLE_SELECTOR and getFocusableElements', () => {
    it('exports a non-empty focusable selector covering standard interactive elements', () => {
      expect(FOCUSABLE_SELECTOR).toContain('button:not([disabled])');
      expect(FOCUSABLE_SELECTOR).toContain('iframe');
      expect(FOCUSABLE_SELECTOR).toContain('[contenteditable]:not([contenteditable="false"])');
    });

    it('returns enabled visible focusable elements in document order and skips non-focusable ones', () => {
      const container = createContainer(`
        <a id="link" href="#section">Link</a>
        <a id="no-href">No href</a>
        <button id="btn-ok" type="button">Enabled</button>
        <button id="btn-disabled" type="button" disabled>Disabled</button>
        <button id="btn-aria-disabled" type="button" aria-disabled="true">Aria Disabled</button>
        <input id="input-text" type="text" />
        <input id="input-hidden" type="hidden" />
        <select id="select-ok"><option>A</option></select>
        <textarea id="textarea-ok"></textarea>
        <iframe id="frame-ok"></iframe>
        <div id="editable-ok" contenteditable="true">Edit</div>
        <div id="editable-false" contenteditable="false">No edit</div>
        <div id="tabindex-0" tabindex="0">Custom</div>
        <div id="tabindex-neg" tabindex="-1">Programmatic only</div>
      `);

      const ids = getFocusableElements(container).map((el) => el.id);
      expect(ids).toEqual([
        'link',
        'btn-ok',
        'input-text',
        'select-ok',
        'textarea-ok',
        'frame-ok',
        'editable-ok',
        'tabindex-0',
      ]);
    });

    it('filters out elements that are hidden, inside [hidden] or [inert] ancestors, or hidden via CSS', () => {
      const container = createContainer(`
        <button id="visible" type="button">Visible</button>
        <button id="self-hidden" type="button" hidden>Self hidden</button>
        <div hidden>
          <button id="ancestor-hidden" type="button">Ancestor hidden</button>
        </div>
        <div inert>
          <button id="ancestor-inert" type="button">Ancestor inert</button>
        </div>
        <button id="display-none" type="button" style="display: none">Display none</button>
        <div style="display: none">
          <button id="ancestor-display-none" type="button">Ancestor display none</button>
        </div>
        <button id="visibility-hidden" type="button" style="visibility: hidden">Visibility hidden</button>
        <div style="visibility: hidden">
          <button id="ancestor-visibility-hidden" type="button">Ancestor visibility hidden</button>
        </div>
      `);

      const ids = getFocusableElements(container).map((el) => el.id);
      expect(ids).toEqual(['visible']);

      const inertBtn = container.querySelector<HTMLElement>('#ancestor-inert')!;
      expect(isElementFocusable(inertBtn, container)).toBe(false);
    });

    it('excludes native controls with negative tabindex (-1, -2, or DOM property) while keeping isElementFocusable true for programmatic focus', () => {
      const container = createContainer(`
        <input id="search" type="text" />
        <button id="btn-tabbable" type="button">Tabbable</button>
        <button id="btn-neg-one" type="button" role="option" tabindex="-1">Option -1</button>
        <button id="btn-neg-two" type="button" tabindex="-2">Option -2</button>
        <a id="link-neg-one" href="#x" tabindex="-1">Link -1</a>
        <button id="btn-prop-neg" type="button">Property -1</button>
        <div id="editable-neg" contenteditable="true" tabindex="-1">Non-tabbable edit</div>
      `);
      const propNegBtn = container.querySelector<HTMLButtonElement>('#btn-prop-neg')!;
      propNegBtn.tabIndex = -1;

      const ids = getFocusableElements(container).map((el) => el.id);
      expect(ids).toEqual(['search', 'btn-tabbable']);

      // Programmatic initialFocusRef targets with tabindex="-1" remain valid for isElementFocusable.
      const negOneBtn = container.querySelector<HTMLElement>('#btn-neg-one')!;
      expect(isElementFocusable(negOneBtn, container)).toBe(true);
    });
  });

  describe('trapTabFocus', () => {
    it('ignores non-Tab key events', () => {
      const container = createContainer(`<button id="only" type="button">Only</button>`);
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });

      trapTabFocus(event, container);

      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).not.toBe(container);
    });

    it('prevents default and focuses the container when no focusable descendants exist', () => {
      const container = createContainer(`
        <p>Static content</p>
        <button type="button" disabled>Disabled</button>
      `);
      const event = makeTabEvent(false);

      trapTabFocus(event, container);

      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(container);
    });

    it('wraps Tab from last to first and Shift+Tab from first to last', () => {
      const container = createContainer(`
        <button id="first" type="button">First</button>
        <button id="middle" type="button">Middle</button>
        <button id="last" type="button">Last</button>
      `);
      const first = container.querySelector<HTMLElement>('#first')!;
      const middle = container.querySelector<HTMLElement>('#middle')!;
      const last = container.querySelector<HTMLElement>('#last')!;

      // Tab from last wraps to first
      last.focus();
      const tabFromLast = makeTabEvent(false);
      trapTabFocus(tabFromLast, container);
      expect(tabFromLast.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(first);

      // Shift+Tab from first wraps to last
      first.focus();
      const shiftTabFromFirst = makeTabEvent(true);
      trapTabFocus(shiftTabFromFirst, container);
      expect(shiftTabFromFirst.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(last);

      // Tab and Shift+Tab from middle allow native traversal
      middle.focus();
      const tabFromMiddle = makeTabEvent(false);
      trapTabFocus(tabFromMiddle, container);
      expect(tabFromMiddle.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(middle);

      const shiftTabFromMiddle = makeTabEvent(true);
      trapTabFocus(shiftTabFromMiddle, container);
      expect(shiftTabFromMiddle.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(middle);
    });

    it('moves focus into the container when active element is the container itself', () => {
      const container = createContainer(`
        <button id="first" type="button">First</button>
        <button id="last" type="button">Last</button>
      `);
      const first = container.querySelector<HTMLElement>('#first')!;
      const last = container.querySelector<HTMLElement>('#last')!;

      container.focus();
      const tabEvent = makeTabEvent(false);
      trapTabFocus(tabEvent, container);
      expect(tabEvent.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(first);

      container.focus();
      const shiftTabEvent = makeTabEvent(true);
      trapTabFocus(shiftTabEvent, container);
      expect(shiftTabEvent.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(last);
    });

    it('uses compareDocumentPosition to advance from a non-tabbable active descendant', () => {
      const container = createContainer(`
        <div id="before-all" tabindex="-1">Before all</div>
        <button id="first" type="button">First</button>
        <button id="aria-disabled-mid" type="button" aria-disabled="true">Mid disabled</button>
        <button id="last" type="button">Last</button>
        <div id="after-all" tabindex="-1">After all</div>
      `);
      const beforeAll = container.querySelector<HTMLElement>('#before-all')!;
      const first = container.querySelector<HTMLElement>('#first')!;
      const ariaDisabledMid = container.querySelector<HTMLElement>('#aria-disabled-mid')!;
      const last = container.querySelector<HTMLElement>('#last')!;
      const afterAll = container.querySelector<HTMLElement>('#after-all')!;

      // Forward Tab from middle non-tabbable advances to next tabbable (#last)
      ariaDisabledMid.focus();
      const forwardFromMid = makeTabEvent(false);
      trapTabFocus(forwardFromMid, container);
      expect(forwardFromMid.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(last);

      // Backward Shift+Tab from middle non-tabbable moves to preceding tabbable (#first)
      ariaDisabledMid.focus();
      const backwardFromMid = makeTabEvent(true);
      trapTabFocus(backwardFromMid, container);
      expect(backwardFromMid.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(first);

      // Forward Tab from trailing non-tabbable wraps to #first
      afterAll.focus();
      const forwardFromAfter = makeTabEvent(false);
      trapTabFocus(forwardFromAfter, container);
      expect(forwardFromAfter.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(first);

      // Backward Shift+Tab from leading non-tabbable wraps to #last
      beforeAll.focus();
      const backwardFromBefore = makeTabEvent(true);
      trapTabFocus(backwardFromBefore, container);
      expect(backwardFromBefore.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(last);
    });

    it('wraps Tab and Shift+Tab cleanly when trailing role="option" buttons have tabindex="-1"', () => {
      const container = createContainer(`
        <input id="combobox" type="text" role="combobox" />
        <button id="retry" type="button">Retry</button>
        <div role="listbox">
          <button id="opt-1" type="button" role="option" tabindex="-1">Option 1</button>
          <button id="opt-2" type="button" role="option" tabindex="-1">Option 2</button>
        </div>
      `);
      const combobox = container.querySelector<HTMLElement>('#combobox')!;
      const retry = container.querySelector<HTMLElement>('#retry')!;

      // Tab from last tabbable control (#retry) wraps to #combobox instead of letting focus escape
      retry.focus();
      const tabFromLastTabbable = makeTabEvent(false);
      trapTabFocus(tabFromLastTabbable, container);
      expect(tabFromLastTabbable.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(combobox);

      // Shift+Tab from first tabbable control (#combobox) wraps to #retry, never onto #opt-2
      combobox.focus();
      const shiftTabFromFirst = makeTabEvent(true);
      trapTabFocus(shiftTabFromFirst, container);
      expect(shiftTabFromFirst.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(retry);
    });
  });
});
