import { ArrowUpRight, CirclePlay, CloudUpload, Database, Search, Shield } from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { useConnections, usePipelines, usePolicies, useSinks } from '../api/hooks';
import type { Connection, Permission, Pipeline, Policy, SinkRecord } from '../api/types';
import type { AppRoute } from '../lib/router';
import { canAccessScreen } from '../lib/screenAccess';
import { getScreenMeta, NAV_SCREEN_META, type ScreenId, type ScreenMeta } from '../lib/screenMeta';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';

export const COMMAND_PALETTE_DIALOG_ID = 'global-command-palette';
const COMMAND_PALETTE_TITLE_ID = 'global-command-palette-title';
const COMMAND_PALETTE_INPUT_ID = 'global-command-palette-input';
const COMMAND_PALETTE_LISTBOX_ID = 'global-command-palette-listbox';

type PaletteSectionKind = 'pipelines' | 'policies' | 'sources' | 'destinations' | 'screens';

interface PaletteOption {
  readonly optionId: string;
  readonly section: PaletteSectionKind;
  readonly label: string;
  readonly subtitle: string;
  readonly searchText: string;
  readonly route: AppRoute;
  readonly isCurrentScreen?: boolean;
}

interface PaletteSection {
  readonly kind: PaletteSectionKind;
  readonly label: string;
  readonly headerId: string;
  readonly items: readonly PaletteOption[];
  readonly statusNote: string | null;
}

export interface GlobalCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (route: AppRoute) => void;
  activeScreen: ScreenId;
  permissions: readonly Permission[];
  returnFocusRef?: RefObject<HTMLElement | null>;
  restoreFocusRef?: RefObject<boolean>;
}

const SECTION_ICONS: Record<PaletteSectionKind, typeof Database> = {
  pipelines: CirclePlay,
  policies: Shield,
  sources: Database,
  destinations: CloudUpload,
  screens: ArrowUpRight,
};

const ALL_CONSOLE_SCREENS: readonly ScreenMeta[] = [...NAV_SCREEN_META, getScreenMeta('account')];

