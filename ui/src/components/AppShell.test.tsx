import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { API_BASE } from '../api/client';
import * as apiHooks from '../api/hooks';
import {
  MAX_LAZY_RETRIES,
  resetAllLazyLoaders,
  setLazyImportInterceptor,
} from '../lib/lazyWithRetry';
import { issueMockSession } from '../mocks/handlers';
import { server } from '../mocks/server';
import { renderAppAs } from '../test/renderApp';

describe('AppShell', () => {
  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    window.sessionStorage.clear();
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
    expect(main).toHaveClass('focus-ring-visible');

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

  it('groups navigation into Workflow and Administration sections and navigates to Audit Log, Alerts, and System Status', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'users');

    expect(await screen.findByRole('heading', { name: 'Users & Access', level: 1 })).toBeVisible();
    expect(
      screen.getByText('Users, groups, custom roles, OAuth2 applications, and SCIM provisioning'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/post-quantum security/i)).not.toBeInTheDocument();

    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    expect(within(nav).getByText('Workflow')).toBeInTheDocument();
    expect(within(nav).getByText('Administration')).toBeInTheDocument();

    const auditLink = within(nav).getByRole('link', { name: /audit log/i });
    expect(auditLink).toHaveAttribute('href', '/security');

    const alertsLink = within(nav).getByRole('link', { name: /alerts & webhooks/i });
    expect(alertsLink).toHaveAttribute('href', '/alerts');

    const systemLink = within(nav).getByRole('link', { name: /system status/i });
    expect(systemLink).toHaveAttribute('href', '/system');

    await user.click(auditLink);
    expect(await screen.findByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible();
    expect(await screen.findByText(/tamper-evident audit log/i)).toBeInTheDocument();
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
    const accountItem = within(menu).getByRole('menuitem', { name: /account & api tokens/i });
    expect(accountItem).toHaveFocus();
    expect(accountItem).toHaveAttribute('href', '/account');
    expect(within(menu).getByRole('menuitem', { name: /change password/i })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /sign out/i })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: /^account menu$/i })).not.toBeInTheDocument();
    expect(desktopMenuButton).toHaveAttribute('aria-expanded', 'false');
    expect(desktopMenuButton).toHaveFocus();
  });

  it('supports keyboard navigation, Tab dismissal, and focusin dismissal on the desktop account menu', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    const desktopMenuButton = within(signedInRegion).getByRole('button', {
      name: /^casey\.admin account menu$/i,
    });

    // ArrowDown on trigger opens the menu on the first menuitem.
    desktopMenuButton.focus();
    await user.keyboard('{ArrowDown}');

    let menu = screen.getByRole('menu', { name: /^account menu$/i });
    let accountItem = within(menu).getByRole('menuitem', { name: /account & api tokens/i });
    let apiDocsItem = within(menu).getByRole('menuitem', { name: /api docs/i });
    let changePasswordItem = within(menu).getByRole('menuitem', { name: /change password/i });
    let signOutItem = within(menu).getByRole('menuitem', { name: /sign out/i });
    expect(accountItem).toHaveFocus();

    // ArrowDown moves through items and wraps from last back to first.
    await user.keyboard('{ArrowDown}');
    expect(apiDocsItem).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(changePasswordItem).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(signOutItem).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(accountItem).toHaveFocus();

    // ArrowUp wraps from first to last, and Home/End jump to first/last.
    await user.keyboard('{ArrowUp}');
    expect(signOutItem).toHaveFocus();
    await user.keyboard('{Home}');
    expect(accountItem).toHaveFocus();
    await user.keyboard('{End}');
    expect(signOutItem).toHaveFocus();

    // Tab dismisses the desktop menu without trapping focus.
    await user.tab();
    expect(screen.queryByRole('menu', { name: /^account menu$/i })).not.toBeInTheDocument();
    expect(desktopMenuButton).toHaveAttribute('aria-expanded', 'false');

    // ArrowUp on trigger opens the menu on the last menuitem.
    desktopMenuButton.focus();
    await user.keyboard('{ArrowUp}');
    menu = screen.getByRole('menu', { name: /^account menu$/i });
    accountItem = within(menu).getByRole('menuitem', { name: /account & api tokens/i });
    apiDocsItem = within(menu).getByRole('menuitem', { name: /api docs/i });
    changePasswordItem = within(menu).getByRole('menuitem', { name: /change password/i });
    signOutItem = within(menu).getByRole('menuitem', { name: /sign out/i });
    expect(signOutItem).toHaveFocus();
    expect(accountItem).toBeInTheDocument();
    expect(apiDocsItem).toBeInTheDocument();
    expect(changePasswordItem).toBeInTheDocument();

    // Moving focus outside the desktop menu container dismisses it via focusin.
    const skipLink = screen.getByRole('link', { name: /skip to main content/i });
    act(() => {
      skipLink.focus();
    });
    expect(screen.queryByRole('menu', { name: /^account menu$/i })).not.toBeInTheDocument();
    expect(desktopMenuButton).toHaveAttribute('aria-expanded', 'false');
  });

  it('activates Account & API Tokens on Space in the desktop account menu, navigates to /account, and dismisses the menu', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    const desktopMenuButton = within(signedInRegion).getByRole('button', {
      name: /^casey\.admin account menu$/i,
    });

    desktopMenuButton.focus();
    await user.keyboard('{ArrowDown}');

    const menu = screen.getByRole('menu', { name: /^account menu$/i });
    const accountItem = within(menu).getByRole('menuitem', { name: /account & api tokens/i });
    expect(accountItem).toHaveFocus();

    await user.keyboard(' ');

    expect(
      await screen.findByRole('heading', { name: 'Account Settings', level: 1 }),
    ).toBeVisible();
    expect(window.location.pathname).toBe('/account');
    expect(screen.queryByRole('menu', { name: /^account menu$/i })).not.toBeInTheDocument();
    expect(desktopMenuButton).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the mobile account menu open while focusing internal controls and dismisses on focusin outside', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    const mobileMenuButton = within(signedInRegion).getByRole('button', {
      name: /account and theme menu for casey\.admin/i,
    });

    await user.click(mobileMenuButton);
    const dialog = screen.getByRole('dialog', { name: /account and theme menu/i });
    expect(dialog).toHaveFocus();

    // Focusing controls inside the dialog (link, ThemeSwitcher button, action buttons) keeps it open.
    const accountLink = within(dialog).getByRole('link', { name: /account & api tokens/i });
    const themeGroup = within(dialog).getByRole('group', { name: 'Theme' });
    const firstThemeButton = within(themeGroup).getAllByRole('button')[0]!;
    const signOutButton = within(dialog).getByRole('button', { name: /sign out/i });

    act(() => {
      accountLink.focus();
    });
    expect(screen.getByRole('dialog', { name: /account and theme menu/i })).toBeInTheDocument();

    act(() => {
      firstThemeButton.focus();
    });
    expect(screen.getByRole('dialog', { name: /account and theme menu/i })).toBeInTheDocument();

    act(() => {
      signOutButton.focus();
    });
    expect(screen.getByRole('dialog', { name: /account and theme menu/i })).toBeInTheDocument();

    // Moving focus to the mobile trigger button keeps the dialog open.
    act(() => {
      mobileMenuButton.focus();
    });
    expect(screen.getByRole('dialog', { name: /account and theme menu/i })).toBeInTheDocument();

    // Moving focus to another control outside the dialog (even within Signed-in user) dismisses it.
    const desktopMenuButton = within(signedInRegion).getByRole('button', {
      name: /^casey\.admin account menu$/i,
    });
    act(() => {
      desktopMenuButton.focus();
    });
    expect(
      screen.queryByRole('dialog', { name: /account and theme menu/i }),
    ).not.toBeInTheDocument();
    expect(mobileMenuButton).toHaveAttribute('aria-expanded', 'false');
  });

  it('opens a grouped mobile navigation drawer with all 12 destinations, Escape dismissal, focus restoration, and zero horizontal scroll chevrons', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    expect(screen.queryByTestId('primary-nav-scroll-wrapper')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /scroll navigation left/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /scroll navigation right/i }),
    ).not.toBeInTheDocument();

    const openDrawerBtn = screen.getByRole('button', { name: /open navigation menu/i });
    expect(openDrawerBtn).toHaveAttribute('aria-expanded', 'false');

    await user.click(openDrawerBtn);
    expect(openDrawerBtn).toHaveAttribute('aria-expanded', 'true');

    const drawer = screen.getByRole('dialog', { name: /navigation menu/i });
    expect(within(drawer).getByText('Workflow')).toBeInTheDocument();
    expect(within(drawer).getByText('Administration')).toBeInTheDocument();

    // Only one Primary navigation landmark is exposed while the drawer is open.
    expect(screen.getAllByRole('navigation')).toHaveLength(1);
    const drawerNav = within(drawer).getByRole('navigation', { name: 'Primary navigation' });
    expect(within(drawerNav).getAllByRole('link')).toHaveLength(13);

    // Escape closes the drawer and restores focus to the trigger button.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /navigation menu/i })).not.toBeInTheDocument();
    expect(openDrawerBtn).toHaveAttribute('aria-expanded', 'false');
    expect(openDrawerBtn).toHaveFocus();

    // Opening again and selecting a destination navigates, closes the drawer, and moves focus to #main-content.
    await user.click(openDrawerBtn);
    const reopenedDrawer = screen.getByRole('dialog', { name: /navigation menu/i });
    await user.click(within(reopenedDrawer).getByRole('link', { name: /alerts & webhooks/i }));
    expect(
      await screen.findByRole('heading', { name: 'Alerts & Webhooks', level: 1 }),
    ).toBeVisible();
    expect(screen.queryByRole('dialog', { name: /navigation menu/i })).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('traps Tab/Shift+Tab inside #mobile-nav-drawer, marks background shell landmarks inert/aria-hidden, and closes on lg viewport resize', async () => {
    let mediaChangeListener: ((event: MediaQueryListEvent) => void) | null = null;
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn((type: string, cb: (event: MediaQueryListEvent) => void) => {
          if (type === 'change' && query === '(min-width: 1024px)') {
            mediaChangeListener = cb;
          }
        }),
        removeEventListener: vi.fn((type: string, cb: (event: MediaQueryListEvent) => void) => {
          if (type === 'change' && mediaChangeListener === cb) {
            mediaChangeListener = null;
          }
        }),
        dispatchEvent: vi.fn(),
      })),
    );

    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const skipLink = screen.getByRole('link', { name: /skip to main content/i });
    const desktopSidebar = screen
      .getByRole('navigation', { name: 'Primary navigation' })
      .closest('.lg\\:w-56') as HTMLElement;
    const main = screen.getByRole('main');
    const contentWrapper = main.parentElement as HTMLElement;
    const openDrawerBtn = screen.getByRole('button', { name: /open navigation menu/i });

    expect(skipLink).not.toHaveAttribute('inert');
    expect(desktopSidebar).not.toHaveAttribute('inert');
    expect(contentWrapper).not.toHaveAttribute('inert');

    await user.click(openDrawerBtn);

    const drawer = screen.getByRole('dialog', { name: /navigation menu/i });
    expect(drawer).toHaveAttribute('id', 'mobile-nav-drawer');
    expect(openDrawerBtn).toHaveAttribute('aria-controls', 'mobile-nav-drawer');

    // Background shell wrappers are inert and aria-hidden while the modal drawer is open.
    expect(skipLink).toHaveAttribute('inert');
    expect(skipLink).toHaveAttribute('aria-hidden', 'true');
    expect(desktopSidebar).toHaveAttribute('inert');
    expect(desktopSidebar).toHaveAttribute('aria-hidden', 'true');
    expect(contentWrapper).toHaveAttribute('inert');
    expect(contentWrapper).toHaveAttribute('aria-hidden', 'true');

    // Initial focus lands on the first interactive control inside the drawer, and Shift+Tab / Tab wrap.
    const closeBtn = within(drawer).getByRole('button', { name: /close navigation menu/i });
    const drawerButtons = within(drawer).getAllByRole('button');
    const lastDrawerControl = drawerButtons.at(-1)!;

    expect(closeBtn).toHaveFocus();

    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(lastDrawerControl).toHaveFocus();

    await user.keyboard('{Tab}');
    expect(closeBtn).toHaveFocus();

    // Resizing to lg (>= 1024px) closes the drawer, clears inert/aria-hidden, and moves focus to #main-content.
    expect(mediaChangeListener).not.toBeNull();
    act(() => {
      mediaChangeListener?.({ matches: true } as MediaQueryListEvent);
    });

    expect(screen.queryByRole('dialog', { name: /navigation menu/i })).not.toBeInTheDocument();
    expect(skipLink).not.toHaveAttribute('inert');
    expect(skipLink).not.toHaveAttribute('aria-hidden');
    expect(desktopSidebar).not.toHaveAttribute('inert');
    expect(desktopSidebar).not.toHaveAttribute('aria-hidden');
    expect(contentWrapper).not.toHaveAttribute('inert');
    expect(contentWrapper).not.toHaveAttribute('aria-hidden');
    expect(main).toHaveFocus();
  });

  it('derives Catalog Explorer accessible name from native content without aria-label override or duplicate badge counts', async () => {
    renderAppAs('alex.steward', 'connections');
    await screen.findByTestId('catalog-drift-badge');

    const catalogLink = screen.getByRole('link', { name: /catalog explorer/i });
    expect(catalogLink).not.toHaveAttribute('aria-label');
    expect(catalogLink).toHaveAccessibleName('Catalog Explorer 3 unresolved schema changes');
  });

  it('fetches GET /api/schema-changes/summary instead of GET /api/schema-changes on mount', async () => {
    let summaryCalls = 0;
    let listCalls = 0;

    server.use(
      http.get(`${API_BASE}/schema-changes/summary`, () => {
        summaryCalls += 1;
        return HttpResponse.json({
          unresolved_count: 4,
          unresolved_breaking_count: 1,
        });
      }),
      http.get(`${API_BASE}/schema-changes`, () => {
        listCalls += 1;
        return HttpResponse.json([]);
      }),
    );

    renderAppAs('alex.steward', 'connections');
    const badge = await screen.findByTestId('catalog-drift-badge');
    expect(badge).toHaveTextContent('4');
    expect(summaryCalls).toBeGreaterThanOrEqual(1);
    expect(listCalls).toBe(0);
  });

  it('formats singular count, caps counts above 99 at 99+, and hides badge at zero', async () => {
    server.use(
      http.get(`${API_BASE}/schema-changes/summary`, () =>
        HttpResponse.json({
          unresolved_count: 1,
          unresolved_breaking_count: 0,
        }),
      ),
    );

    const first = renderAppAs('alex.steward', 'connections');
    const singularBadge = await screen.findByTestId('catalog-drift-badge');
    expect(singularBadge).toHaveTextContent('1');
    expect(screen.getByRole('link', { name: /catalog explorer/i })).toHaveAccessibleName(
      'Catalog Explorer 1 unresolved schema change',
    );
    first.unmount();

    server.use(
      http.get(`${API_BASE}/schema-changes/summary`, () =>
        HttpResponse.json({
          unresolved_count: 125,
          unresolved_breaking_count: 12,
        }),
      ),
    );

    const second = renderAppAs('alex.steward', 'connections');
    const cappedBadge = await screen.findByTestId('catalog-drift-badge');
    expect(cappedBadge).toHaveTextContent('99+');
    expect(screen.getByRole('link', { name: /catalog explorer/i })).toHaveAccessibleName(
      'Catalog Explorer 99+ unresolved schema changes',
    );
    second.unmount();

    server.use(
      http.get(`${API_BASE}/schema-changes/summary`, () =>
        HttpResponse.json({
          unresolved_count: 0,
          unresolved_breaking_count: 0,
        }),
      ),
    );

    renderAppAs('alex.steward', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });
    expect(screen.queryByTestId('catalog-drift-badge')).not.toBeInTheDocument();
  });

  it('skips schema-changes summary request and hides drift badge when user lacks catalog:read', async () => {
    let summaryCalls = 0;
    let listCalls = 0;

    const baseSession = issueMockSession('pat.viewer');
    const sessionWithoutCatalogRead = {
      ...baseSession,
      user: {
        ...baseSession.user,
        permissions: ['audit:read' as const],
      },
    };

    server.use(
      http.get(`${API_BASE}/auth/me`, () => HttpResponse.json(sessionWithoutCatalogRead.user)),
      http.get(`${API_BASE}/schema-changes/summary`, () => {
        summaryCalls += 1;
        return HttpResponse.json({
          unresolved_count: 7,
          unresolved_breaking_count: 2,
        });
      }),
      http.get(`${API_BASE}/schema-changes`, () => {
        listCalls += 1;
        return HttpResponse.json([]);
      }),
    );

    render(<App initialScreen="security" initialSession={sessionWithoutCatalogRead} />);
    await screen.findByRole('heading', { name: 'Audit Log', level: 1 });
    expect(screen.queryByTestId('catalog-drift-badge')).not.toBeInTheDocument();
    expect(summaryCalls).toBe(0);
    expect(listCalls).toBe(0);
  });
});

