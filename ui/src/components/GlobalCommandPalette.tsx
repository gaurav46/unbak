import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual';
import {
  ArrowUpRight,
  CircleExclamationPoint,
  CirclePlay,
  CloudUpload,
  Database,
  RefreshCw,
  Search,
  Shield,
} from 'lucide-react';
import {
  memo,
  useCallback,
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
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { observeElementRectWithFallback } from '../lib/virtualizer';
import { COMMAND_PALETTE_DIALOG_ID } from './commandPaletteConstants';
import { OutlinedButton } from './FormControls';
import { ModalDialog } from './ModalDialog';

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

type PaletteSectionStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly message: string }
  | {
      readonly kind: 'error';
      readonly message: string;
      readonly categoryLabel: string;
      readonly isFetching: boolean;
      readonly onRetry: () => void;
    };

interface PaletteSection {
  readonly kind: PaletteSectionKind;
  readonly label: string;
  readonly headerId: string;
  readonly items: readonly PaletteOption[];
  readonly status: PaletteSectionStatus;
}

export interface GlobalCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (route: AppRoute) => void;
  activeScreen: ScreenId;
  permissions: readonly Permission[];
  isPlatformAdmin?: boolean;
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

const EMPTY_OPTIONS: readonly PaletteOption[] = [];
const PALETTE_LIST_INITIAL_RECT = { width: 620, height: 480 } as const;
const PALETTE_LIST_OVERSCAN = 8;
const FIRST_HEADER_ROW_HEIGHT = 28;
const HEADER_ROW_HEIGHT = 36;
const OPTION_ROW_HEIGHT = 36;

type PaletteRow =
  | {
      readonly kind: 'header';
      readonly key: string;
      readonly sectionKind: PaletteSectionKind;
      readonly sectionLabel: string;
      readonly headerId: string;
      readonly isFirstSection: boolean;
    }
  | {
      readonly kind: 'option';
      readonly key: string;
      readonly sectionKind: PaletteSectionKind;
      readonly sectionLabel: string;
      readonly headerId: string;
      readonly option: PaletteOption;
      readonly flatIndex: number;
    };

interface VirtualSectionGroup {
  readonly sectionKind: PaletteSectionKind;
  readonly sectionLabel: string;
  readonly headerId: string;
  hasHeader: boolean;
  readonly items: { readonly virtualItem: VirtualItem; readonly row: PaletteRow }[];
}

function filterOptions(
  options: readonly PaletteOption[],
  normalizedQuery: string,
): readonly PaletteOption[] {
  if (!normalizedQuery) return options;
  return options.filter((option) => option.searchText.includes(normalizedQuery));
}

interface PaletteOptionRowProps {
  option: PaletteOption;
  flatIndex: number;
  totalOptions: number;
  isActive: boolean;
  onHover: (flatIndex: number) => void;
  onSelect: (option: PaletteOption) => void;
}

const PaletteOptionRow = memo(function PaletteOptionRow({
  option,
  flatIndex,
  totalOptions,
  isActive,
  onHover,
  onSelect,
}: PaletteOptionRowProps) {
  const Icon = SECTION_ICONS[option.section];
  return (
    <button
      id={option.optionId}
      type="button"
      role="option"
      tabIndex={-1}
      aria-selected={isActive}
      aria-setsize={totalOptions}
      aria-posinset={flatIndex + 1}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={() => onHover(flatIndex)}
      onClick={() => onSelect(option)}
      className={`flex w-full items-center justify-between gap-3 border-l-2 px-4 py-2 text-left transition-colors ${
        isActive
          ? 'border-primary bg-secondary-container/45 text-on-surface'
          : 'border-transparent text-on-surface hover:bg-surface-container-low'
      }`}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <Icon
          className={`h-4 w-4 shrink-0 ${isActive ? 'text-primary' : 'text-on-surface-variant'}`}
          aria-hidden="true"
        />
        <span
          className={`truncate text-sm ${
            isActive ? 'font-medium text-on-surface' : 'text-on-surface'
          }`}
        >
          {option.label}
        </span>
        {option.isCurrentScreen && (
          <span className="shrink-0 rounded-full bg-surface-container px-2 py-0.5 text-[11px] font-medium text-on-surface-variant">
            Current
          </span>
        )}
      </span>
      <span className="shrink-0 max-w-[45%] truncate text-xs text-on-surface-variant">
        {option.subtitle}
      </span>
    </button>
  );
});

