import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface TabItem<T extends string> {
  id: T;
  label: string;
  icon?: ReactNode;
  badge?: ReactNode;
  testId?: string;
  disabled?: boolean;
}

type TabsVariant = 'pills' | 'segmented' | 'underline';

export interface TabsProps<T extends string> {
  tabs: readonly TabItem<T>[];
  activeTab: T;
  onTabChange: (tabId: T) => void;
  ariaLabel: string;
  renderPanel: (tabId: T) => ReactNode;
  renderHeader?: (tabList: ReactNode) => ReactNode;
  renderPanelsContainer?: (panels: ReactNode) => ReactNode;
  variant?: TabsVariant;
  className?: string;
  tabListClassName?: string;
  panelClassName?: string;
}

const DEFAULT_CONTAINER_CLASSES: Record<TabsVariant, string> = {
  pills: 'space-y-5',
  segmented: 'space-y-2.5',
  underline: 'space-y-4',
};

const DEFAULT_TABLIST_CLASSES: Record<TabsVariant, string> = {
  pills: 'flex flex-wrap items-center gap-2 border-b border-slate-200 pb-2',
  segmented: 'inline-flex rounded-lg border border-slate-200 bg-slate-100/90 p-0.5',
  underline: 'flex items-center gap-5 -mb-3',
};

const ACTIVE_PANEL_FOCUS_CLASS =
  'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600';

export function Tabs<T extends string>({
  tabs,
  activeTab,
  onTabChange,
  ariaLabel,
  renderPanel,
  renderHeader,
  renderPanelsContainer,
  variant = 'pills',
  className,
  tabListClassName,
  panelClassName,
}: TabsProps<T>) {
  const baseId = useId();
  const tabRefs = useRef<Map<T, HTMLButtonElement>>(new Map());
  const pendingFocusTabRef = useRef<T | null>(null);

  const resolvedActiveTab: T | null =
    tabs.length === 0
      ? null
      : tabs.some((t) => t.id === activeTab)
        ? activeTab
        : (tabs.find((t) => !t.disabled)?.id ?? tabs[0]!.id);

  useEffect(() => {
    if (resolvedActiveTab === null) {
      pendingFocusTabRef.current = null;
      return;
    }
    const pendingTarget = pendingFocusTabRef.current;
    if (pendingTarget === null) return;
    pendingFocusTabRef.current = null;
    if (pendingTarget === resolvedActiveTab) {
      tabRefs.current.get(resolvedActiveTab)?.focus();
    }
  }, [resolvedActiveTab]);

  if (resolvedActiveTab === null) {
    return null;
  }
  const resolvedClassName = className ?? DEFAULT_CONTAINER_CLASSES[variant];
  const resolvedTabListClassName = tabListClassName ?? DEFAULT_TABLIST_CLASSES[variant];
  const resolvedPanelClassName = panelClassName
    ? `${ACTIVE_PANEL_FOCUS_CLASS} ${panelClassName}`
    : ACTIVE_PANEL_FOCUS_CLASS;

  const findNextEnabledIndex = (startIndex: number, step: 1 | -1): number => {
    for (let offset = 1; offset <= tabs.length; offset += 1) {
      const candidate = (startIndex + step * offset + tabs.length) % tabs.length;
      if (!tabs[candidate]?.disabled) {
        return candidate;
      }
    }
    return -1;
  };

  const findBoundaryEnabledIndex = (fromEnd: boolean): number => {
    if (fromEnd) {
      for (let i = tabs.length - 1; i >= 0; i -= 1) {
        if (!tabs[i]?.disabled) return i;
      }
      return -1;
    }
    for (let i = 0; i < tabs.length; i += 1) {
      if (!tabs[i]?.disabled) return i;
    }
    return -1;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = findNextEnabledIndex(currentIndex, 1);
        break;
      case 'ArrowLeft':
        nextIndex = findNextEnabledIndex(currentIndex, -1);
        break;
      case 'Home':
        nextIndex = findBoundaryEnabledIndex(false);
        break;
      case 'End':
        nextIndex = findBoundaryEnabledIndex(true);
        break;
      default:
        return;
    }

    event.preventDefault();
    if (nextIndex < 0) {
      pendingFocusTabRef.current = null;
      return;
    }
    const nextTab = tabs[nextIndex];
    if (!nextTab || nextTab.disabled) return;
    if (nextTab.id !== resolvedActiveTab) {
      pendingFocusTabRef.current = nextTab.id;
      onTabChange(nextTab.id);
    } else {
      pendingFocusTabRef.current = null;
    }
  };

  const tabList = (
    <div role="tablist" aria-label={ariaLabel} className={resolvedTabListClassName}>
      {tabs.map((tab, index) => {
        const selected = tab.id === resolvedActiveTab;
        const tabId = `${baseId}-tab-${tab.id}`;
        const panelId = `${baseId}-panel-${tab.id}`;
        const tabButtonClassName =
          variant === 'segmented'
            ? `inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-600 ${
                selected
                  ? 'bg-white text-indigo-700 shadow-xs ring-1 ring-slate-200/80'
                  : 'text-slate-600 hover:text-slate-900'
              }`
            : variant === 'underline'
              ? `inline-flex items-center gap-1.5 pb-3 text-xs transition-colors border-b-2 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${
                  selected
                    ? 'border-indigo-700 font-semibold text-indigo-800'
                    : 'border-transparent font-medium text-slate-600 hover:text-slate-900'
                }`
              : `inline-flex items-center gap-1.5 min-h-11 sm:min-h-9 rounded-full px-4 py-1.5 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  selected
                    ? 'bg-indigo-600 text-white'
                    : 'bg-white border border-outline text-slate-700 hover:bg-slate-50'
                }`;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              if (el) {
                tabRefs.current.set(tab.id, el);
              } else {
                tabRefs.current.delete(tab.id);
              }
            }}
            id={tabId}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panelId}
            disabled={tab.disabled}
            tabIndex={selected ? 0 : -1}
            data-testid={tab.testId}
            onClick={() => {
              if (tab.disabled) return;
              pendingFocusTabRef.current = null;
              onTabChange(tab.id);
            }}
            onFocus={() => {
              if (selected) {
                pendingFocusTabRef.current = null;
              }
            }}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={tabButtonClassName}
          >
            {tab.icon}
            {tab.label}
            {tab.badge}
          </button>
        );
      })}
    </div>
  );

  const panels = tabs.map((tab) => {
    const selected = tab.id === resolvedActiveTab;
    const tabId = `${baseId}-tab-${tab.id}`;
    const panelId = `${baseId}-panel-${tab.id}`;
    if (!selected) {
      return <div key={tab.id} id={panelId} role="tabpanel" aria-labelledby={tabId} hidden />;
    }
    return (
      <div
        key={tab.id}
        id={panelId}
        role="tabpanel"
        aria-labelledby={tabId}
        tabIndex={0}
        className={resolvedPanelClassName}
      >
        {renderPanel(tab.id)}
      </div>
    );
  });

  return (
    <div className={resolvedClassName}>
      {renderHeader ? renderHeader(tabList) : tabList}

      {renderPanelsContainer ? renderPanelsContainer(panels) : <div>{panels}</div>}
    </div>
  );
}
