import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderAppAs } from '../test/renderApp';

describe('AppShell', () => {
  it('moves programmatic focus to main#main-content when activating the skip link via keyboard', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'connections');

    // Wait for the lazy-loaded Connections screen to mount inside <main>.
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const skipLink = screen.getByRole('link', { name: /skip to main content/i });
    const main = screen.getByRole('main');

    expect(main).toHaveAttribute('id', 'main-content');
    expect(main).toHaveAttribute('tabindex', '-1');
    expect(main).toHaveClass('focus:outline-none', 'focus-visible:outline-2');

    await user.tab();
    expect(document.activeElement).toBe(skipLink);

    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(main);

    await user.tab();
    expect(document.activeElement).not.toBe(main);
    expect(main.contains(document.activeElement)).toBe(true);
  });

  it('renders a single Primary navigation landmark and no complementary aside landmark', async () => {
    renderAppAs('alex.steward', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const navs = screen.getAllByRole('navigation');
    expect(navs).toHaveLength(1);
    expect(navs[0]).toHaveAccessibleName('Primary navigation');
    expect(screen.queryAllByRole('complementary')).toHaveLength(0);
  });

  it('includes Security & Audit in the navigation rail and removes post-quantum copy from Users & Access header', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByRole('heading', { name: 'Users & Access', level: 1 })).toBeVisible();
    expect(screen.getByText('Users, custom roles, and granular permissions')).toBeInTheDocument();
    expect(screen.queryByText(/post-quantum security/i)).not.toBeInTheDocument();

    const securityLink = screen.getByRole('link', { name: /security & audit/i });
    expect(securityLink).toHaveAttribute('href', '/security');

    await user.click(securityLink);
    expect(
      await screen.findByRole('heading', { name: 'Security & Audit', level: 1 }),
    ).toBeVisible();
    expect(
      await screen.findByText(/end-to-end nist post-quantum cryptography active/i),
    ).toBeInTheDocument();
  });
});

describe('AppShell sticky header offset', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.style.removeProperty('--app-header-offset');
  });

  it('tracks sticky header height via ResizeObserver and resets on unmount', () => {
    let observedHeight = 73;
    let resizeCallback: ResizeObserverCallback | null = null;
    const disconnect = vi.fn();

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    }

    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const style = originalGetComputedStyle(el);
      if (el.tagName === 'HEADER') {
        return { ...style, position: 'sticky' };
      }
      return style;
    });

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.tagName === 'HEADER') {
        return {
          x: 0,
          y: 0,
          width: 1280,
          height: observedHeight,
          top: 0,
          right: 1280,
          bottom: observedHeight,
          left: 0,
          toJSON: () => ({}),
        };
      }
      return {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        toJSON: () => ({}),
      };
    });

    const { unmount } = renderAppAs('casey.admin', 'connections');

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('73px');

    observedHeight = 114.2;
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('115px');

    unmount();

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('');
  });

  it('sets --app-header-offset to 0px when header position is not sticky', () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const style = originalGetComputedStyle(el);
      if (el.tagName === 'HEADER') {
        return { ...style, position: 'static' };
      }
      return style;
    });

    const { unmount } = renderAppAs('casey.admin', 'connections');

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('0px');

    unmount();

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('');
  });
});
