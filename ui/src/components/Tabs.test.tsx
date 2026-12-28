import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Tabs, type TabItem } from './Tabs';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';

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

  it('keeps focus on the active tab when onTabChange rejects Arrow, Home, or End switches', async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();

    render(
      <Tabs
        tabs={THREE_TABS}
        activeTab="beta"
        onTabChange={onTabChange}
        ariaLabel="Guarded sections"
        renderPanel={(tabId) => <p>{`Panel content for ${tabId}`}</p>}
      />,
    );

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const betaTab = screen.getByRole('tab', { name: 'Beta' });
    const gammaTab = screen.getByRole('tab', { name: 'Gamma' });

    betaTab.focus();
    expect(betaTab).toHaveFocus();

    for (const [key, expectedTarget] of [
      ['{ArrowRight}', 'gamma'],
      ['{ArrowLeft}', 'alpha'],
      ['{Home}', 'alpha'],
      ['{End}', 'gamma'],
    ] as const) {
      await user.keyboard(key);
      expect(onTabChange).toHaveBeenLastCalledWith(expectedTarget);
      expect(betaTab).toHaveFocus();
      expect(betaTab).toHaveAttribute('aria-selected', 'true');
      expect(betaTab).toHaveAttribute('tabindex', '0');
      expect(alphaTab).toHaveAttribute('aria-selected', 'false');
      expect(alphaTab).toHaveAttribute('tabindex', '-1');
      expect(gammaTab).toHaveAttribute('aria-selected', 'false');
      expect(gammaTab).toHaveAttribute('tabindex', '-1');
    }
  });

  it('restores focus to the active tab on Stay or Escape in UnsavedChangesDialog and does not replay stale focus later', async () => {
    const user = userEvent.setup();

    function GuardedTabsDemo() {
      const [active, setActive] = useState<DemoTab>('alpha');
      const [pendingTab, setPendingTab] = useState<DemoTab | null>(null);

      return (
        <div>
          <Tabs
            tabs={THREE_TABS}
            activeTab={active}
            onTabChange={(nextTab) => {
              if (nextTab !== active) {
                setPendingTab(nextTab);
              }
            }}
            ariaLabel="Guarded modal tabs"
            renderPanel={(tabId) => <p>{`Panel content for ${tabId}`}</p>}
          />
          <button type="button" onClick={() => setActive('beta')}>
            Programmatically open Beta
          </button>
          <UnsavedChangesDialog
            open={pendingTab !== null}
            title="Unsaved changes"
            description="Discard or save your edits before switching tabs."
            saving={false}
            saveError={null}
            onStay={() => setPendingTab(null)}
            onDiscard={() => {
              if (pendingTab) {
                setActive(pendingTab);
              }
              setPendingTab(null);
            }}
            onSaveAndContinue={() => {
              if (pendingTab) {
                setActive(pendingTab);
              }
              setPendingTab(null);
            }}
          />
        </div>
      );
    }

    render(<GuardedTabsDemo />);

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const betaTab = screen.getByRole('tab', { name: 'Beta' });

    // Cancel via Stay button.
    alphaTab.focus();
    await user.keyboard('{ArrowRight}');
    const stayButton = screen.getByRole('button', { name: 'Stay' });
    expect(stayButton).toHaveFocus();
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');
    expect(betaTab).toHaveAttribute('aria-selected', 'false');

    await user.click(stayButton);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('tabindex', '0');

    // Cancel via Escape key.
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('button', { name: 'Stay' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('tabindex', '0');

    // A later programmatic switch to the previously requested tab must not replay stale focus.
    const externalTrigger = screen.getByRole('button', { name: 'Programmatically open Beta' });
    await user.click(externalTrigger);
    expect(betaTab).toHaveAttribute('aria-selected', 'true');
    expect(betaTab).toHaveAttribute('tabindex', '0');
    expect(externalTrigger).toHaveFocus();
    expect(betaTab).not.toHaveFocus();
  });

  it('focuses the newly active tab after Discard or Save & continue in UnsavedChangesDialog', async () => {
    const user = userEvent.setup();

    function DeferredTabsDemo() {
      const [active, setActive] = useState<DemoTab>('alpha');
      const [pendingTab, setPendingTab] = useState<DemoTab | null>(null);

      return (
        <div>
          <Tabs
            tabs={THREE_TABS}
            activeTab={active}
            onTabChange={(nextTab) => {
              if (nextTab !== active) {
                setPendingTab(nextTab);
              }
            }}
            ariaLabel="Deferred modal tabs"
            renderPanel={(tabId) => <p>{`Panel content for ${tabId}`}</p>}
          />
          <UnsavedChangesDialog
            open={pendingTab !== null}
            title="Unsaved changes"
            description="Discard or save your edits before switching tabs."
            saving={false}
            saveError={null}
            onStay={() => setPendingTab(null)}
            onDiscard={() => {
              if (pendingTab) {
                setActive(pendingTab);
              }
              setPendingTab(null);
            }}
            onSaveAndContinue={() => {
              if (pendingTab) {
                setActive(pendingTab);
              }
              setPendingTab(null);
            }}
          />
        </div>
      );
    }

    render(<DeferredTabsDemo />);

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const betaTab = screen.getByRole('tab', { name: 'Beta' });
    const gammaTab = screen.getByRole('tab', { name: 'Gamma' });

    // Confirm with Discard changes.
    alphaTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(betaTab).toHaveAttribute('aria-selected', 'true');
    expect(betaTab).toHaveAttribute('tabindex', '0');
    expect(betaTab).toHaveFocus();

    // Confirm with Save & continue.
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save & continue' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');
    expect(gammaTab).toHaveAttribute('tabindex', '0');
    expect(gammaTab).toHaveFocus();
  });

  it('clears stale pending keyboard focus when activeTab changes externally or a tab is clicked', async () => {
    const user = userEvent.setup();

    function ExternalChangeTabsDemo() {
      const [active, setActive] = useState<DemoTab>('alpha');
      const [blockChange, setBlockChange] = useState(true);

      return (
        <div>
          <Tabs
            tabs={THREE_TABS}
            activeTab={active}
            onTabChange={(nextTab) => {
              if (!blockChange) {
                setActive(nextTab);
              }
            }}
            ariaLabel="External change tabs"
            renderPanel={(tabId) => <p>{`Panel content for ${tabId}`}</p>}
          />
          <button type="button" onClick={() => setActive('gamma')}>
            Switch to Gamma
          </button>
          <button type="button" onClick={() => setActive('beta')}>
            Switch to Beta
          </button>
          <button type="button" onClick={() => setBlockChange(false)}>
            Allow switches
          </button>
        </div>
      );
    }

    render(<ExternalChangeTabsDemo />);

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const betaTab = screen.getByRole('tab', { name: 'Beta' });
    const gammaTab = screen.getByRole('tab', { name: 'Gamma' });

    // Request Beta via keyboard while blocked, then switch externally to Gamma and later Beta.
    alphaTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(alphaTab).toHaveFocus();

    const switchGamma = screen.getByRole('button', { name: 'Switch to Gamma' });
    await user.click(switchGamma);
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');
    expect(switchGamma).toHaveFocus();

    const switchBeta = screen.getByRole('button', { name: 'Switch to Beta' });
    await user.click(switchBeta);
    expect(betaTab).toHaveAttribute('aria-selected', 'true');
    expect(switchBeta).toHaveFocus();
    expect(betaTab).not.toHaveFocus();

    // Request Gamma via keyboard while blocked, then click Alpha to clear pending target.
    betaTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(betaTab).toHaveFocus();

    await user.click(alphaTab);
    await user.click(screen.getByRole('button', { name: 'Allow switches' }));
    await user.click(switchGamma);
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');
    expect(switchGamma).toHaveFocus();
    expect(gammaTab).not.toHaveFocus();
  });

  it('keeps focus on active tab without calling onTabChange when Home or End targets the already-active tab', async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();

    render(
      <Tabs
        tabs={THREE_TABS}
        activeTab="alpha"
        onTabChange={onTabChange}
        ariaLabel="No-op boundary tabs"
        renderPanel={(tabId) => <p>{`Panel content for ${tabId}`}</p>}
      />,
    );

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    alphaTab.focus();
    await user.keyboard('{Home}');

    expect(onTabChange).not.toHaveBeenCalled();
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');
    expect(alphaTab).toHaveAttribute('tabindex', '0');
  });

  it('skips disabled tabs on ArrowRight, ArrowLeft, Home, and End and stays on active tab when all others are disabled', async () => {
    const user = userEvent.setup();
    const tabsWithMiddleDisabled: readonly TabItem<DemoTab>[] = [
      { id: 'alpha', label: 'Alpha' },
      { id: 'beta', label: 'Beta', disabled: true },
      { id: 'gamma', label: 'Gamma' },
    ];

    render(<StatefulTabs tabs={tabsWithMiddleDisabled} />);

    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const betaTab = screen.getByRole('tab', { name: 'Beta' });
    const gammaTab = screen.getByRole('tab', { name: 'Gamma' });

    expect(betaTab).toBeDisabled();
    expect(alphaTab).not.toBeDisabled();
    expect(gammaTab).not.toBeDisabled();

    alphaTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(gammaTab).toHaveFocus();
    expect(gammaTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowLeft}');
    expect(alphaTab).toHaveFocus();
    expect(alphaTab).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{End}');
    expect(gammaTab).toHaveFocus();

    await user.keyboard('{Home}');
    expect(alphaTab).toHaveFocus();

    // When all other tabs are disabled, navigation keys stay on the active tab without looping.
    const onTabChange = vi.fn();
    const onlyMiddleEnabled: readonly TabItem<DemoTab>[] = [
      { id: 'alpha', label: 'Alpha', disabled: true },
      { id: 'beta', label: 'Beta' },
      { id: 'gamma', label: 'Gamma', disabled: true },
    ];

    render(
      <Tabs
        tabs={onlyMiddleEnabled}
        activeTab="beta"
        onTabChange={onTabChange}
        ariaLabel="Locked tabs"
        renderPanel={(tabId) => <p>{`Locked ${tabId}`}</p>}
      />,
    );

    const lockedList = screen.getByRole('tablist', { name: 'Locked tabs' });
    const lockedBeta = lockedList.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!;
    lockedBeta.focus();

    for (const key of ['{ArrowRight}', '{ArrowLeft}', '{Home}', '{End}']) {
      await user.keyboard(key);
      expect(lockedBeta).toHaveFocus();
      expect(lockedBeta).toHaveAttribute('aria-selected', 'true');
    }
    expect(onTabChange).not.toHaveBeenCalled();
  });

  it('renders tabpanels inside renderPanelsContainer while preserving aria-controls wiring', () => {
    render(
      <Tabs
        tabs={THREE_TABS}
        activeTab="alpha"
        onTabChange={vi.fn()}
        ariaLabel="Scrollable tabs"
        renderPanel={(tabId) => <p>{`Body ${tabId}`}</p>}
        renderPanelsContainer={(panels) => (
          <div data-testid="custom-panels-container">
            {panels}
            <p>Shared footer</p>
          </div>
        )}
      />,
    );

    const container = screen.getByTestId('custom-panels-container');
    const alphaTab = screen.getByRole('tab', { name: 'Alpha' });
    const alphaPanel = document.getElementById(alphaTab.getAttribute('aria-controls')!);
    expect(alphaPanel).not.toBeNull();
    expect(container).toContainElement(alphaPanel);
    expect(container).toHaveTextContent('Body alpha');
    expect(container).toHaveTextContent('Shared footer');
  });
});