function formatConnectorKind(kind: string): string {
  switch (kind.toLowerCase()) {
    case 'mssql_bak':
    case 'mssql-bak':
      return 'SQL Server (.bak)';
    case 'mssql_live':
    case 'mssql-live':
      return 'SQL Server';
    case 'postgres_dump':
    case 'postgres-dump':
    case 'postgres_live':
    case 'postgres-live':
    case 'postgres':
      return 'PostgreSQL';
    case 'clickhouse':
      return 'ClickHouse';
    case 'iceberg':
      return 'Apache Iceberg';
    default:
      return kind
        .split(/[_-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ');
  }
}

function formatTargetMode(targetMode: string): string {
  switch (targetMode.toLowerCase()) {
    case 'lake':
      return 'Lake';
    case 'raw':
      return 'Raw';
    default:
      return targetMode.toUpperCase();
  }
}

function formatPolicyState(state: string | null | undefined): string {
  if (!state) return 'Draft';
  switch (state.toLowerCase()) {
    case 'approved':
      return 'Approved';
    case 'draft':
      return 'Draft';
    case 'in_review':
      return 'In review';
    case 'pending_approval':
      return 'Pending approval';
    case 'rejected':
      return 'Rejected';
    case 'retired':
      return 'Retired';
    default:
      return state;
  }
}

function buildSearchText(parts: readonly (string | null | undefined)[]): string {
  return parts
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ')
    .toLowerCase();
}

function toPipelineOption(pipeline: Pipeline): PaletteOption {
  const modeLabel = formatTargetMode(pipeline.target_mode);
  const scheduleStatus = pipeline.auto_disabled_at
    ? 'Auto-disabled'
    : pipeline.schedule_enabled
      ? 'Scheduled'
      : 'Manual';
  return {
    optionId: `command-palette-option-pipeline-${pipeline.id}`,
    section: 'pipelines',
    label: pipeline.name,
    subtitle: `${modeLabel} · ${scheduleStatus}`,
    searchText: buildSearchText([
      pipeline.name,
      pipeline.id,
      pipeline.target_mode,
      modeLabel,
      scheduleStatus,
    ]),
    route: { screen: 'pipelines', params: { pipelineId: pipeline.id } },
  };
}

function toPolicyOption(policy: Policy): PaletteOption {
  const stateLabel = formatPolicyState(policy.latest_version_state);
  return {
    optionId: `command-palette-option-policy-${policy.id}`,
    section: 'policies',
    label: policy.name,
    subtitle: `${stateLabel} · v${policy.latest_version}`,
    searchText: buildSearchText([
      policy.name,
      policy.description,
      policy.id,
      policy.environment,
      stateLabel,
    ]),
    route: { screen: 'policies', params: { policyId: policy.id } },
  };
}

function toSourceOption(connection: Connection): PaletteOption {
  const kindLabel = formatConnectorKind(connection.kind);
  return {
    optionId: `command-palette-option-source-${connection.id}`,
    section: 'sources',
    label: connection.name,
    subtitle: `${kindLabel} · Source`,
    searchText: buildSearchText([connection.name, connection.id, connection.kind, kindLabel]),
    route: { screen: 'connections', params: { connectionId: connection.id } },
  };
}

function toDestinationOption(sink: SinkRecord): PaletteOption {
  const kindLabel = formatConnectorKind(sink.kind);
  return {
    optionId: `command-palette-option-destination-${sink.id}`,
    section: 'destinations',
    label: sink.name,
    subtitle: `${kindLabel} · Destination`,
    searchText: buildSearchText([sink.name, sink.id, sink.kind, kindLabel, sink.object_store_url]),
    route: { screen: 'connections', params: { sinkId: sink.id } },
  };
}

function toScreenOption(screen: ScreenMeta, activeScreen: ScreenId): PaletteOption {
  const shortLabel = 'shortLabel' in screen ? (screen as { shortLabel: string }).shortLabel : '';
  return {
    optionId: `command-palette-option-screen-${screen.id}`,
    section: 'screens',
    label: screen.label,
    subtitle: screen.description,
    searchText: buildSearchText([screen.label, shortLabel, screen.description, screen.id]),
    route: { screen: screen.id, params: {} },
    isCurrentScreen: screen.id === activeScreen,
  };
}

function filterOptions(
  options: readonly PaletteOption[],
  normalizedQuery: string,
): PaletteOption[] {
  if (!normalizedQuery) return [...options];
  return options.filter((option) => option.searchText.includes(normalizedQuery));
}

interface CommandPaletteDialogContentProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (route: AppRoute) => void;
  activeScreen: ScreenId;
  permissions: readonly Permission[];
  canReadCatalog: boolean;
  pipelinesData: readonly Pipeline[] | undefined;
  pipelinesLoading: boolean;
  pipelinesError: boolean;
  policiesData: readonly Policy[] | undefined;
  policiesLoading: boolean;
  policiesError: boolean;
  connectionsData: readonly Connection[] | undefined;
  connectionsLoading: boolean;
  connectionsError: boolean;
  sinksData: readonly SinkRecord[] | undefined;
  sinksLoading: boolean;
  sinksError: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  restoreFocusRef?: RefObject<boolean>;
}

function CommandPaletteDialogContent({
  open,
  onClose,
  onNavigate,
  activeScreen,
  permissions,
  canReadCatalog,
  pipelinesData,
  pipelinesLoading,
  pipelinesError,
  policiesData,
  policiesLoading,
  policiesError,
  connectionsData,
  connectionsLoading,
  connectionsError,
  sinksData,
  sinksLoading,
  sinksError,
  returnFocusRef,
  restoreFocusRef,
}: CommandPaletteDialogContentProps) {
  const [query, setQuery] = useState('');
  const [rawActiveIndex, setRawActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const normalizedQuery = query.trim().toLowerCase();

  const sections = useMemo<readonly PaletteSection[]>(() => {
    const result: PaletteSection[] = [];

    if (canReadCatalog) {
      const pipelineItems = filterOptions(
        (pipelinesData ?? []).map(toPipelineOption),
        normalizedQuery,
      );
      const pipelineStatus = pipelinesError
        ? 'Unable to load pipelines.'
        : pipelinesLoading && pipelinesData === undefined
          ? 'Loading pipelines…'
          : null;
      if (pipelineItems.length > 0 || pipelineStatus !== null) {
        result.push({
          kind: 'pipelines',
          label: 'Pipelines',
          headerId: 'command-palette-group-pipelines',
          items: pipelineItems,
          statusNote: pipelineStatus,
        });
      }

      const policyItems = filterOptions((policiesData ?? []).map(toPolicyOption), normalizedQuery);
      const policyStatus = policiesError
        ? 'Unable to load policies.'
        : policiesLoading && policiesData === undefined
          ? 'Loading policies…'
          : null;
      if (policyItems.length > 0 || policyStatus !== null) {
        result.push({
          kind: 'policies',
          label: 'Policies',
          headerId: 'command-palette-group-policies',
          items: policyItems,
          statusNote: policyStatus,
        });
      }

      const sourceItems = filterOptions(
        (connectionsData ?? []).map(toSourceOption),
        normalizedQuery,
      );
      const sourceStatus = connectionsError
        ? 'Unable to load sources.'
        : connectionsLoading && connectionsData === undefined
          ? 'Loading sources…'
          : null;
      if (sourceItems.length > 0 || sourceStatus !== null) {
        result.push({
          kind: 'sources',
          label: 'Sources',
          headerId: 'command-palette-group-sources',
          items: sourceItems,
          statusNote: sourceStatus,
        });
      }

      const destinationItems = filterOptions(
        (sinksData ?? []).map(toDestinationOption),
        normalizedQuery,
      );
      const destinationStatus = sinksError
        ? 'Unable to load destinations.'
        : sinksLoading && sinksData === undefined
          ? 'Loading destinations…'
          : null;
      if (destinationItems.length > 0 || destinationStatus !== null) {
        result.push({
          kind: 'destinations',
          label: 'Destinations',
          headerId: 'command-palette-group-destinations',
          items: destinationItems,
          statusNote: destinationStatus,
        });
      }
    }

    const screenItems = filterOptions(
      ALL_CONSOLE_SCREENS.filter((screen) => canAccessScreen(screen.id, permissions)).map(
        (screen) => toScreenOption(screen, activeScreen),
      ),
      normalizedQuery,
    );
    if (screenItems.length > 0) {
      result.push({
        kind: 'screens',
        label: 'Screens',
        headerId: 'command-palette-group-screens',
        items: screenItems,
        statusNote: null,
      });
    }

    return result;
  }, [
    activeScreen,
    canReadCatalog,
    connectionsData,
    connectionsError,
    connectionsLoading,
    normalizedQuery,
    permissions,
    pipelinesData,
    pipelinesError,
    pipelinesLoading,
    policiesData,
    policiesError,
    policiesLoading,
    sinksData,
    sinksError,
    sinksLoading,
  ]);

  const flatItems = useMemo(() => sections.flatMap((section) => section.items), [sections]);

  const activeIndex = flatItems.length === 0 ? -1 : Math.min(rawActiveIndex, flatItems.length - 1);
  const activeOption = activeIndex >= 0 ? flatItems[activeIndex] : undefined;

  const optionIndexById = useMemo(() => {
    const map = new Map<string, number>();
    flatItems.forEach((item, index) => {
      map.set(item.optionId, index);
    });
    return map;
  }, [flatItems]);

  useEffect(() => {
    if (!activeOption) return;
    const el = document.getElementById(activeOption.optionId);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeOption]);

  const handleSelectOption = (option: PaletteOption) => {
    onNavigate(option.route);
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (flatItems.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setRawActiveIndex((prev) => {
        const clamped = Math.min(prev, flatItems.length - 1);
        return (clamped + 1) % flatItems.length;
      });
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setRawActiveIndex((prev) => {
        const clamped = Math.min(prev, flatItems.length - 1);
        return (clamped - 1 + flatItems.length) % flatItems.length;
      });
      return;
    }

    if (event.key === 'Home') {
      event.preventDefault();
      setRawActiveIndex(0);
      return;
    }

    if (event.key === 'End') {
      event.preventDefault();
      setRawActiveIndex(flatItems.length - 1);
      return;
    }

    if (event.key === 'Enter' && activeOption) {
      event.preventDefault();
      handleSelectOption(activeOption);
    }
  };

  const hasSections = sections.length > 0;
  const trimmedQuery = query.trim();

  const headerSlot = (
    <div className="flex items-center justify-between gap-2 border-b border-outline-variant px-4 py-3">
      <h2 id={COMMAND_PALETTE_TITLE_ID} className="sr-only">
        Command palette
      </h2>
      <div className="flex flex-1 items-center gap-2.5 min-w-0">
        <Search className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <label htmlFor={COMMAND_PALETTE_INPUT_ID} className="sr-only">
          Search pipelines, policies, sources, destinations, and screens
        </label>
        <input
          ref={inputRef}
          id={COMMAND_PALETTE_INPUT_ID}
          type="text"
          role="combobox"
          aria-expanded={open && hasSections}
          aria-controls={open && hasSections ? COMMAND_PALETTE_LISTBOX_ID : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeOption?.optionId}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setRawActiveIndex(0);
          }}
          onKeyDown={handleInputKeyDown}
          placeholder="Search pipelines, policies, sources, destinations, or screens..."
          autoComplete="off"
          spellCheck={false}
          className="w-full min-w-0 bg-transparent text-sm text-on-surface placeholder:text-placeholder focus-ring-visible rounded"
        />
      </div>
      <kbd
        aria-hidden="true"
        className="shrink-0 rounded border border-outline-variant bg-surface-container-low px-1.5 py-0.5 font-mono text-[11px] font-medium text-on-surface-variant"
      >
        Esc
      </kbd>
    </div>
  );

  const footerSlot = (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-outline-variant bg-surface-container-low px-4 py-2 font-mono text-[11px] font-medium text-on-surface-variant">
      <span className="inline-flex items-center gap-1.5">
        <kbd className="rounded border border-outline-variant bg-white px-1 py-0.5">↑↓</kbd>
        <span>Navigate</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <kbd className="rounded border border-outline-variant bg-white px-1 py-0.5">↵</kbd>
        <span>Open</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <kbd className="rounded border border-outline-variant bg-white px-1 py-0.5">Esc</kbd>
        <span>Close</span>
      </span>
    </div>
  );

  const hasAnyLoading =
    canReadCatalog &&
    ((pipelinesLoading && pipelinesData === undefined) ||
      (policiesLoading && policiesData === undefined) ||
      (connectionsLoading && connectionsData === undefined) ||
      (sinksLoading && sinksData === undefined));

  const resultsStatusMessage =
    hasAnyLoading && flatItems.length === 0
      ? 'Loading workspace resources…'
      : trimmedQuery.length > 0
        ? flatItems.length === 0
          ? `No matching commands or resources for "${trimmedQuery}".`
          : `${flatItems.length} ${flatItems.length === 1 ? 'result' : 'results'} available for "${trimmedQuery}".`
        : flatItems.length === 0
          ? 'No commands or resources available.'
          : `${flatItems.length} ${flatItems.length === 1 ? 'result' : 'results'} available.`;

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      dialogId={COMMAND_PALETTE_DIALOG_ID}
      labelledBy={COMMAND_PALETTE_TITLE_ID}
      initialFocusRef={inputRef}
      returnFocusRef={returnFocusRef}
      restoreFocusRef={restoreFocusRef}
      backdropClassName="fixed inset-0 z-50 flex items-start justify-center bg-scrim/35 backdrop-blur-[1px] px-4 pt-16 sm:pt-20 print:hidden"
      className="flex max-h-[min(36rem,calc(100dvh-6rem))] w-full max-w-[620px] flex-col overflow-hidden rounded-xl border border-outline-variant bg-white shadow-xl"
      header={headerSlot}
      footer={footerSlot}
      bodyAriaLabel="Command palette results"
      bodyClassName="py-1.5"
    >
      <LiveStatusRegion
        message={resultsStatusMessage}
        tone="info"
        variant="inline"
        className="sr-only"
        fallbackToMainContent={false}
        testId="command-palette-results-status"
      />
      {hasSections ? (
        <div
          id={COMMAND_PALETTE_LISTBOX_ID}
          role="listbox"
          aria-label="Command palette results"
          className="divide-y divide-outline-variant/40"
        >
          {sections.map((section) => {
            const Icon = SECTION_ICONS[section.kind];
            return (
              <div
                key={section.kind}
                role="group"
                aria-labelledby={section.headerId}
                className="py-1.5"
              >
                <div
                  id={section.headerId}
                  className="px-4 py-1 text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant"
                >
                  {section.label}
                </div>
                {section.items.map((item) => {
                  const flatIndex = optionIndexById.get(item.optionId) ?? -1;
                  const isActive = flatIndex === activeIndex;
                  return (
                    <button
                      key={item.optionId}
                      id={item.optionId}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={isActive}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => {
                        if (flatIndex >= 0) {
                          setRawActiveIndex(flatIndex);
                        }
                      }}
                      onClick={() => handleSelectOption(item)}
                      className={`flex w-full items-center justify-between gap-3 border-l-2 px-4 py-2 text-left transition-colors ${
                        isActive
                          ? 'border-primary bg-secondary-container/45 text-on-surface'
                          : 'border-transparent text-on-surface hover:bg-surface-container-low'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Icon
                          className={`h-4 w-4 shrink-0 ${
                            isActive ? 'text-primary' : 'text-on-surface-variant'
                          }`}
                          aria-hidden="true"
                        />
                        <span
                          className={`truncate text-sm ${
                            isActive ? 'font-medium text-on-surface' : 'text-on-surface'
                          }`}
                        >
                          {item.label}
                        </span>
                        {item.isCurrentScreen && (
                          <span className="shrink-0 rounded-full bg-surface-container px-2 py-0.5 text-[11px] font-medium text-on-surface-variant">
                            Current
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 max-w-[45%] truncate text-xs text-on-surface-variant">
                        {item.subtitle}
                      </span>
                    </button>
                  );
                })}
                {section.statusNote && (
                  <p className="px-4 py-1.5 text-xs text-on-surface-variant">
                    {section.statusNote}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div
          data-testid="command-palette-empty-state"
          className="px-4 py-8 text-center text-sm text-on-surface-variant"
        >
          {hasAnyLoading
            ? 'Loading workspace resources…'
            : `No matching commands or resources for "${trimmedQuery}".`}
        </div>
      )}
    </ModalDialog>
  );
}

/**
 * Global keyboard-accessible command palette (`Cmd+K` / `Ctrl+K`) for jumping directly to
 * pipelines, policies, source connections, destination sinks, and permitted console screens.
 */
export function GlobalCommandPalette({
  open,
  onClose,
  onNavigate,
  activeScreen,
  permissions,
  returnFocusRef,
  restoreFocusRef,
}: GlobalCommandPaletteProps) {
  const canReadCatalog = permissions.includes('catalog:read');
  const shouldLoadResources = open && canReadCatalog;

  const pipelinesQuery = usePipelines({ enabled: shouldLoadResources });
  const policiesQuery = usePolicies(shouldLoadResources);
  const connectionsQuery = useConnections({ enabled: shouldLoadResources });
  const sinksQuery = useSinks({ enabled: shouldLoadResources });

  if (!open) return null;

  return (
    <CommandPaletteDialogContent
      open={open}
      onClose={onClose}
      onNavigate={onNavigate}
      activeScreen={activeScreen}
      permissions={permissions}
      canReadCatalog={canReadCatalog}
      pipelinesData={pipelinesQuery.data}
      pipelinesLoading={pipelinesQuery.isLoading}
      pipelinesError={pipelinesQuery.isError}
      policiesData={policiesQuery.data}
      policiesLoading={policiesQuery.isLoading}
      policiesError={policiesQuery.isError}
      connectionsData={connectionsQuery.data}
      connectionsLoading={connectionsQuery.isLoading}
      connectionsError={connectionsQuery.isError}
      sinksData={sinksQuery.data}
      sinksLoading={sinksQuery.isLoading}
      sinksError={sinksQuery.isError}
      returnFocusRef={returnFocusRef}
      restoreFocusRef={restoreFocusRef}
    />
  );
}