interface PaletteCategoryErrorRowProps {
  message: string;
  categoryLabel: string;
  isFetching: boolean;
  onRetry: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}

function PaletteCategoryErrorRow({
  message,
  categoryLabel,
  isFetching,
  onRetry,
  inputRef,
}: PaletteCategoryErrorRowProps) {
  const armFocusRestore = useDismissFocusRestore({
    returnFocusRef: inputRef,
    fallbackToMainContent: false,
    restoreOnUnmount: true,
  });

  const handleRetryClick = () => {
    if (isFetching) return;
    armFocusRestore();
    onRetry();
  };

  return (
    <div
      role="alert"
      className="mx-3 my-1 flex items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
    >
      <div className="flex min-w-0 items-center gap-2">
        <CircleExclamationPoint className="h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
        <span className="min-w-0 font-medium wrap-break-word">{message}</span>
      </div>
      <OutlinedButton
        tone="danger"
        size="sm"
        pending={isFetching}
        onClick={handleRetryClick}
        className="shrink-0"
      >
        {isFetching && <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" />}
        <span>
          {isFetching ? 'Retrying…' : 'Retry'} <span className="sr-only">{categoryLabel}</span>
        </span>
      </OutlinedButton>
    </div>
  );
}

interface CommandPaletteDialogContentProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (route: AppRoute) => void;
  activeScreen: ScreenId;
  permissions: readonly Permission[];
  isPlatformAdmin: boolean;
  canReadCatalog: boolean;
  pipelinesData: readonly Pipeline[] | undefined;
  pipelinesLoading: boolean;
  pipelinesError: boolean;
  pipelinesFetching: boolean;
  onRetryPipelines: () => void;
  policiesData: readonly Policy[] | undefined;
  policiesLoading: boolean;
  policiesError: boolean;
  policiesFetching: boolean;
  onRetryPolicies: () => void;
  connectionsData: readonly Connection[] | undefined;
  connectionsLoading: boolean;
  connectionsError: boolean;
  connectionsFetching: boolean;
  onRetryConnections: () => void;
  sinksData: readonly SinkRecord[] | undefined;
  sinksLoading: boolean;
  sinksError: boolean;
  sinksFetching: boolean;
  onRetrySinks: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  restoreFocusRef?: RefObject<boolean>;
}