describe('AppShell sticky header offset', () => {
  afterEach(() => {
    setLazyImportInterceptor(null);
    resetAllLazyLoaders();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.style.removeProperty('--app-header-offset');
  });

  it('tracks sticky header height via ResizeObserver and resets on unmount', async () => {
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
    await screen.findByRole('banner');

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

  it('sets --app-header-offset to 0px when header position is not sticky', async () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const style = originalGetComputedStyle(el);
      if (el.tagName === 'HEADER') {
        return { ...style, position: 'static' };
      }
      return style;
    });

    const { unmount } = renderAppAs('casey.admin', 'connections');
    await screen.findByRole('banner');

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('0px');

    unmount();

    expect(document.documentElement.style.getPropertyValue('--app-header-offset')).toBe('');
  });

  it('marks restricted navigation rail items with lock cues and "(restricted)" accessible labels', async () => {
    renderAppAs('pat.viewer', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    const connectionsLink = within(nav).getByRole('link', { name: /connections & snapshots/i });
    expect(connectionsLink).not.toHaveAttribute('data-restricted');
    expect(screen.queryByTestId('nav-restricted-lock-connections')).not.toBeInTheDocument();

    const keysLink = within(nav).getByRole('link', { name: 'Keys & Secrets (restricted)' });
    expect(keysLink).toHaveAttribute('data-restricted', 'true');
    expect(within(keysLink).getByTestId('nav-restricted-lock-keys')).toBeInTheDocument();

    const usersLink = within(nav).getByRole('link', { name: 'Users & Access (restricted)' });
    expect(usersLink).toHaveAttribute('data-restricted', 'true');
    expect(within(usersLink).getByTestId('nav-restricted-lock-users')).toBeInTheDocument();

    const alertsLink = within(nav).getByRole('link', { name: 'Alerts & Webhooks (restricted)' });
    expect(alertsLink).toHaveAttribute('data-restricted', 'true');
    expect(within(alertsLink).getByTestId('nav-restricted-lock-alerts')).toBeInTheDocument();

    const auditLink = within(nav).getByRole('link', { name: 'Audit Log (restricted)' });
    expect(auditLink).toHaveAttribute('data-restricted', 'true');
    expect(within(auditLink).getByTestId('nav-restricted-lock-security')).toBeInTheDocument();

    const systemLink = within(nav).getByRole('link', { name: /system status/i });
    expect(systemLink).not.toHaveAttribute('data-restricted');
    expect(screen.queryByTestId('nav-restricted-lock-system')).not.toBeInTheDocument();
  });

  it('shows Keys & Secrets unlocked in the sidebar for an auditor with audit:read and lands on Audit Log by default', async () => {
    window.history.replaceState(null, '', '/');
    const baseSession = issueMockSession('pat.viewer');
    const auditorSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        id: '00000000-0000-4000-8001-000000000099',
        username: 'ava.auditor',
        display_name: 'Ava Auditor',
        roles: ['auditor'],
        permissions: ['audit:read' as const],
      },
    };

    render(<App initialSession={auditorSession} />);

    // Default landing screen remains Audit Log (security).
    expect(await screen.findByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/security');

    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    const keysLink = within(nav).getByRole('link', { name: /keys & secrets/i });
    expect(keysLink).not.toHaveAttribute('data-restricted');
    expect(keysLink).not.toHaveAttribute('aria-label', 'Keys & Secrets (restricted)');
    expect(within(keysLink).queryByTestId('nav-restricted-lock-keys')).not.toBeInTheDocument();

    const auditLink = within(nav).getByRole('link', { name: /audit log/i });
    expect(auditLink).not.toHaveAttribute('data-restricted');
    expect(within(auditLink).queryByTestId('nav-restricted-lock-security')).not.toBeInTheDocument();

    const connectionsLink = within(nav).getByRole('link', {
      name: 'Connections & Snapshots (restricted)',
    });
    expect(connectionsLink).toHaveAttribute('data-restricted', 'true');
    expect(
      within(connectionsLink).getByTestId('nav-restricted-lock-connections'),
    ).toBeInTheDocument();

    window.history.replaceState(null, '', '/');
  });

  it('renders header h1 without truncate so long page titles can wrap on narrow viewports', async () => {
    renderAppAs('casey.admin', 'connections');
    const banner = await screen.findByRole('banner');
    const heading = within(banner).getByRole('heading', {
      level: 1,
      name: 'Connections & Snapshots',
    });

    expect(heading).not.toHaveClass('truncate');
    expect(heading).toHaveClass(
      'whitespace-normal',
      'wrap-break-word',
      'leading-snug',
      'sm:leading-7',
    );
    expect(heading.closest('header')?.firstElementChild).toHaveClass('flex-wrap');
  });

  it('restores focus to the desktop and mobile account menu buttons when ChangePasswordDialog closes', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('banner');

    // Desktop account menu -> Change password -> Escape restores focus to desktop menu button.
    const desktopMenuButton = screen.getByRole('button', {
      name: /casey\.admin account menu/i,
    });
    await user.click(desktopMenuButton);
    await user.click(screen.getByRole('menuitem', { name: /change password/i }));

    expect(await screen.findByRole('dialog', { name: /change password/i })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /change password/i })).not.toBeInTheDocument();
    expect(desktopMenuButton).toHaveFocus();

    // Mobile account menu -> Change password -> Cancel restores focus to mobile menu button.
    const mobileMenuButton = screen.getByRole('button', {
      name: /account and theme menu for casey\.admin/i,
    });
    await user.click(mobileMenuButton);
    const mobileMenu = screen.getByRole('dialog', { name: /account and theme menu/i });
    await user.click(within(mobileMenu).getByRole('button', { name: /change password/i }));

    const passwordDialog = await screen.findByRole('dialog', { name: /change password/i });
    await user.click(within(passwordDialog).getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog', { name: /change password/i })).not.toBeInTheDocument();
    expect(mobileMenuButton).toHaveFocus();
  });

  it('renders the plain-language temporary storage banner and rail footer indicator and supports session Hide', async () => {
    server.use(
      http.get(`${API_BASE}/system/status`, () =>
        HttpResponse.json({
          storage_mode: 'in_memory',
          ephemeral: true,
          ignored_database_url: true,
        }),
      ),
    );

    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');

    const banner = await screen.findByTestId('ephemeral-storage-banner');
    expect(banner).toHaveTextContent(
      /temporary storage mode:\s*connections, policies, and keys clear when the server restarts\./i,
    );
    expect(banner).not.toHaveTextContent(/unbak-server/i);
    expect(banner).not.toHaveTextContent(/DATABASE_URL/);

    const railBadge = screen.getByTestId('rail-storage-mode-indicator');
    expect(railBadge.tagName).toBe('BUTTON');
    expect(railBadge).not.toHaveAttribute('title');
    expect(railBadge).toHaveTextContent('In-memory');

    railBadge.focus();
    await user.keyboard('{Enter}');
    const storageDialog = screen.getByRole('dialog', { name: /storage mode details/i });
    expect(storageDialog).toHaveTextContent(
      /temporary storage mode:\s*connections, policies, and keys clear when the server restarts\./i,
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /storage mode details/i })).not.toBeInTheDocument();
    expect(railBadge).toHaveFocus();

    const denyByDefaultBtn = screen.getByRole('button', { name: /^deny-by-default$/i });
    expect(denyByDefaultBtn).not.toHaveAttribute('title');
    denyByDefaultBtn.focus();
    await user.keyboard(' ');
    expect(screen.getByRole('dialog', { name: /deny-by-default details/i })).toHaveTextContent(
      /server-enforced rbac and four-eyes approval/i,
    );
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /deny-by-default details/i }),
    ).not.toBeInTheDocument();
    expect(denyByDefaultBtn).toHaveFocus();

    const workerRailBtn = screen.getByTestId('rail-worker-fleet-indicator');
    expect(workerRailBtn.tagName).toBe('BUTTON');
    expect(workerRailBtn).not.toHaveAttribute('title');
    workerRailBtn.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: /worker fleet status details/i })).toHaveTextContent(
      /active unbak-worker instances online/i,
    );
    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /worker fleet status details/i }),
    ).not.toBeInTheDocument();
    expect(workerRailBtn).toHaveFocus();

    await user.click(within(banner).getByRole('button', { name: /^hide$/i }));
    expect(screen.queryByTestId('ephemeral-storage-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('rail-storage-mode-indicator')).toBeInTheDocument();

    // Switching screens keeps the banner hidden for the session while preserving the rail indicator.
    await user.click(screen.getByRole('link', { name: /catalog/i }));
    await screen.findByRole('heading', { name: 'Catalog Explorer', level: 1 });
    expect(screen.queryByTestId('ephemeral-storage-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('rail-storage-mode-indicator')).toBeInTheDocument();
  });

  it('hides the ephemeral-storage banner and rail indicator when ephemeral is false', async () => {
    server.use(
      http.get(`${API_BASE}/system/status`, () =>
        HttpResponse.json({
          storage_mode: 'postgres',
          ephemeral: false,
          ignored_database_url: false,
        }),
      ),
    );

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    expect(screen.queryByTestId('ephemeral-storage-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('rail-storage-mode-indicator')).not.toBeInTheDocument();
  });

  it('guards both desktop account menu and mobile drawer Sign out controls with UnsavedChangesDialog when edits are unsaved', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    // Make policy dirty so a WorkspaceDirtyGuard is registered.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'SIGNOUT01'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });

    // No standalone desktop header Sign out button or inline role badges are rendered.
    expect(
      within(signedInRegion).queryByRole('button', { name: /sign out/i }),
    ).not.toBeInTheDocument();
    expect(within(signedInRegion).queryByRole('list', { name: 'Roles' })).not.toBeInTheDocument();

    // 1. Desktop user menu renders role badges inside Signed-in user (outside role="menu") and Sign out item; Stay keeps user signed in.
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^alex\.steward account menu$/i }),
    );
    const desktopMenu = screen.getByRole('menu', { name: /^account menu$/i });
    expect(within(signedInRegion).getByRole('list', { name: 'Roles' })).toHaveTextContent(
      'Data Steward',
    );
    expect(within(desktopMenu).queryByRole('list', { name: 'Roles' })).not.toBeInTheDocument();
    expect(
      Array.from(desktopMenu.children).every((child) => child.getAttribute('role') === 'menuitem'),
    ).toBe(true);
    await user.click(within(desktopMenu).getByRole('menuitem', { name: /sign out/i }));
    const menuDialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(menuDialog).getByRole('button', { name: /^stay$/i }));
    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Signed-in user' })).toBeInTheDocument();

    // 2. Mobile drawer Sign out button opens UnsavedChangesDialog; Discard changes signs out and clears drafts.
    await user.click(
      within(signedInRegion).getByRole('button', {
        name: /account and theme menu for alex\.steward/i,
      }),
    );
    const mobileDialog = screen.getByRole('dialog', { name: /account and theme menu/i });
    await user.click(within(mobileDialog).getByRole('button', { name: /sign out/i }));
    const unsavedDialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(unsavedDialog).getByRole('button', { name: /discard changes/i }));

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
  });

  it('saves dirty changes before signing out when choosing Save & continue in UnsavedChangesDialog', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.type(
      within(rowRulesSection).getByLabelText(/row rule expression/i),
      "facility_code = 'SAVESIGNOUT'",
    );
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^alex\.steward account menu$/i }),
    );
    const desktopMenu = screen.getByRole('menu', { name: /^account menu$/i });
    await user.click(within(desktopMenu).getByRole('menuitem', { name: /sign out/i }));
    const dialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(dialog).getByRole('button', { name: /save as v4 & continue/i }));

    expect(await screen.findByRole('heading', { name: /sign in to unbak/i })).toBeInTheDocument();
  });

  it('uses matching UserCog and KeyRound icons for Account & API Tokens and Change password across desktop and mobile menus', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });

    await user.click(
      within(signedInRegion).getByRole('button', { name: /^casey\.admin account menu$/i }),
    );
    const desktopMenu = screen.getByRole('menu', { name: /^account menu$/i });
    const desktopAccountItem = within(desktopMenu).getByRole('menuitem', {
      name: /account & api tokens/i,
    });
    const desktopChangePasswordItem = within(desktopMenu).getByRole('menuitem', {
      name: /change password/i,
    });
    expect(desktopAccountItem.querySelector('svg.lucide-user-cog')).not.toBeNull();
    expect(desktopAccountItem.querySelector('svg.lucide-key-round')).toBeNull();
    expect(desktopChangePasswordItem.querySelector('svg.lucide-key-round')).not.toBeNull();

    await user.keyboard('{Escape}');

    await user.click(
      within(signedInRegion).getByRole('button', {
        name: /account and theme menu for casey\.admin/i,
      }),
    );
    const mobileMenu = screen.getByRole('dialog', { name: /account and theme menu/i });
    const mobileAccountLink = within(mobileMenu).getByRole('link', {
      name: /account & api tokens/i,
    });
    const mobileChangePasswordButton = within(mobileMenu).getByRole('button', {
      name: /change password/i,
    });
    expect(mobileAccountLink.querySelector('svg.lucide-user-cog')).not.toBeNull();
    expect(mobileAccountLink.querySelector('svg.lucide-key-round')).toBeNull();
    expect(mobileChangePasswordButton.querySelector('svg.lucide-key-round')).not.toBeNull();
  });

  it('canonicalizes legacy /security?tab=* URLs to their dedicated routes on load', async () => {
    window.history.replaceState(null, '', '/security?tab=notifications');
    renderAppAs('casey.admin');
    expect(
      await screen.findByRole('heading', { name: 'Alerts & Webhooks', level: 1 }),
    ).toBeVisible();
    expect(window.location.pathname).toBe('/alerts');
    expect(window.location.search).toBe('');
  });

  it('canonicalizes legacy /security?tab=pqc URL to /keys?tab=pqc on load', async () => {
    window.history.replaceState(null, '', '/security?tab=pqc');
    renderAppAs('casey.admin');
    expect(await screen.findByRole('heading', { name: 'Keys & Secrets', level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/keys');
    expect(window.location.search).toBe('?tab=pqc');
  });

  it('canonicalizes legacy /security?tab=system URL to /system on load', async () => {
    window.history.replaceState(null, '', '/security?tab=system');
    renderAppAs('casey.admin');
    expect(await screen.findByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/system');
    expect(window.location.search).toBe('');
  });

  it('mounts a persistent role="status" for passwordNotice and restores focus to #main-content when the 6000ms auto-dismiss timer expires while Dismiss is focused', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const main = screen.getByRole('main');
    const initialStatusNodes = within(main).getAllByRole('status');
    const persistentPasswordStatus = initialStatusNodes.find(
      (node) => node.textContent === '' && node.getAttribute('aria-live') === 'polite',
    );
    expect(persistentPasswordStatus).toBeDefined();

    // Open Change password dialog from desktop account menu.
    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^casey\.admin account menu$/i }),
    );
    const menu = screen.getByRole('menu', { name: /^account menu$/i });
    await user.click(within(menu).getByRole('menuitem', { name: /change password/i }));

    const modal = await screen.findByRole('dialog', { name: /^change password$/i });
    await within(modal).findByText(/ml-kem-768 post-quantum encryption active/i);

    const currentInput = within(modal).getByLabelText(/^current password$/i);
    const newInput = within(modal).getByLabelText(/^new password$/i);
    const confirmInput = within(modal).getByLabelText(/^confirm new password$/i);

    await user.click(currentInput);
    await user.paste('demo-password');
    await user.click(newInput);
    await user.paste('rotated-admin-pass-1');
    await user.click(confirmInput);
    await user.paste('rotated-admin-pass-1');

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await user.click(within(modal).getByRole('button', { name: /update password/i }));

      const statusNode = await within(main).findByText(/password updated\./i);
      expect(statusNode).toBe(persistentPasswordStatus);
      expect(statusNode).toHaveAttribute('role', 'status');
      expect(statusNode).toHaveAttribute('aria-live', 'polite');
      expect(statusNode).toHaveAttribute('aria-atomic', 'true');

      // Let ChangePasswordDialog finish its close focus restoration before the user tabs to Dismiss.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });

      // Focus the Dismiss button inside the passwordNotice banner (outside role="status").
      const dismissButton = within(main).getByRole('button', { name: /^dismiss$/i });
      expect(within(statusNode).queryByRole('button', { name: /^dismiss$/i })).toBeNull();
      act(() => {
        dismissButton.focus();
      });
      expect(dismissButton).toHaveFocus();

      // Advance the remaining 6000ms auto-dismiss timer while Dismiss holds focus.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });

      expect(statusNode).toBeEmptyDOMElement();
      expect(within(main).queryByRole('button', { name: /^dismiss$/i })).toBeNull();
      expect(document.getElementById('main-content')).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens and closes the global command palette on Cmd+K and Ctrl+K, closes open header menus, and navigates to matching resources', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    // Open the desktop account menu first, then press Cmd+K.
    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^casey\.admin account menu$/i }),
    );
    expect(screen.getByRole('menu', { name: /^account menu$/i })).toBeInTheDocument();

    const metaKEvent = new KeyboardEvent('keydown', {
      key: 'k',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(metaKEvent);
    });
    expect(metaKEvent.defaultPrevented).toBe(true);
    expect(screen.queryByRole('menu', { name: /^account menu$/i })).not.toBeInTheDocument();

    const dialog = await screen.findByRole('dialog', { name: /command palette/i });
    const combobox = within(dialog).getByRole('combobox');
    expect(combobox).toHaveFocus();

    // Pressing Ctrl+K while open toggles the palette closed.
    const ctrlKCloseEvent = new KeyboardEvent('keydown', {
      key: 'k',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(ctrlKCloseEvent);
    });
    expect(ctrlKCloseEvent.defaultPrevented).toBe(true);
    expect(screen.queryByRole('dialog', { name: /command palette/i })).not.toBeInTheDocument();

    // Pressing Ctrl+K again opens the palette and allows keyboard navigation to a screen.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    const reopenedDialog = await screen.findByRole('dialog', { name: /command palette/i });
    const reopenedInput = within(reopenedDialog).getByRole('combobox');
    expect(reopenedInput).toHaveFocus();
    await user.paste('System Status');
    expect(within(reopenedDialog).getByRole('option', { name: /system status/i })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await user.keyboard('{Enter}');

    expect(await screen.findByRole('heading', { name: 'System Status', level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/system');
    expect(screen.queryByRole('dialog', { name: /command palette/i })).not.toBeInTheDocument();
  });

  it('ignores Cmd+K and Ctrl+K while another blocking ModalDialog is open', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    // Open mobile navigation drawer (a blocking ModalDialog).
    await user.click(screen.getByRole('button', { name: /open navigation menu/i }));
    expect(screen.getByRole('dialog', { name: /navigation menu/i })).toBeInTheDocument();

    const blockedEvent = new KeyboardEvent('keydown', {
      key: 'k',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(blockedEvent);
    });

    expect(blockedEvent.defaultPrevented).toBe(false);
    expect(screen.queryByRole('dialog', { name: /command palette/i })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /navigation menu/i })).toBeInTheDocument();
  });

  it('opens the command palette from the sidebar Search trigger and restores focus on Escape', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const sidebarSearchButton = screen.getByRole('button', { name: /^search\.\.\.$/i });
    await user.click(sidebarSearchButton);

    const dialog = await screen.findByRole('dialog', { name: /command palette/i });
    expect(within(dialog).getByRole('combobox')).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /command palette/i })).not.toBeInTheDocument();
    expect(sidebarSearchButton).toHaveFocus();
  });

  it('focuses #main-content when selecting the currently active route in the command palette', async () => {
    const user = userEvent.setup();
    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const sidebarSearchButton = screen.getByRole('button', { name: /^search\.\.\.$/i });
    await user.click(sidebarSearchButton);

    const dialog = await screen.findByRole('dialog', { name: /command palette/i });
    await user.paste('Connections & Snapshots');
    const currentScreenOption = within(dialog).getByRole('option', {
      name: /connections & snapshots/i,
    });
    await user.click(currentScreenOption);

    expect(screen.queryByRole('dialog', { name: /command palette/i })).not.toBeInTheDocument();
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('restores focus to the search trigger or #main-content when cancelling UnsavedChangesDialog after picking a route in the command palette', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'policies');
    await screen.findByText('v3');

    // Make the policy draft dirty so navigation triggers UnsavedChangesDialog.
    const rowRulesSection = screen.getByRole('region', { name: /row rules/i });
    await user.click(within(rowRulesSection).getByLabelText(/row rule expression/i));
    await user.paste("facility_code = 'PALETTESTAY'");
    await user.click(within(rowRulesSection).getByRole('button', { name: /^add rule$/i }));

    // 1. Open palette from sidebar Search trigger, pick another screen, and click Stay.
    const sidebarSearchButton = screen.getByRole('button', { name: /^search\.\.\.$/i });
    await user.click(sidebarSearchButton);
    await screen.findByRole('dialog', { name: /command palette/i });
    await user.paste('System Status');
    await user.keyboard('{Enter}');

    expect(screen.queryByRole('dialog', { name: /command palette/i })).not.toBeInTheDocument();
    const unsavedDialog = await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.click(within(unsavedDialog).getByRole('button', { name: /^stay$/i }));

    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
    expect(sidebarSearchButton).toHaveFocus();

    // 2. Open palette via Cmd+K with no focused trigger (document.body), pick another screen, and press Escape.
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await screen.findByRole('dialog', { name: /command palette/i });
    await user.paste('System Status');
    await user.keyboard('{Enter}');

    await screen.findByRole('dialog', { name: /unsaved policy changes/i });
    await user.keyboard('{Escape}');

    expect(
      screen.queryByRole('dialog', { name: /unsaved policy changes/i }),
    ).not.toBeInTheDocument();
    expect(document.getElementById('main-content')).toHaveFocus();
  });

  it('does not mount GlobalCommandPalette or instantiate its four resource queries while closed, and loads them on demand when opened', async () => {
    resetAllLazyLoaders();
    const user = userEvent.setup();
    let paletteImportAttempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'global-command-palette') {
        paletteImportAttempts += 1;
      }
      return importer();
    });

    const pipelinesSpy = vi.spyOn(apiHooks, 'usePipelines');
    const policiesSpy = vi.spyOn(apiHooks, 'usePolicies');
    const connectionsSpy = vi.spyOn(apiHooks, 'useConnections');
    const sinksSpy = vi.spyOn(apiHooks, 'useSinks');

    renderAppAs('casey.admin', 'system');
    await screen.findByRole('heading', { name: 'System Status', level: 1 });

    const sidebarSearchButton = screen.getByRole('button', { name: /^search\.\.\.$/i });
    expect(sidebarSearchButton).toHaveAttribute('aria-expanded', 'false');
    expect(sidebarSearchButton).not.toHaveAttribute('aria-controls');
    expect(screen.queryByRole('dialog', { name: /command palette/i })).not.toBeInTheDocument();
    expect(paletteImportAttempts).toBe(0);
    expect(pipelinesSpy).not.toHaveBeenCalled();
    expect(policiesSpy).not.toHaveBeenCalled();
    expect(connectionsSpy).not.toHaveBeenCalled();
    expect(sinksSpy).not.toHaveBeenCalled();

    await user.click(sidebarSearchButton);

    const dialog = await screen.findByRole('dialog', { name: /command palette/i });
    expect(dialog).toHaveAttribute('id', 'global-command-palette');
    expect(sidebarSearchButton).toHaveAttribute('aria-expanded', 'true');
    expect(sidebarSearchButton).toHaveAttribute('aria-controls', 'global-command-palette');
    expect(paletteImportAttempts).toBe(1);
    expect(pipelinesSpy).toHaveBeenCalled();
    expect(policiesSpy).toHaveBeenCalled();
    expect(connectionsSpy).toHaveBeenCalled();
    expect(sinksSpy).toHaveBeenCalled();
  });

  it('isolates GlobalCommandPalette chunk failures in DialogErrorBoundary, restores focus on dismiss, and retries cleanly', async () => {
    resetAllLazyLoaders();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();

    let shouldFailChunk = true;
    let attempts = 0;
    setLazyImportInterceptor((id, importer) => {
      if (id === 'global-command-palette') {
        attempts += 1;
        if (shouldFailChunk) {
          return Promise.reject(
            new TypeError(
              'Failed to fetch dynamically imported module: GlobalCommandPalette-xyz789.js',
            ),
          );
        }
      }
      return importer();
    });

    renderAppAs('casey.admin', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const sidebarSearchButton = screen.getByRole('button', { name: /^search\.\.\.$/i });
    await user.click(sidebarSearchButton);

    const recoveryDialog = await screen.findByRole('dialog', {
      name: /unable to open command palette/i,
    });
    const alert = within(recoveryDialog).getByRole('alert');
    expect(attempts).toBe(MAX_LAZY_RETRIES + 1);
    expect(alert).toHaveTextContent(
      'This dialog could not be loaded after a brief network interruption. Your current screen and session are still intact.',
    );
    expect(alert).not.toHaveTextContent('GlobalCommandPalette-xyz789.js');
    expect(screen.getByRole('heading', { name: /connections/i, level: 2 })).toBeInTheDocument();

    // Closing the recovery modal resets the failed loader and restores focus to the trigger.
    await user.click(within(recoveryDialog).getByRole('button', { name: 'Close' }));
    expect(
      screen.queryByRole('dialog', { name: /unable to open command palette/i }),
    ).not.toBeInTheDocument();
    expect(sidebarSearchButton).toHaveFocus();

    // Reopening starts a fresh load attempt; Escape dismissal also restores focus.
    await user.click(sidebarSearchButton);
    await screen.findByRole('dialog', { name: /unable to open command palette/i });
    expect(attempts).toBe((MAX_LAZY_RETRIES + 1) * 2);

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', { name: /unable to open command palette/i }),
    ).not.toBeInTheDocument();
    expect(sidebarSearchButton).toHaveFocus();

    // Opening via Cmd+K and clicking Try again once connectivity recovers loads the palette in place.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    const retryDialog = await screen.findByRole('dialog', {
      name: /unable to open command palette/i,
    });

    shouldFailChunk = false;
    await user.click(within(retryDialog).getByRole('button', { name: 'Try again' }));

    const paletteDialog = await screen.findByRole('dialog', { name: /command palette/i });
    expect(within(paletteDialog).getByRole('combobox')).toHaveFocus();
  });

  describe('search shortcut hint platform detection', () => {
    function stubNavigatorPlatform({
      userAgent,
      userAgentData,
    }: {
      userAgent: string;
      userAgentData?: { platform?: string };
    }) {
      vi.stubGlobal('navigator', {
        ...window.navigator,
        userAgent,
        userAgentData,
      });
    }

    async function renderAndAssertShortcutHint(expectedHint: '⌘K' | 'Ctrl+K') {
      renderAppAs('casey.admin', 'connections');
      await screen.findByRole('heading', { name: /connections/i, level: 2 });

      const sidebarSearchButton = screen.getByRole('button', { name: /^search\.\.\.$/i });
      const headerSearchButton = screen.getByRole('button', { name: /^search console$/i });

      expect(sidebarSearchButton.querySelector('kbd')).toHaveTextContent(expectedHint);
      expect(headerSearchButton.querySelector('kbd')).toHaveTextContent(expectedHint);
    }

    it('renders ⌘K when navigator.userAgentData.platform is macOS', async () => {
      stubNavigatorPlatform({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
        userAgentData: { platform: 'macOS' },
      });

      await renderAndAssertShortcutHint('⌘K');
    });

    it('renders Ctrl+K when navigator.userAgentData.platform is Windows', async () => {
      stubNavigatorPlatform({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        userAgentData: { platform: 'Windows' },
      });

      await renderAndAssertShortcutHint('Ctrl+K');
    });

    it('falls back to navigator.userAgent for Apple platforms when userAgentData is absent', async () => {
      stubNavigatorPlatform({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      });

      await renderAndAssertShortcutHint('⌘K');
    });

    it('falls back to navigator.userAgent for non-Apple platforms when userAgentData is absent', async () => {
      stubNavigatorPlatform({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Gecko/20100101 Firefox/135.0',
      });

      await renderAndAssertShortcutHint('Ctrl+K');
    });

    it('falls back to navigator.userAgent when userAgentData.platform is empty', async () => {
      stubNavigatorPlatform({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
        userAgentData: { platform: '' },
      });

      await renderAndAssertShortcutHint('⌘K');
    });

    it('renders Ctrl+K when userAgentData.platform is empty and userAgent is non-Apple', async () => {
      stubNavigatorPlatform({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
        userAgentData: { platform: '' },
      });

      await renderAndAssertShortcutHint('Ctrl+K');
    });
  });

  it('shows SSO badge without title, inline issuer note, and omits Change password in desktop and mobile menus for oidc users', async () => {
    const user = userEvent.setup();
    const session = issueMockSession('casey.admin');
    const oidcUser = {
      ...session.user,
      auth_source: 'oidc' as const,
      sso_issuer: 'https://acme.okta.com/oauth2/default',
    };

    server.use(http.get(`${API_BASE}/auth/me`, () => HttpResponse.json(oidcUser)));

    render(<App initialScreen="connections" initialSession={{ ...session, user: oidcUser }} />);

    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });

    // Desktop account menu: SSO badge without hover-only title + visible issuer note, no Change password.
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^casey\.admin account menu$/i }),
    );
    const desktopMenu = screen.getByRole('menu', { name: /^account menu$/i });
    const desktopContainer = desktopMenu.parentElement!;
    const desktopSsoBadge = within(desktopContainer).getByText(/^SSO$/);
    expect(desktopSsoBadge).not.toHaveAttribute('title');
    expect(desktopSsoBadge).not.toHaveAttribute('tabindex');
    const desktopIssuerNote = within(desktopContainer).getByText(
      /sign-in credentials are managed by your sso identity provider/i,
    );
    expect(desktopIssuerNote).toHaveTextContent('https://acme.okta.com/oauth2/default');
    expect(desktopIssuerNote).toHaveClass('wrap-anywhere');
    expect(
      within(desktopMenu).queryByRole('menuitem', { name: /change password/i }),
    ).not.toBeInTheDocument();
    expect(within(desktopMenu).getByRole('menuitem', { name: /sign out/i })).toBeInTheDocument();

    await user.keyboard('{Escape}');

    // Mobile account menu: SSO badge without hover-only title + visible issuer note, no Change password.
    await user.click(
      within(signedInRegion).getByRole('button', {
        name: /account and theme menu for casey\.admin/i,
      }),
    );
    const mobileMenu = screen.getByRole('dialog', { name: /account and theme menu/i });
    const mobileSsoBadge = within(mobileMenu).getByText(/^SSO$/);
    expect(mobileSsoBadge).not.toHaveAttribute('title');
    expect(mobileSsoBadge).not.toHaveAttribute('tabindex');
    const mobileIssuerNote = within(mobileMenu).getByText(
      /sign-in credentials are managed by your sso identity provider/i,
    );
    expect(mobileIssuerNote).toHaveTextContent('https://acme.okta.com/oauth2/default');
    expect(mobileIssuerNote).toHaveClass('wrap-anywhere');
    expect(
      within(mobileMenu).queryByRole('button', { name: /change password/i }),
    ).not.toBeInTheDocument();
    expect(within(mobileMenu).getByRole('button', { name: /sign out/i })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /^change password$/i })).not.toBeInTheDocument();
  });

  it('renders generic SSO credentials note without title or empty issuer label when sso_issuer is absent', async () => {
    const user = userEvent.setup();
    const session = issueMockSession('casey.admin');
    const oidcUser = {
      ...session.user,
      auth_source: 'oidc' as const,
      sso_issuer: null,
    };

    server.use(http.get(`${API_BASE}/auth/me`, () => HttpResponse.json(oidcUser)));

    render(<App initialScreen="connections" initialSession={{ ...session, user: oidcUser }} />);

    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });

    await user.click(
      within(signedInRegion).getByRole('button', { name: /^casey\.admin account menu$/i }),
    );
    const desktopMenu = screen.getByRole('menu', { name: /^account menu$/i });
    const desktopContainer = desktopMenu.parentElement!;
    expect(within(desktopContainer).getByText(/^SSO$/)).not.toHaveAttribute('title');
    expect(
      within(desktopContainer).getByText(
        /^Sign-in credentials are managed by your SSO identity provider\.$/,
      ),
    ).toBeInTheDocument();

    await user.keyboard('{Escape}');

    await user.click(
      within(signedInRegion).getByRole('button', {
        name: /account and theme menu for casey\.admin/i,
      }),
    );
    const mobileMenu = screen.getByRole('dialog', { name: /account and theme menu/i });
    expect(within(mobileMenu).getByText(/^SSO$/)).not.toHaveAttribute('title');
    expect(
      within(mobileMenu).getByText(
        /^Sign-in credentials are managed by your SSO identity provider\.$/,
      ),
    ).toBeInTheDocument();
  });

  it('renders API Docs links targeting /api/docs in the sidebar, mobile drawer, and account menus', async () => {
    const user = userEvent.setup();
    renderAppAs('alex.steward', 'connections');
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const expectedHref = `${API_BASE}/docs`;

    // 1. Desktop sidebar footer link
    const sidebarDocsLink = screen.getByTestId('rail-api-docs-link');
    expect(sidebarDocsLink).toHaveTextContent('API Docs');
    expect(sidebarDocsLink).toHaveAttribute('href', expectedHref);
    expect(sidebarDocsLink).toHaveAttribute('target', '_blank');
    expect(sidebarDocsLink).toHaveAttribute('rel', 'noopener noreferrer');

    // 2. Mobile navigation drawer footer link
    await user.click(screen.getByRole('button', { name: /open navigation menu/i }));
    const mobileDrawer = screen.getByRole('dialog', { name: /navigation menu/i });
    const drawerDocsLink = within(mobileDrawer).getByRole('link', { name: /api docs/i });
    expect(drawerDocsLink).toHaveAttribute('href', expectedHref);
    expect(drawerDocsLink).toHaveAttribute('target', '_blank');
    expect(drawerDocsLink).toHaveAttribute('rel', 'noopener noreferrer');
    await user.keyboard('{Escape}');

    // 3. Desktop account menu link
    const signedInRegion = screen.getByRole('region', { name: 'Signed-in user' });
    await user.click(
      within(signedInRegion).getByRole('button', { name: /^alex\.steward account menu$/i }),
    );
    const desktopMenu = screen.getByRole('menu', { name: /^account menu$/i });
    const desktopMenuDocsLink = within(desktopMenu).getByRole('menuitem', { name: /api docs/i });
    expect(desktopMenuDocsLink).toHaveAttribute('href', expectedHref);
    expect(desktopMenuDocsLink).toHaveAttribute('target', '_blank');
    expect(desktopMenuDocsLink).toHaveAttribute('rel', 'noopener noreferrer');
    await user.keyboard('{Escape}');

    // 4. Mobile account menu link
    await user.click(
      within(signedInRegion).getByRole('button', {
        name: /account and theme menu for alex\.steward/i,
      }),
    );
    const mobileMenu = screen.getByRole('dialog', { name: /account and theme menu/i });
    const mobileMenuDocsLink = within(mobileMenu).getByRole('link', { name: /api docs/i });
    expect(mobileMenuDocsLink).toHaveAttribute('href', expectedHref);
    expect(mobileMenuDocsLink).toHaveAttribute('target', '_blank');
    expect(mobileMenuDocsLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('marks Users & Access as restricted in the sidebar and omits it from GlobalCommandPalette for workspace admins', async () => {
    const user = userEvent.setup();
    const baseSession = issueMockSession('casey.admin');
    const workspaceAdminSession = {
      ...baseSession,
      user: {
        ...baseSession.user,
        id: '00000000-0000-4000-8001-000000000123',
        username: 'alex.workspace-admin',
        display_name: 'Alex Workspace Admin',
        is_platform_admin: false,
        roles: ['admin'],
        permissions: [
          'catalog:read' as const,
          'connections:manage' as const,
          'users:manage' as const,
          'roles:manage' as const,
          'system:settings_manage' as const,
          'keys:manage' as const,
          'audit:read' as const,
        ],
      },
    };

    render(<App initialScreen="connections" initialSession={workspaceAdminSession} />);
    await screen.findByRole('heading', { name: /connections/i, level: 2 });

    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    const usersLink = within(nav).getByRole('link', { name: 'Users & Access (restricted)' });
    expect(usersLink).toHaveAttribute('data-restricted', 'true');
    expect(within(usersLink).getByTestId('nav-restricted-lock-users')).toBeInTheDocument();

    // Open GlobalCommandPalette and confirm Users & Access is omitted.
    await user.click(screen.getByRole('button', { name: /search\.\.\./i }));
    const paletteInput = await screen.findByRole('combobox');
    await user.type(paletteInput, 'Users & Access');
    expect(screen.queryByRole('option', { name: /users & access/i })).not.toBeInTheDocument();
  });
});
