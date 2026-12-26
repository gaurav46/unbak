import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Tabs, type TabItem } from './Tabs';

type DemoTab = 'alpha' | 'beta' | 'gamma';

const THREE_TABS: readonly TabItem<DemoTab>[] = [
  { id: 'alpha', label: 'Alpha' },
  { id: 'beta', label: 'Beta' },
  { id: 'gamma', label: 'Gamma' },
];

function StatefulTabs({
  tabs = THREE_TABS,
  initialTab = 'alpha',
  onRenderPanel,
}: {
  tabs?: readonly TabItem<DemoTab>[];
  initialTab?: DemoTab;
  onRenderPanel?: (tabId: DemoTab) => void;
}) {
  const [active, setActive] = useState<DemoTab>(initialTab);
  return (
    <Tabs
      tabs={tabs}
      activeTab={active}
      onTabChange={setActive}
      ariaLabel="Demo sections"
      renderPanel={(tabId) => {
        onRenderPanel?.(tabId);
        return <p>{`Panel content for ${tabId}`}</p>;
      }}
    />
  );
}

describe('Tabs', () => {
  it('renders ARIA tablist, tab, and tabpanel semantics with matching ids and lazy inactive panels', () => {
    const onRenderPanel = vi.fn();
    render(<StatefulTabs onRenderPanel={onRenderPanel} />);

    const tablist = screen.getByRole('tablist', { name: 'Demo sections' });
    expect(tablist).toBeInTheDocument();

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const betaTab = screen.getByRole('tab', { name: 'Beta' });
    const gammaTab = screen.getByRole('tab', { name: 'Gamma' });

    expect(alphaTab).toHaveAttribute('aria-selected', 'true');
    expect(alphaTab).toHaveAttribute('tabindex', '0');
    expect(betaTab).toHaveAttribute('aria-selected', 'false');
    expect(betaTab).toHaveAttribute('tabindex', '-1');
    expect(gammaTab).toHaveAttribute('aria-selected', 'false');
    expect(gammaTab).toHaveAttribute('tabindex', '-1');

    // Every tab's aria-controls resolves to a matching role="tabpanel" with aria-labelledby.
    for (const tab of [alphaTab, betaTab, gammaTab]) {
      const controlsId = tab.getAttribute('aria-controls');
      expect(controlsId).toBeTruthy();
      const panel = document.getElementById(controlsId!);
      expect(panel).not.toBeNull();
      expect(panel).toHaveAttribute('role', 'tabpanel');
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    }

    // Active panel is visible and focusable; inactive panels are hidden and unmounted.
    const activePanel = screen.getByRole('tabpanel', { name: 'Alpha' });
    expect(activePanel).toHaveAttribute('tabindex', '0');
    expect(activePanel).not.toHaveAttribute('hidden');
    expect(activePanel).toHaveTextContent('Panel content for alpha');

    const betaPanel = document.getElementById(betaTab.getAttribute('aria-controls')!);
    const gammaPanel = document.getElementById(gammaTab.getAttribute('aria-controls')!);
    expect(betaPanel).toHaveAttribute('hidden');
    expect(betaPanel).toBeEmptyDOMElement();
    expect(gammaPanel).toHaveAttribute('hidden');
    expect(gammaPanel).toBeEmptyDOMElement();

    expect(onRenderPanel).toHaveBeenCalledTimes(1);
    expect(onRenderPanel).toHaveBeenCalledWith('alpha');
  });

  it('supports ArrowRight, ArrowLeft, Home, and End with wrap-around, selection, and focus', async () => {
    const user = userEvent.setup();
    render(<StatefulTabs />);

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const betaTab = screen.getByRole('tab', { name: 'Beta' });
    const gammaTab = screen.getByRole('tab', { name: 'Gamma' });

    alphaTab.focus();
    expect(alphaTab).toHaveFocus();

    await user.keyboard('{ArrowRight}');
    expect(betaTab).toHaveFocus();
    expect(betaTab).toHaveAttribute('aria-selected', 'true');
    expect(betaTab).toHaveAttribute('tabindex', '0');
    expect(alphaTab).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tabpanel', { name: 'Beta' })).toHaveTextContent(
      'Panel content for beta',
    );

    await user.keyboard('{ArrowRight}');
    expect(gammaTab).toHaveFocus();
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');

    // Wrap around from last tab to first tab.
    await user.keyboard('{ArrowRight}');
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');

    // Wrap around from first tab to last tab.
    await user.keyboard('{ArrowLeft}');
    expect(gammaTab).toHaveFocus();
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');

    // Home jumps to first tab; End jumps to last tab.
    await user.keyboard('{Home}');
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{End}');
    expect(gammaTab).toHaveFocus();
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps focus on a single tab without errors for arrow, Home, and End keys', async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();
    render(
      <Tabs
        tabs={[{ id: 'alpha', label: 'Only Tab' }]}
        activeTab="alpha"
        onTabChange={onTabChange}
        ariaLabel="Single tab"
        renderPanel={() => <p>Solo content</p>}
      />,
    );

    const soloTab = screen.getByRole('tab', { name: 'Only Tab' });
    soloTab.focus();

    for (const key of ['{ArrowRight}', '{ArrowLeft}', '{Home}', '{End}']) {
      await user.keyboard(key);
      expect(soloTab).toHaveFocus();
      expect(soloTab).toHaveAttribute('aria-selected', 'true');
      expect(soloTab).toHaveAttribute('tabindex', '0');
    }

    expect(onTabChange).not.toHaveBeenCalled();
  });

  it('falls back to the first tab with tabIndex=0 if activeTab disappears from tabs', () => {
    const onTabChange = vi.fn();
    const { rerender } = render(
      <Tabs
        tabs={THREE_TABS}
        activeTab="gamma"
        onTabChange={onTabChange}
        ariaLabel="Dynamic tabs"
        renderPanel={(tabId) => <p>{`Panel ${tabId}`}</p>}
      />,
    );

    expect(screen.getByRole('tab', { name: 'Gamma' })).toHaveAttribute('tabindex', '0');

    rerender(
      <Tabs
        tabs={THREE_TABS.slice(0, 2)}
        activeTab="gamma"
        onTabChange={onTabChange}
        ariaLabel="Dynamic tabs"
        renderPanel={(tabId) => <p>{`Panel ${tabId}`}</p>}
      />,
    );

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');
    expect(alphaTab).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('tabpanel', { name: 'Alpha' })).toHaveTextContent('Panel alpha');
  });

  it('renders optional icon, badge, and renderHeader slots while preserving ARIA tab-panel wiring and keyboard navigation', async () => {
    const user = userEvent.setup();
    const tabsWithSlots: readonly TabItem<DemoTab>[] = [
      {
        id: 'alpha',
        label: 'Alpha',
        icon: <span data-testid="alpha-icon" aria-hidden="true" />,
      },
      {
        id: 'beta',
        label: 'Beta',
        icon: <span data-testid="beta-icon" aria-hidden="true" />,
        badge: <span data-testid="beta-badge">4</span>,
      },
    ];

    function StatefulToolbarTabs() {
      const [active, setActive] = useState<DemoTab>('alpha');
      return (
        <Tabs
          tabs={tabsWithSlots}
          activeTab={active}
          onTabChange={setActive}
          ariaLabel="Toolbar sections"
          renderHeader={(tabList) => (
            <div data-testid="custom-header">
              <span>Toolbar prefix</span>
              {tabList}
              <span>Toolbar suffix</span>
            </div>
          )}
          renderPanel={(tabId) => <p>{`Toolbar panel ${tabId}`}</p>}
        />
      );
    }

    render(<StatefulToolbarTabs />);

    const header = screen.getByTestId('custom-header');
    expect(header).toHaveTextContent('Toolbar prefix');
    expect(header).toHaveTextContent('Toolbar suffix');
    expect(header).toContainElement(screen.getByRole('tablist', { name: 'Toolbar sections' }));

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const betaTab = screen.getByRole('tab', { name: /beta/i });

    expect(alphaTab).toContainElement(screen.getByTestId('alpha-icon'));
    expect(betaTab).toContainElement(screen.getByTestId('beta-icon'));
    expect(betaTab).toContainElement(screen.getByTestId('beta-badge'));
    expect(screen.getByTestId('beta-badge')).toHaveTextContent('4');

    const alphaPanel = document.getElementById(alphaTab.getAttribute('aria-controls')!);
    expect(alphaPanel).toHaveAttribute('role', 'tabpanel');
    expect(alphaPanel).toHaveAttribute('aria-labelledby', alphaTab.id);
    expect(alphaPanel).toHaveTextContent('Toolbar panel alpha');

    alphaTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(betaTab).toHaveFocus();
    expect(betaTab).toHaveAttribute('aria-selected', 'true');
    expect(betaTab).toHaveAttribute('tabindex', '0');
    expect(alphaTab).toHaveAttribute('tabindex', '-1');

    const betaPanel = document.getElementById(betaTab.getAttribute('aria-controls')!);
    expect(betaPanel).toHaveAttribute('role', 'tabpanel');
    expect(betaPanel).toHaveAttribute('aria-labelledby', betaTab.id);
    expect(betaPanel).not.toHaveAttribute('hidden');
    expect(betaPanel).toHaveTextContent('Toolbar panel beta');
  });

  it('supports variant="segmented" with compact segmented styling, focus outlines, keyboard navigation, and unique IDs across instances', async () => {
    const user = userEvent.setup();

    function SegmentedPair() {
      const [first, setFirst] = useState<DemoTab>('alpha');
      const [second, setSecond] = useState<DemoTab>('beta');
      return (
        <div>
          <Tabs
            variant="segmented"
            tabs={THREE_TABS}
            activeTab={first}
            onTabChange={setFirst}
            ariaLabel="Primary segmented"
            renderHeader={(tabList) => (
              <div>
                <span>Primary label</span>
                {tabList}
              </div>
            )}
            renderPanel={(tabId) => <p>{`Primary ${tabId}`}</p>}
          />
          <Tabs
            variant="segmented"
            tabs={THREE_TABS}
            activeTab={second}
            onTabChange={setSecond}
            ariaLabel="Secondary segmented"
            renderPanel={(tabId) => <p>{`Secondary ${tabId}`}</p>}
          />
        </div>
      );
    }

    render(<SegmentedPair />);

    const primaryList = screen.getByRole('tablist', { name: 'Primary segmented' });
    const secondaryList = screen.getByRole('tablist', { name: 'Secondary segmented' });
    expect(primaryList).toHaveClass('inline-flex', 'rounded-lg', 'bg-slate-100/90');

    const primaryTabs = Array.from(primaryList.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const secondaryTabs = Array.from(
      secondaryList.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    expect(primaryTabs).toHaveLength(3);
    expect(secondaryTabs).toHaveLength(3);

    const [alphaTab, betaTab, gammaTab] = primaryTabs;
    expect(alphaTab).toHaveClass(
      'rounded-md',
      'bg-white',
      'text-indigo-700',
      'focus-visible:outline-solid',
      'focus-visible:outline-2',
    );
    expect(betaTab).toHaveClass(
      'rounded-md',
      'text-slate-600',
      'focus-visible:outline-solid',
      'focus-visible:outline-2',
    );
    expect(alphaTab).toHaveAttribute('tabindex', '0');
    expect(betaTab).toHaveAttribute('tabindex', '-1');
    expect(gammaTab).toHaveAttribute('tabindex', '-1');

    // Multiple open Tabs instances produce distinct tab and tabpanel IDs.
    const allTabIds = [...primaryTabs, ...secondaryTabs].map((tab) => tab.id);
    const allPanelIds = [...primaryTabs, ...secondaryTabs].map((tab) =>
      tab.getAttribute('aria-controls'),
    );
    expect(new Set(allTabIds).size).toBe(6);
    expect(new Set(allPanelIds).size).toBe(6);

    const primaryAlphaPanel = document.getElementById(alphaTab!.getAttribute('aria-controls')!);
    expect(primaryAlphaPanel).toHaveAttribute('role', 'tabpanel');
    expect(primaryAlphaPanel).toHaveAttribute('aria-labelledby', alphaTab!.id);
    expect(primaryAlphaPanel).toHaveAttribute('tabindex', '0');
    expect(primaryAlphaPanel).toHaveClass('focus-visible:outline-solid', 'focus-visible:outline-2');
    expect(primaryAlphaPanel).toHaveTextContent('Primary alpha');

    alphaTab!.focus();
    await user.keyboard('{ArrowRight}');
    expect(betaTab).toHaveFocus();
    expect(betaTab).toHaveAttribute('aria-selected', 'true');
    expect(betaTab).toHaveAttribute('tabindex', '0');
    expect(alphaTab).toHaveAttribute('tabindex', '-1');

    await user.keyboard('{End}');
    expect(gammaTab).toHaveFocus();
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowRight}');
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowLeft}');
    expect(gammaTab).toHaveFocus();
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Home}');
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');
  });

  it('supports variant="underline" with optional testId, underline styling, renderHeader, and keyboard focus sync', async () => {
    const user = userEvent.setup();
    const underlineTabs: readonly TabItem<DemoTab>[] = [
      { id: 'alpha', label: 'Alpha', testId: 'underline-tab-alpha' },
      { id: 'beta', label: 'Beta', testId: 'underline-tab-beta' },
      { id: 'gamma', label: 'Gamma', testId: 'underline-tab-gamma' },
    ];

    function UnderlineTabsDemo() {
      const [active, setActive] = useState<DemoTab>('alpha');
      return (
        <Tabs
          variant="underline"
          tabs={underlineTabs}
          activeTab={active}
          onTabChange={setActive}
          ariaLabel="Underline views"
          renderHeader={(tabList) => (
            <div data-testid="underline-header">
              {tabList}
              <span>Status strip</span>
            </div>
          )}
          renderPanel={(tabId) => <p>{`Underline panel ${tabId}`}</p>}
        />
      );
    }

    render(<UnderlineTabsDemo />);

    const tablist = screen.getByRole('tablist', { name: 'Underline views' });
    expect(tablist).toHaveClass('flex', 'items-center', 'gap-5', '-mb-3');
    expect(screen.getByTestId('underline-header')).toContainElement(tablist);

    const alphaTab = screen.getByTestId('underline-tab-alpha');
    const betaTab = screen.getByTestId('underline-tab-beta');
    const gammaTab = screen.getByTestId('underline-tab-gamma');

    expect(alphaTab).toHaveAttribute('role', 'tab');
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');
    expect(alphaTab).toHaveAttribute('tabindex', '0');
    expect(alphaTab).toHaveClass(
      'border-b-2',
      'border-indigo-700',
      'font-semibold',
      'text-indigo-800',
    );
    expect(betaTab).toHaveAttribute('aria-selected', 'false');
    expect(betaTab).toHaveAttribute('tabindex', '-1');
    expect(betaTab).toHaveClass(
      'border-b-2',
      'border-transparent',
      'font-medium',
      'text-slate-600',
    );

    alphaTab.focus();
    expect(alphaTab).toHaveFocus();

    await user.keyboard('{ArrowRight}');
    expect(betaTab).toHaveFocus();
    expect(betaTab).toHaveAttribute('aria-selected', 'true');
    expect(betaTab).toHaveAttribute('tabindex', '0');
    expect(alphaTab).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('tabpanel', { name: 'Beta' })).toHaveTextContent(
      'Underline panel beta',
    );

    await user.keyboard('{End}');
    expect(gammaTab).toHaveFocus();
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Home}');
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');
  });
});
