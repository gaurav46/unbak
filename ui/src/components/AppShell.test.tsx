import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderAppAs } from '../test/renderApp';

describe('AppShell', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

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

  it('toggles the compact mobile account/theme menu, supports Escape dismissal with focus restoration, and preserves Signed-in user region', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    expect(signedInRegion).toHaveTextContent('casey.admin');

    const menuButton = within(signedInRegion).getByRole('button', {
      name: /account and theme menu for casey\.admin/i,
    });
    expect(menuButton).not.toHaveAttribute('aria-label');
    expect(menuButton).toHaveAccessibleName('Account and theme menu for casey.admin');
    expect(menuButton).toHaveAttribute('aria-expanded', 'false');
    expect(
      screen.queryByRole('dialog', { name: /account and theme menu/i }),
    ).not.toBeInTheDocument();

    await user.click(menuButton);
    expect(menuButton).toHaveAttribute('aria-expanded', 'true');

    const dialog = screen.getByRole('dialog', { name: /account and theme menu/i });
    expect(dialog).toHaveFocus();
    expect(within(dialog).getByText('casey.admin')).toBeInTheDocument();
    expect(within(dialog).getByRole('group', { name: 'Theme' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /sign out/i })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /account and theme menu/i }),
    ).not.toBeInTheDocument();
    expect(menuButton).toHaveAttribute('aria-expanded', 'false');
    expect(menuButton).toHaveFocus();

    // Outside click also closes the menu.
    await user.click(menuButton);
    expect(screen.getByRole('dialog', { name: /account and theme menu/i })).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(
      screen.queryByRole('dialog', { name: /account and theme menu/i }),
    ).not.toBeInTheDocument();
  });

  it('toggles the desktop account menu with Change password and Sign out and supports Escape dismissal', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    const desktopMenuButton = within(signedInRegion).getByRole('button', {
      name: /^casey\.admin account menu$/i,
    });
    expect(desktopMenuButton).not.toHaveAttribute('aria-label');
    expect(desktopMenuButton).toHaveAccessibleName('casey.admin account menu');
    expect(desktopMenuButton).toHaveAttribute('aria-expanded', 'false');

    await user.click(desktopMenuButton);
    expect(desktopMenuButton).toHaveAttribute('aria-expanded', 'true');

    const menu = screen.getByRole('menu', { name: /^account menu$/i });
    expect(menu).toHaveFocus();
    const accountItem = within(menu).getByRole('menuitem', { name: /account & api tokens/i });
    expect(accountItem).toHaveAttribute('href', '/account');
    expect(within(menu).getByRole('menuitem', { name: /change password/i })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /sign out/i })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: /^account menu$/i })).not.toBeInTheDocument();
    expect(desktopMenuButton).toHaveAttribute('aria-expanded', 'false');
    expect(desktopMenuButton).toHaveFocus();
  });

  it('shows horizontal nav scroll cues when Primary navigation overflows and scrolls on chevron click', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    const wrapper = screen.getByTestId('primary-nav-scroll-wrapper');
    let scrollLeftValue = 0;

    Object.defineProperty(nav, 'clientWidth', { configurable: true, value: 300 });
    Object.defineProperty(nav, 'scrollWidth', { configurable: true, value: 640 });
    Object.defineProperty(nav, 'scrollLeft', {
      configurable: true,
      get: () => scrollLeftValue,
      set: (value: number) => {
        scrollLeftValue = value;
      },
    });
    const scrollByMock = vi.fn(({ left = 0 }: ScrollToOptions) => {
      scrollLeftValue = Math.max(0, Math.min(340, scrollLeftValue + left));
    });
    Object.defineProperty(nav, 'scrollBy', { configurable: true, value: scrollByMock });

    fireEvent.scroll(nav);
    expect(wrapper).toHaveAttribute('data-can-scroll-right', 'true');
    expect(wrapper).toHaveAttribute('data-can-scroll-left', 'false');

    const scrollRightBtn = screen.getByRole('button', { name: /scroll navigation right/i });
    await user.click(scrollRightBtn);
    expect(scrollByMock).toHaveBeenCalledWith({ left: 160, behavior: 'smooth' });
    expect(wrapper).toHaveAttribute('data-can-scroll-left', 'true');
    expect(screen.getByRole('button', { name: /scroll navigation left/i })).toBeInTheDocument();

    // Scrolling to the far right hides the right scroll cue.
    scrollLeftValue = 340;
    fireEvent.scroll(nav);
    expect(wrapper).toHaveAttribute('data-can-scroll-right', 'false');
    expect(
      screen.queryByRole('button', { name: /scroll navigation right/i }),
    ).not.toBeInTheDocument();
  });

  it('derives Catalog Explorer accessible name from native content without aria-label override or duplicate badge counts', async () => {
    renderAppAs('alex.steward', 'connections');
    await screen.findByTestId('catalog-drift-badge');

    const catalogLink = screen.getByRole('link', { name: /catalog explorer/i });
    expect(catalogLink).not.toHaveAttribute('aria-label');
    expect(catalogLink).toHaveAccessibleName('Catalog Explorer 3 unresolved schema changes');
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