function CommandPaletteDialogContent({
  open,
  onClose,
  onNavigate,
  activeScreen,
  permissions,
  isPlatformAdmin,
  canReadCatalog,
  pipelinesData,
  pipelinesLoading,
  pipelinesError,
  pipelinesFetching,
  onRetryPipelines,
  policiesData,
  policiesLoading,
  policiesError,
  policiesFetching,
  onRetryPolicies,
  connectionsData,
  connectionsLoading,
  connectionsError,
  connectionsFetching,
  onRetryConnections,
  sinksData,
  sinksLoading,
  sinksError,
  sinksFetching,
  onRetrySinks,
  returnFocusRef,
  restoreFocusRef,
}: CommandPaletteDialogContentProps) {
  const [query, setQuery] = useState('');
  const [rawActiveIndex, setRawActiveIndex] = useState(0);
  const [scrollRequestId, setScrollRequestId] = useState(0);
  const handledScrollRequestIdRef = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const normalizedQuery = query.trim().toLowerCase();

  const pipelineOptions = useMemo<readonly PaletteOption[]>(
    () => (canReadCatalog ? (pipelinesData ?? []).map(toPipelineOption) : EMPTY_OPTIONS),
    [canReadCatalog, pipelinesData],
  );

  const policyOptions = useMemo<readonly PaletteOption[]>(
    () => (canReadCatalog ? (policiesData ?? []).map(toPolicyOption) : EMPTY_OPTIONS),
    [canReadCatalog, policiesData],
  );

  const sourceOptions = useMemo<readonly PaletteOption[]>(
    () => (canReadCatalog ? (connectionsData ?? []).map(toSourceOption) : EMPTY_OPTIONS),
    [canReadCatalog, connectionsData],
  );

  const destinationOptions = useMemo<readonly PaletteOption[]>(
    () => (canReadCatalog ? (sinksData ?? []).map(toDestinationOption) : EMPTY_OPTIONS),
    [canReadCatalog, sinksData],
  );

  const screenOptions = useMemo<readonly PaletteOption[]>(
    () =>
      ALL_CONSOLE_SCREENS.filter((screen) =>
        canAccessScreen(screen.id, permissions, isPlatformAdmin),
      ).map((screen) => toScreenOption(screen, activeScreen)),
    [activeScreen, isPlatformAdmin, permissions],
  );

  const sections = useMemo<readonly PaletteSection[]>(() => {
    const result: PaletteSection[] = [];

    if (canReadCatalog) {
      const pipelineItems = filterOptions(pipelineOptions, normalizedQuery);
      const pipelineStatus: PaletteSectionStatus = pipelinesError
        ? {
            kind: 'error',
            message: 'Unable to load pipelines.',
            categoryLabel: 'pipelines',
            isFetching: pipelinesFetching,
            onRetry: onRetryPipelines,
          }
        : pipelinesLoading && pipelinesData === undefined
          ? { kind: 'loading', message: 'Loading pipelines…' }
          : { kind: 'idle' };
      if (pipelineItems.length > 0 || pipelineStatus.kind !== 'idle') {
        result.push({
          kind: 'pipelines',
          label: 'Pipelines',
          headerId: 'command-palette-group-pipelines',
          items: pipelineItems,
          status: pipelineStatus,
        });
      }

      const policyItems = filterOptions(policyOptions, normalizedQuery);
      const policyStatus: PaletteSectionStatus = policiesError
        ? {
            kind: 'error',
            message: 'Unable to load policies.',
            categoryLabel: 'policies',
            isFetching: policiesFetching,
            onRetry: onRetryPolicies,
          }
        : policiesLoading && policiesData === undefined
          ? { kind: 'loading', message: 'Loading policies…' }
          : { kind: 'idle' };
      if (policyItems.length > 0 || policyStatus.kind !== 'idle') {
        result.push({
          kind: 'policies',
          label: 'Policies',
          headerId: 'command-palette-group-policies',
          items: policyItems,
          status: policyStatus,
        });
      }

      const sourceItems = filterOptions(sourceOptions, normalizedQuery);
      const sourceStatus: PaletteSectionStatus = connectionsError
        ? {
            kind: 'error',
            message: 'Unable to load sources.',
            categoryLabel: 'sources',
            isFetching: connectionsFetching,
            onRetry: onRetryConnections,
          }
        : connectionsLoading && connectionsData === undefined
          ? { kind: 'loading', message: 'Loading sources…' }
          : { kind: 'idle' };
      if (sourceItems.length > 0 || sourceStatus.kind !== 'idle') {
        result.push({
          kind: 'sources',
          label: 'Sources',
          headerId: 'command-palette-group-sources',
          items: sourceItems,
          status: sourceStatus,
        });
      }

      const destinationItems = filterOptions(destinationOptions, normalizedQuery);
      const destinationStatus: PaletteSectionStatus = sinksError
        ? {
            kind: 'error',
            message: 'Unable to load destinations.',
            categoryLabel: 'destinations',
            isFetching: sinksFetching,
            onRetry: onRetrySinks,
          }
        : sinksLoading && sinksData === undefined
          ? { kind: 'loading', message: 'Loading destinations…' }
          : { kind: 'idle' };
      if (destinationItems.length > 0 || destinationStatus.kind !== 'idle') {
        result.push({
          kind: 'destinations',
          label: 'Destinations',
          headerId: 'command-palette-group-destinations',
          items: destinationItems,
          status: destinationStatus,
        });
      }
    }

    const screenItems = filterOptions(screenOptions, normalizedQuery);
    if (screenItems.length > 0) {
      result.push({
        kind: 'screens',
        label: 'Screens',
        headerId: 'command-palette-group-screens',
        items: screenItems,
        status: { kind: 'idle' },
      });
    }

    return result;
  }, [
    canReadCatalog,
    connectionsData,
    connectionsError,
    connectionsFetching,
    connectionsLoading,
    destinationOptions,
    normalizedQuery,
    onRetryConnections,
    onRetryPipelines,
    onRetryPolicies,
    onRetrySinks,
    pipelineOptions,
    pipelinesData,
    pipelinesError,
    pipelinesFetching,
    pipelinesLoading,
    policiesData,
    policiesError,
    policiesFetching,
    policiesLoading,
    policyOptions,
    screenOptions,
    sinksData,
    sinksError,
    sinksFetching,
    sinksLoading,
    sourceOptions,
  ]);

  const optionSections = useMemo(
    () => sections.filter((section) => section.items.length > 0),
    [sections],
  );
  const statusSections = useMemo(
    () => sections.filter((section) => section.status.kind !== 'idle'),
    [sections],
  );

  const { rows, flatItems, rowIndexByFlatIndex } = useMemo(() => {
    const nextRows: PaletteRow[] = [];
    const nextFlatItems: PaletteOption[] = [];
    const nextRowIndexByFlatIndex: number[] = [];

    optionSections.forEach((section, sectionIndex) => {
      nextRows.push({
        kind: 'header',
        key: `header-${section.kind}`,
        sectionKind: section.kind,
        sectionLabel: section.label,
        headerId: section.headerId,
        isFirstSection: sectionIndex === 0,
      });

      for (const item of section.items) {
        const flatIndex = nextFlatItems.length;
        nextFlatItems.push(item);
        nextRowIndexByFlatIndex.push(nextRows.length);
        nextRows.push({
          kind: 'option',
          key: item.optionId,
          sectionKind: section.kind,
          sectionLabel: section.label,
          headerId: section.headerId,
          option: item,
          flatIndex,
        });
      }
    });

    return {
      rows: nextRows,
      flatItems: nextFlatItems,
      rowIndexByFlatIndex: nextRowIndexByFlatIndex,
    };
  }, [optionSections]);
  const hasOptions = flatItems.length > 0;

  const activeIndex = flatItems.length === 0 ? -1 : Math.min(rawActiveIndex, flatItems.length - 1);
  const activeOption = activeIndex >= 0 ? flatItems[activeIndex] : undefined;
  const activeRowIndex = activeIndex >= 0 ? (rowIndexByFlatIndex[activeIndex] ?? -1) : -1;

  const estimateRowSize = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return OPTION_ROW_HEIGHT;
      switch (row.kind) {
        case 'header':
          return row.isFirstSection ? FIRST_HEADER_ROW_HEIGHT : HEADER_ROW_HEIGHT;
        case 'option':
          return OPTION_ROW_HEIGHT;
        default: {
          const _exhaustive: never = row;
          return _exhaustive;
        }
      }
    },
    [rows],
  );

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns imperative accessors; React Compiler is not enabled.
  const rowVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => bodyRef.current,
    estimateSize: estimateRowSize,
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: PALETTE_LIST_OVERSCAN,
    initialRect: PALETTE_LIST_INITIAL_RECT,
    measureElement: (element) => {
      const height = element.getBoundingClientRect().height;
      if (height > 0) return height;
      const index = Number(element.getAttribute('data-index') ?? 0);
      return estimateRowSize(index);
    },
    observeElementRect: observeElementRectWithFallback,
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const isActiveOptionMounted =
    activeRowIndex >= 0 && virtualItems.some((item) => item.index === activeRowIndex);

  const virtualGroups: VirtualSectionGroup[] = [];
  for (const virtualItem of virtualItems) {
    const row = rows[virtualItem.index];
    if (!row) continue;
    let group = virtualGroups.at(-1);
    if (!group || group.sectionKind !== row.sectionKind) {
      group = {
        sectionKind: row.sectionKind,
        sectionLabel: row.sectionLabel,
        headerId: row.headerId,
        hasHeader: false,
        items: [],
      };
      virtualGroups.push(group);
    }
    if (row.kind === 'header') {
      group.hasHeader = true;
    }
    group.items.push({ virtualItem, row });
  }

  useEffect(() => {
    if (scrollRequestId === handledScrollRequestIdRef.current) return;
    handledScrollRequestIdRef.current = scrollRequestId;
    if (activeRowIndex < 0 || !bodyRef.current) return;
    if (activeIndex === 0) {
      rowVirtualizer.scrollToOffset(0);
    } else {
      rowVirtualizer.scrollToIndex(activeRowIndex, { align: 'auto' });
    }
  }, [activeIndex, activeRowIndex, rowVirtualizer, scrollRequestId]);

  const handleSelectOption = useCallback(
    (option: PaletteOption) => {
      onNavigate(option.route);
    },
    [onNavigate],
  );

  const handleHoverOption = useCallback((flatIndex: number) => {
    setRawActiveIndex(flatIndex);
  }, []);

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (flatItems.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setRawActiveIndex((prev) => {
        const clamped = Math.min(prev, flatItems.length - 1);
        return (clamped + 1) % flatItems.length;
      });
      setScrollRequestId((prev) => prev + 1);
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setRawActiveIndex((prev) => {
        const clamped = Math.min(prev, flatItems.length - 1);
        return (clamped - 1 + flatItems.length) % flatItems.length;
      });
      setScrollRequestId((prev) => prev + 1);
      return;
    }

    if (event.key === 'Home') {
      event.preventDefault();
      setRawActiveIndex(0);
      setScrollRequestId((prev) => prev + 1);
      return;
    }

    if (event.key === 'End') {
      event.preventDefault();
      setRawActiveIndex(flatItems.length - 1);
      setScrollRequestId((prev) => prev + 1);
      return;
    }

    if (event.key === 'Enter' && activeOption) {
      event.preventDefault();
      handleSelectOption(activeOption);
    }
  };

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
          aria-expanded={open && hasOptions}
          aria-controls={open && hasOptions ? COMMAND_PALETTE_LISTBOX_ID : undefined}
          aria-autocomplete="list"
          aria-activedescendant={
            activeOption && isActiveOptionMounted ? activeOption.optionId : undefined
          }
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setRawActiveIndex(0);
            rowVirtualizer.scrollToOffset(0);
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

  const trimmedQuery = query.trim();
  const liveAnnouncement =
    hasAnyLoading && flatItems.length === 0
      ? 'Loading workspace resources…'
      : flatItems.length === 0
        ? trimmedQuery
          ? `No matching commands or resources for "${trimmedQuery}".`
          : 'No matching commands or resources.'
        : trimmedQuery
          ? `${flatItems.length} ${flatItems.length === 1 ? 'result' : 'results'} for "${trimmedQuery}".`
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
      bodyRef={bodyRef}
      bodyAriaLabel="Command palette results"
      bodyClassName="py-1.5"
    >
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </div>
      {statusSections.length > 0 && (
        <div
          className={
            optionSections.length > 0 ? 'border-b border-outline-variant/40 pb-1.5' : 'py-1.5'
          }
        >
          {statusSections.map((section) => {
            if (section.status.kind === 'error') {
              return (
                <PaletteCategoryErrorRow
                  key={section.kind}
                  message={section.status.message}
                  categoryLabel={section.status.categoryLabel}
                  isFetching={section.status.isFetching}
                  onRetry={section.status.onRetry}
                  inputRef={inputRef}
                />
              );
            }
            if (section.status.kind === 'loading') {
              return (
                <p key={section.kind} className="px-4 py-1.5 text-xs text-on-surface-variant">
                  {section.status.message}
                </p>
              );
            }
            return null;
          })}
        </div>
      )}
      {optionSections.length > 0 ? (
        <div
          id={COMMAND_PALETTE_LISTBOX_ID}
          role="listbox"
          aria-label="Command palette results"
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            position: 'relative',
            width: '100%',
          }}
        >
          {virtualGroups.map((group) => (
            <div
              key={group.sectionKind}
              role="group"
              aria-labelledby={group.hasHeader ? group.headerId : undefined}
              aria-label={group.hasHeader ? undefined : group.sectionLabel}
            >
              {group.items.map(({ virtualItem, row }) => (
                <div
                  key={virtualItem.key}
                  ref={rowVirtualizer.measureElement}
                  data-index={virtualItem.index}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                >
                  {row.kind === 'header' ? (
                    <div
                      id={row.headerId}
                      className={`px-4 pb-1 text-[11px] font-semibold uppercase tracking-wider text-on-surface-variant ${
                        row.isFirstSection ? 'pt-1.5' : 'border-t border-outline-variant/40 pt-2.5'
                      }`}
                    >
                      {row.sectionLabel}
                    </div>
                  ) : (
                    <PaletteOptionRow
                      option={row.option}
                      flatIndex={row.flatIndex}
                      totalOptions={flatItems.length}
                      isActive={row.flatIndex === activeIndex}
                      onHover={handleHoverOption}
                      onSelect={handleSelectOption}
                    />
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : statusSections.length === 0 ? (
        <div className="px-4 py-8 text-center text-sm text-on-surface-variant">
          {hasAnyLoading
            ? 'Loading workspace resources…'
            : `No matching commands or resources for "${trimmedQuery}".`}
        </div>
      ) : null}
    </ModalDialog>
  );
}

function isCategoryError(query: {
  isError: boolean;
  isFetching: boolean;
  errorUpdatedAt: number;
  dataUpdatedAt: number;
}): boolean {
  return query.isError || (query.isFetching && query.errorUpdatedAt > query.dataUpdatedAt);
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
  isPlatformAdmin = false,
  returnFocusRef,
  restoreFocusRef,
}: GlobalCommandPaletteProps) {
  const canReadCatalog = permissions.includes('catalog:read');
  const shouldLoadResources = open && canReadCatalog;

  const pipelinesQuery = usePipelines({ enabled: shouldLoadResources });
  const policiesQuery = usePolicies(shouldLoadResources);
  const connectionsQuery = useConnections({ enabled: shouldLoadResources });
  const sinksQuery = useSinks({ enabled: shouldLoadResources });

  const { refetch: refetchPipelines } = pipelinesQuery;
  const { refetch: refetchPolicies } = policiesQuery;
  const { refetch: refetchConnections } = connectionsQuery;
  const { refetch: refetchSinks } = sinksQuery;

  const handleRetryPipelines = useCallback(() => {
    void refetchPipelines();
  }, [refetchPipelines]);
  const handleRetryPolicies = useCallback(() => {
    void refetchPolicies();
  }, [refetchPolicies]);
  const handleRetryConnections = useCallback(() => {
    void refetchConnections();
  }, [refetchConnections]);
  const handleRetrySinks = useCallback(() => {
    void refetchSinks();
  }, [refetchSinks]);

  if (!open) return null;

  return (
    <CommandPaletteDialogContent
      open={open}
      onClose={onClose}
      onNavigate={onNavigate}
      activeScreen={activeScreen}
      permissions={permissions}
      isPlatformAdmin={isPlatformAdmin}
      canReadCatalog={canReadCatalog}
      pipelinesData={pipelinesQuery.data}
      pipelinesLoading={pipelinesQuery.isLoading}
      pipelinesError={isCategoryError(pipelinesQuery)}
      pipelinesFetching={pipelinesQuery.isFetching}
      onRetryPipelines={handleRetryPipelines}
      policiesData={policiesQuery.data}
      policiesLoading={policiesQuery.isLoading}
      policiesError={isCategoryError(policiesQuery)}
      policiesFetching={policiesQuery.isFetching}
      onRetryPolicies={handleRetryPolicies}
      connectionsData={connectionsQuery.data}
      connectionsLoading={connectionsQuery.isLoading}
      connectionsError={isCategoryError(connectionsQuery)}
      connectionsFetching={connectionsQuery.isFetching}
      onRetryConnections={handleRetryConnections}
      sinksData={sinksQuery.data}
      sinksLoading={sinksQuery.isLoading}
      sinksError={isCategoryError(sinksQuery)}
      sinksFetching={sinksQuery.isFetching}
      onRetrySinks={handleRetrySinks}
      returnFocusRef={returnFocusRef}
      restoreFocusRef={restoreFocusRef}
    />
  );
}
