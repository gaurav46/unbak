import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface TabItem<T extends string> {
  id: T;
  label: string;
  icon?: ReactNode;
  badge?: ReactNode;
}

export interface TabsProps<T extends string> {
  tabs: readonly TabItem<T>[];
  activeTab: T;
  onTabChange: (tabId: T) => void;
  ariaLabel: string;
  renderPanel: (tabId: T) => ReactNode;
  renderHeader?: (tabList: ReactNode) => ReactNode;
  className?: string;
  tabListClassName?: string;
  panelClassName?: string;
}

export function Tabs<T extends string>({
  tabs,
  activeTab,
  onTabChange,
  ariaLabel,
  renderPanel,
  renderHeader,
  className = 'space-y-5',
  tabListClassName = 'flex flex-wrap items-center gap-2 border-b border-slate-200 pb-2',
  panelClassName,
}: TabsProps<T>) {
  const baseId = useId();
  const tabRefs = useRef<Map<T, HTMLButtonElement>>(new Map());

  if (tabs.length === 0) {
    return null;
  }

  const resolvedActiveTab: T = tabs.some((t) => t.id === activeTab) ? activeTab : tabs[0]!.id;

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = tabs.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    if (nextTab.id !== resolvedActiveTab) {
      onTabChange(nextTab.id);
    }
    tabRefs.current.get(nextTab.id)?.focus();
  };

  const tabList = (
    <div role="tablist" aria-label={ariaLabel} className={tabListClassName}>
      {tabs.map((tab, index) => {
        const selected = tab.id === resolvedActiveTab;
        const tabId = `${baseId}-tab-${tab.id}`;
        const panelId = `${baseId}-panel-${tab.id}`;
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
            tabIndex={selected ? 0 : -1}
            onClick={() => onTabChange(tab.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={`inline-flex items-center gap-1.5 min-h-11 sm:min-h-9 rounded-full px-4 py-1.5 text-sm font-semibold transition-colors ${
              selected
                ? 'bg-indigo-600 text-white'
                : 'bg-white border border-outline text-slate-700 hover:bg-slate-50'
            }`}
          >
            {tab.icon}
            {tab.label}
            {tab.badge}
          </button>
        );
      })}
    </div>
  );

  return (
    <div className={className}>
      {renderHeader ? renderHeader(tabList) : tabList}

      <div>
        {tabs.map((tab) => {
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
              className={panelClassName}
            >
              {renderPanel(tab.id)}
            </div>
          );
        })}
      </div>
    </div>
  );
}
