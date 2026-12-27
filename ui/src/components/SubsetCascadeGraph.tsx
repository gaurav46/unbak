import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  FunnelX,
  GitBranch,
  LinkHorizontal,
  TriangleExclamationPoint,
  X,
} from 'lucide-react';
import type { PolicyCycleBreakEdge, TableSubsetEstimate } from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { formatBytes, formatNumber } from '../lib/format';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import type {
  SubsetCycleEdgeCandidate,
  SubsetGraphPreview,
  SubsetPreviewEdge,
  SubsetPreviewRole,
} from '../lib/subsetGraph';
import {
  filterDagNodes,
  layoutCyclicSubgraph,
  layoutSubsetGraph,
  type CyclicLayoutEdge,
  type DagGraphLayout,
  type DagLayoutEdge,
  type DagLayoutNode,
} from '../lib/subsetGraphLayout';
import { ActionButton } from './FormControls';
import { ScrollableRegion } from './ScrollableRegion';

export interface SubsetCascadeGraphProps {
  preview: SubsetGraphPreview;
  dagLayout?: DagGraphLayout | null;
  estimateByTable: ReadonlyMap<string, TableSubsetEstimate>;
  activeRoleFilter: SubsetPreviewRole | null;
  roleFilterLabel?: string;
  searchQuery: string;
  selectedTable: string | null;
  onSelectTable: (table: string | null) => void;
  onClearFilters?: () => void;
  zoom: number;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  onLayoutSizeChange?: (size: { width: number; height: number }) => void;
  editable: boolean;
  firstCycleBreakBtnRef?: React.RefObject<HTMLButtonElement | null>;
  onAddCycleBreak: (edge: PolicyCycleBreakEdge) => void;
  onRemoveVirtualFkByName: (name: string) => void;
  roleBadgeClass: (role: SubsetPreviewRole, isUnionTarget?: boolean) => string;
  roleLabel: (role: SubsetPreviewRole, samplePercent?: number, isUnionTarget?: boolean) => string;
  formatTableRowFlow: (est: TableSubsetEstimate) => string;
  formatTableByteFlow: (est: TableSubsetEstimate) => string;
}

function formatEdgeColumns(edge: SubsetPreviewEdge): string {
  if (edge.columns.length === 0) return edge.constraintName;
  if (edge.direction === 'child_to_lookup') {
    return edge.columns.join(', ');
  }
  return `${edge.columns.join(', ')} → ${edge.referencedColumns.join(', ')}`;
}

function estimatePillWidth(text: string): number {
  return Math.max(58, Math.min(220, text.length * 6.8 + 18));
}

const EMPTY_CONNECTED: { nodeIds: ReadonlySet<string>; edgeIds: ReadonlySet<string> } = {
  nodeIds: new Set<string>(),
  edgeIds: new Set<string>(),
};

type SubsetGraphRenderObserver = (kind: 'node' | 'edge', id: string) => void;
let subsetGraphRenderObserver: SubsetGraphRenderObserver | null = null;

/**
 * Registers a render observer for SubsetCascadeGraph hover render-isolation tests.
 * @testOnly
 */
export function setSubsetGraphRenderObserver(observer: SubsetGraphRenderObserver | null): void {
  subsetGraphRenderObserver = observer;
}

interface DagEdgeItemProps {
  edge: DagLayoutEdge;
  markerPrefix: string;
  isHovered: boolean;
  isConnected: boolean;
  hasActiveFocus: boolean;
  onMouseEnter: (edgeId: string) => void;
  onMouseLeave: (edgeId: string) => void;
}

const DagEdgeItem = memo(function DagEdgeItem({
  edge,
  markerPrefix,
  isHovered,
  isConnected,
  hasActiveFocus,
  onMouseEnter,
  onMouseLeave,
}: DagEdgeItemProps) {
  if (import.meta.env.MODE === 'test') {
    subsetGraphRenderObserver?.('edge', edge.id);
  }
  const isVirtual = edge.edge.origin === 'virtual';
  const strokeColor = isVirtual ? 'var(--md-accent)' : 'var(--md-primary)';
  const markerId = isVirtual ? `${markerPrefix}-arrow-virtual` : `${markerPrefix}-arrow-physical`;

  let strokeOpacity = 0.72;
  if (isHovered || isConnected) {
    strokeOpacity = 1;
  } else if (hasActiveFocus) {
    strokeOpacity = 0.25;
  }

  return (
    <g
      data-testid="subset-dag-edge"
      data-edge-origin={edge.edge.origin}
      onMouseEnter={() => onMouseEnter(edge.id)}
      onMouseLeave={() => onMouseLeave(edge.id)}
    >
      <title>
        {`${edge.fromId} → ${edge.toId} (${edge.columnLabel}, ${isVirtual ? 'Virtual FK' : 'Physical FK'}: ${edge.edge.constraintName})`}
      </title>
      {/* Invisible wider hit target for easy hover */}
      <path d={edge.path} stroke="transparent" strokeWidth={14} className="cursor-pointer" />
      <path
        d={edge.path}
        stroke={strokeColor}
        strokeWidth={isHovered || isConnected ? 2.25 : 1.5}
        strokeOpacity={strokeOpacity}
        strokeDasharray={isVirtual ? '6 4' : undefined}
        markerEnd={`url(#${markerId})`}
      />
    </g>
  );
});

interface DagNodeCardProps {
  node: DagLayoutNode;
  estimate: TableSubsetEstimate | undefined;
  isSelected: boolean;
  isDimmed: boolean;
  isSearchMatch: boolean;
  tabIndex?: number;
  onSelectTable: (table: string | null) => void;
  onMouseEnter: (nodeId: string) => void;
  onMouseLeave: (nodeId: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>, node: DagLayoutNode) => void;
  registerButtonRef: (nodeId: string, el: HTMLButtonElement | null) => void;
  roleBadgeClass: (role: SubsetPreviewRole, isUnionTarget?: boolean) => string;
  roleLabel: (role: SubsetPreviewRole, samplePercent?: number, isUnionTarget?: boolean) => string;
  formatTableRowFlow: (est: TableSubsetEstimate) => string;
}

const DagNodeCard = memo(function DagNodeCard({
  node,
  estimate,
  isSelected,
  isDimmed,
  isSearchMatch,
  tabIndex,
  onSelectTable,
  onMouseEnter,
  onMouseLeave,
  onKeyDown,
  registerButtonRef,
  roleBadgeClass,
  roleLabel,
  formatTableRowFlow,
}: DagNodeCardProps) {
  if (import.meta.env.MODE === 'test') {
    subsetGraphRenderObserver?.('node', node.id);
  }
  const setButtonRef = useCallback(
    (el: HTMLButtonElement | null) => {
      registerButtonRef(node.id, el);
    },
    [node.id, registerButtonRef],
  );

  return (
    <button
      ref={setButtonRef}
      type="button"
      tabIndex={tabIndex}
      data-testid={`subset-graph-node-${node.id}`}
      data-dimmed={isDimmed ? 'true' : undefined}
      aria-pressed={isSelected}
      onClick={() => onSelectTable(node.id)}
      onMouseEnter={() => onMouseEnter(node.id)}
      onMouseLeave={() => onMouseLeave(node.id)}
      onKeyDown={(e) => onKeyDown(e, node)}
      style={{
        left: `${node.x}px`,
        top: `${node.y}px`,
        width: `${node.width}px`,
        height: `${node.height}px`,
      }}
      className={`absolute flex flex-col justify-between rounded-xl ${
        isDimmed ? 'bg-slate-100' : 'bg-white'
      } p-3 text-left transition-all focus-ring-visible ${
        isSelected
          ? 'border-2 border-indigo-600 ring-2 ring-indigo-200 z-20'
          : isSearchMatch
            ? 'border-2 border-indigo-400 z-10'
            : isDimmed
              ? 'border border-dashed border-slate-300 hover:border-slate-500 z-10'
              : 'border border-slate-300 hover:border-slate-500 z-10'
      }`}
    >
      <span
        title={node.id}
        className={`block w-full font-mono text-xs font-semibold truncate ${
          isSelected ? 'text-indigo-800' : isDimmed ? 'text-slate-600' : 'text-slate-900'
        }`}
      >
        {node.id}
      </span>
      <div className="w-full min-w-0">
        <span
          className={`inline-flex max-w-full items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold leading-tight truncate ${
            isDimmed
              ? 'bg-slate-50 text-slate-600 border-slate-300'
              : roleBadgeClass(node.step.role, node.step.isUnionTarget)
          }`}
        >
          {roleLabel(node.step.role, node.step.samplePercent, node.step.isUnionTarget)}
        </span>
      </div>
      <div
        className={`font-mono text-[11px] tabular-nums truncate w-full ${
          isDimmed ? 'text-slate-500' : 'text-slate-600'
        }`}
      >
        {estimate
          ? formatTableRowFlow(estimate)
          : `Wave ${node.waveIndex + 1} · ${node.step.incomingEdges.length} in`}
      </div>
    </button>
  );
});

export function SubsetCascadeGraph({
  preview,
  dagLayout: dagLayoutProp,
  estimateByTable,
  activeRoleFilter,
  roleFilterLabel,
  searchQuery,
  selectedTable,
  onSelectTable,
  onClearFilters,
  zoom,
  viewportRef,
  onLayoutSizeChange,
  editable,
  firstCycleBreakBtnRef,
  onAddCycleBreak,
  onRemoveVirtualFkByName,
  roleBadgeClass,
  roleLabel,
  formatTableRowFlow,
  formatTableByteFlow,
}: SubsetCascadeGraphProps) {
  const markerPrefix = useId().replaceAll(':', '');
  const announce = useLiveAnnounce();
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [selectedCycleEdgeId, setSelectedCycleEdgeId] = useState<string | null>(null);
  const nodeButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const cycleEdgeButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const emptyClearFiltersBtnRef = useRef<HTMLButtonElement | null>(null);
  const tableReturnFocusRef = useRef<HTMLElement | null>(null);
  const pendingTableCloseIdRef = useRef<string | null>(null);
  const cycleReturnFocusRef = useRef<HTMLElement | null>(null);
  const pendingCycleClearIdRef = useRef<string | null>(null);

  const isCycleMode = !preview.valid && Boolean(preview.cycle && preview.cycle.length > 0);

  const computedDagLayout = useMemo(
    () => (dagLayoutProp === undefined && preview.valid ? layoutSubsetGraph(preview) : null),
    [dagLayoutProp, preview],
  );
  const dagLayout = dagLayoutProp !== undefined ? dagLayoutProp : computedDagLayout;
  const cyclicLayout = useMemo(
    () => (isCycleMode ? layoutCyclicSubgraph(preview) : null),
    [isCycleMode, preview],
  );

  const canvasWidth = dagLayout?.width ?? cyclicLayout?.width ?? 640;
  const canvasHeight = dagLayout?.height ?? cyclicLayout?.height ?? 240;

  useEffect(() => {
    onLayoutSizeChange?.({ width: canvasWidth, height: canvasHeight });
  }, [canvasWidth, canvasHeight, onLayoutSizeChange]);

  const trimmedSearch = searchQuery.trim();
  const normalizedSearch = trimmedSearch.toLowerCase();

  const matchingNodes = useMemo(
    () => (dagLayout ? filterDagNodes(dagLayout.nodes, activeRoleFilter, normalizedSearch) : []),
    [dagLayout, activeRoleFilter, normalizedSearch],
  );
  const matchingNodeIds = useMemo(() => new Set(matchingNodes.map((n) => n.id)), [matchingNodes]);

  const totalDagNodeCount = !isCycleMode && dagLayout ? dagLayout.nodes.length : 0;
  const hasFilter = activeRoleFilter !== null || normalizedSearch.length > 0;
  const hasZeroMatches = totalDagNodeCount > 0 && hasFilter && matchingNodes.length === 0;

  const emptyDetailText = useMemo(() => {
    const roleText = roleFilterLabel ?? activeRoleFilter;
    if (roleText && trimmedSearch.length > 0) {
      return `0 ${roleText} tables match "${trimmedSearch}".`;
    }
    if (trimmedSearch.length > 0) {
      return `0 tables match "${trimmedSearch}".`;
    }
    if (roleText) {
      return `0 tables match the ${roleText} role.`;
    }
    return null;
  }, [activeRoleFilter, roleFilterLabel, trimmedSearch]);

  const prevFilterRef = useRef({ activeRoleFilter, normalizedSearch });
  const hasFilterInteractedRef = useRef(false);

  useEffect(() => {
    const filterChanged =
      prevFilterRef.current.activeRoleFilter !== activeRoleFilter ||
      prevFilterRef.current.normalizedSearch !== normalizedSearch;

    if (filterChanged) {
      hasFilterInteractedRef.current = true;
      prevFilterRef.current = { activeRoleFilter, normalizedSearch };
    }

    if (!hasFilterInteractedRef.current || totalDagNodeCount === 0) {
      return;
    }

    if (!filterChanged && !hasFilter) {
      return;
    }

    if (hasZeroMatches) {
      announce(emptyDetailText ?? 'No tables match the active filter.');
    } else if (hasFilter) {
      announce(
        `Showing ${formatNumber(matchingNodes.length)} of ${formatNumber(totalDagNodeCount)} tables.`,
      );
    } else {
      announce(`Showing all ${formatNumber(totalDagNodeCount)} tables.`);
    }
  }, [
    activeRoleFilter,
    announce,
    emptyDetailText,
    hasFilter,
    hasZeroMatches,
    matchingNodes.length,
    normalizedSearch,
    totalDagNodeCount,
  ]);

  const zoomRef = useRef(zoom);
  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  const scrollNodeIntoView = useCallback(
    (node: DagLayoutNode) => {
      const viewport = viewportRef.current;
      if (!viewport || typeof viewport.scrollTo !== 'function') return;
      const currentZoom = zoomRef.current;
      const targetLeft = Math.max(
        0,
        node.x * currentZoom - viewport.clientWidth / 2 + (node.width * currentZoom) / 2,
      );
      const targetTop = Math.max(
        0,
        node.y * currentZoom - viewport.clientHeight / 2 + (node.height * currentZoom) / 2,
      );
      viewport.scrollTo({ left: targetLeft, top: targetTop, behavior: 'smooth' });
    },
    [viewportRef],
  );

  // Scroll first matching filtered search node into view inside the canvas viewport.
  useEffect(() => {
    if (!normalizedSearch) return;
    const match = matchingNodes[0];
    if (!match) return;
    scrollNodeIntoView(match);
  }, [normalizedSearch, matchingNodes, scrollNodeIntoView]);

  const validSelectedNode: DagLayoutNode | null =
    dagLayout && selectedTable ? (dagLayout.nodesById.get(selectedTable) ?? null) : null;
  const hasSelectedTable = validSelectedNode !== null;

  const activeCycleEdge: CyclicLayoutEdge | null =
    isCycleMode && cyclicLayout
      ? (cyclicLayout.edges.find((e) => e.id === selectedCycleEdgeId) ?? null)
      : null;
  const hasSelectedCycleEdge = activeCycleEdge !== null;

  useEffect(() => {
    if (!hasSelectedTable && pendingTableCloseIdRef.current !== null) {
      const nodeId = pendingTableCloseIdRef.current;
      pendingTableCloseIdRef.current = null;
      if (hasZeroMatches) {
        const clearBtn = emptyClearFiltersBtnRef.current;
        tableReturnFocusRef.current = clearBtn?.isConnected ? clearBtn : null;
        return;
      }
      const nodeBtn = nodeButtonRefs.current.get(nodeId) ?? null;
      tableReturnFocusRef.current = nodeBtn?.isConnected ? nodeBtn : viewportRef.current;
    }
  }, [hasSelectedTable, hasZeroMatches, viewportRef]);

  const armTableCloseFocus = useDismissFocusRestore({
    isVisible: hasSelectedTable,
    returnFocusRef: tableReturnFocusRef,
    restoreOnUnmount: true,
  });

  useEffect(() => {
    if (!hasSelectedCycleEdge && pendingCycleClearIdRef.current !== null) {
      const edgeId = pendingCycleClearIdRef.current;
      pendingCycleClearIdRef.current = null;
      const edgeBtn = cycleEdgeButtonRefs.current.get(edgeId) ?? null;
      cycleReturnFocusRef.current = edgeBtn?.isConnected ? edgeBtn : viewportRef.current;
    }
  }, [hasSelectedCycleEdge, viewportRef]);

  const armCycleClearFocus = useDismissFocusRestore({
    isVisible: hasSelectedCycleEdge,
    returnFocusRef: cycleReturnFocusRef,
    restoreOnUnmount: true,
  });

  const activeFocusNodeId = hoveredNodeId ?? validSelectedNode?.id ?? null;

  const adjacencyByNode = useMemo(() => {
    const map = new Map<string, { nodeIds: Set<string>; edgeIds: Set<string> }>();
    if (!dagLayout) return map;
    for (const node of dagLayout.nodes) {
      map.set(node.id, { nodeIds: new Set([node.id]), edgeIds: new Set() });
    }
    for (const edge of dagLayout.edges) {
      let fromEntry = map.get(edge.fromId);
      if (!fromEntry) {
        fromEntry = { nodeIds: new Set([edge.fromId]), edgeIds: new Set() };
        map.set(edge.fromId, fromEntry);
      }
      fromEntry.nodeIds.add(edge.toId);
      fromEntry.edgeIds.add(edge.id);

      let toEntry = map.get(edge.toId);
      if (!toEntry) {
        toEntry = { nodeIds: new Set([edge.toId]), edgeIds: new Set() };
        map.set(edge.toId, toEntry);
      }
      toEntry.nodeIds.add(edge.fromId);
      toEntry.edgeIds.add(edge.id);
    }
    return map;
  }, [dagLayout]);

  const { totalPhysicalEdges, totalVirtualEdges } = useMemo(() => {
    if (!dagLayout) {
      return { totalPhysicalEdges: 0, totalVirtualEdges: 0 };
    }
    let physical = 0;
    let virtual = 0;
    for (const edge of dagLayout.edges) {
      if (edge.edge.origin === 'physical') {
        physical += 1;
      } else if (edge.edge.origin === 'virtual') {
        virtual += 1;
      }
    }
    return { totalPhysicalEdges: physical, totalVirtualEdges: virtual };
  }, [dagLayout]);

  const connectedToFocus = activeFocusNodeId
    ? (adjacencyByNode.get(activeFocusNodeId) ?? EMPTY_CONNECTED)
    : EMPTY_CONNECTED;

  const handleEdgeMouseEnter = useCallback((edgeId: string) => {
    setHoveredEdgeId(edgeId);
  }, []);

  const handleEdgeMouseLeave = useCallback((edgeId: string) => {
    setHoveredEdgeId((prev) => (prev === edgeId ? null : prev));
  }, []);

  const handleNodeMouseEnter = useCallback((nodeId: string) => {
    setHoveredNodeId(nodeId);
  }, []);

  const handleNodeMouseLeave = useCallback((nodeId: string) => {
    setHoveredNodeId((prev) => (prev === nodeId ? null : prev));
  }, []);

  const registerNodeButtonRef = useCallback((nodeId: string, el: HTMLButtonElement | null) => {
    if (el) {
      nodeButtonRefs.current.set(nodeId, el);
    } else {
      nodeButtonRefs.current.delete(nodeId);
    }
  }, []);

  const handleNodeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, node: DagLayoutNode) => {
      if (!dagLayout || dagLayout.nodes.length === 0) return;

      const nodesInWave = dagLayout.nodes.filter((n) => n.waveIndex === node.waveIndex);
      const globalIdx = dagLayout.nodes.findIndex((n) => n.id === node.id);

      let nextNode: DagLayoutNode | undefined;

      switch (e.key) {
        case 'ArrowRight': {
          e.preventDefault();
          nextNode = dagLayout.nodes[(globalIdx + 1) % dagLayout.nodes.length];
          break;
        }
        case 'ArrowLeft': {
          e.preventDefault();
          nextNode =
            dagLayout.nodes[(globalIdx - 1 + dagLayout.nodes.length) % dagLayout.nodes.length];
          break;
        }
        case 'ArrowDown': {
          e.preventDefault();
          const nextWaveNodes = dagLayout.nodes.filter((n) => n.waveIndex === node.waveIndex + 1);
          if (nextWaveNodes.length > 0) {
            nextNode = nextWaveNodes.reduce((best, cand) =>
              Math.abs(cand.x - node.x) < Math.abs(best.x - node.x) ? cand : best,
            );
          } else if (nodesInWave.length > 1) {
            nextNode = nodesInWave[(node.orderInWave + 1) % nodesInWave.length];
          }
          break;
        }
        case 'ArrowUp': {
          e.preventDefault();
          const prevWaveNodes = dagLayout.nodes.filter((n) => n.waveIndex === node.waveIndex - 1);
          if (prevWaveNodes.length > 0) {
            nextNode = prevWaveNodes.reduce((best, cand) =>
              Math.abs(cand.x - node.x) < Math.abs(best.x - node.x) ? cand : best,
            );
          } else if (nodesInWave.length > 1) {
            nextNode =
              nodesInWave[(node.orderInWave - 1 + nodesInWave.length) % nodesInWave.length];
          }
          break;
        }
        case 'Home': {
          e.preventDefault();
          nextNode = dagLayout.nodes[0];
          break;
        }
        case 'End': {
          e.preventDefault();
          nextNode = dagLayout.nodes.at(-1);
          break;
        }
        default:
          return;
      }

      if (nextNode) {
        const nextButton = nodeButtonRefs.current.get(nextNode.id);
        nextButton?.focus();
        if (typeof nextButton?.scrollIntoView === 'function') {
          nextButton.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }
    },
    [dagLayout],
  );

  if (isCycleMode && cyclicLayout) {
    const renderCycleActionButton = (
      cand: SubsetCycleEdgeCandidate,
      buttonRef?: React.RefObject<HTMLButtonElement | null>,
    ) => {
      if (!editable) return null;
      if (cand.origin === 'virtual') {
        return (
          <button
            ref={buttonRef}
            type="button"
            onClick={() => onRemoveVirtualFkByName(cand.constraintName)}
            className="w-full rounded-md border border-violet-300 bg-white px-2.5 py-1.5 text-left font-mono text-[11px] font-medium text-violet-800 hover:bg-violet-50 transition-colors"
          >
            Remove virtual FK ({cand.constraintName})
          </button>
        );
      }
      return (
        <button
          ref={buttonRef}
          type="button"
          onClick={() =>
            onAddCycleBreak({
              from_schema: cand.fromSchema,
              from_table: cand.fromTable,
              constraint_name: cand.constraintName,
            })
          }
          className="w-full rounded-md border border-rose-300 bg-white px-2.5 py-1.5 text-left font-mono text-[11px] font-medium text-rose-800 hover:bg-rose-50 transition-colors"
        >
          Break physical edge ({cand.constraintName})
        </button>
      );
    };

    const scaledW = Math.round(cyclicLayout.width * zoom);
    const scaledH = Math.round(cyclicLayout.height * zoom);

    return (
      <div
        data-testid="subset-dag-graph"
        className="flex flex-col lg:flex-row rounded-lg border border-rose-300 bg-white overflow-hidden"
      >
        <ScrollableRegion
          ref={viewportRef}
          axis="both"
          ariaLabel="Foreign-key cycle diagram canvas"
          className="flex-1 min-w-0 min-h-[280px] max-h-[480px] bg-slate-50 dag-grid border-b lg:border-b-0 lg:border-r border-slate-200 p-4"
        >
          <div
            className="relative mx-auto"
            style={{ width: `${scaledW}px`, height: `${scaledH}px` }}
          >
            <div
              className="relative origin-top-left"
              style={{
                width: `${cyclicLayout.width}px`,
                height: `${cyclicLayout.height}px`,
                transform: `scale(${zoom})`,
              }}
            >
              <svg
                role="img"
                aria-label="Foreign-key cycle subgraph"
                className="absolute inset-0 h-full w-full pointer-events-none"
                viewBox={`0 0 ${cyclicLayout.width} ${cyclicLayout.height}`}
                fill="none"
              >
                <defs>
                  <marker
                    id={`${markerPrefix}-arrow-cycle`}
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--md-error)" />
                  </marker>
                </defs>
                {cyclicLayout.edges.map((edge) => {
                  const isSelected = activeCycleEdge?.id === edge.id;
                  return (
                    <path
                      key={edge.id}
                      data-testid="subset-cycle-edge-path"
                      d={edge.path}
                      stroke="var(--md-error)"
                      strokeWidth={isSelected ? 2.75 : 2}
                      strokeDasharray={edge.origin === 'virtual' ? '6 4' : undefined}
                      markerEnd={`url(#${markerPrefix}-arrow-cycle)`}
                    />
                  );
                })}
              </svg>

              {cyclicLayout.edges.map((edge) => {
                const isSelected = activeCycleEdge?.id === edge.id;
                return (
                  <button
                    key={`btn:${edge.id}`}
                    ref={(el) => {
                      if (el) {
                        cycleEdgeButtonRefs.current.set(edge.id, el);
                      } else {
                        cycleEdgeButtonRefs.current.delete(edge.id);
                      }
                    }}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() =>
                      setSelectedCycleEdgeId((prev) => (prev === edge.id ? null : edge.id))
                    }
                    style={{
                      left: `${edge.labelX}px`,
                      top: `${edge.labelY}px`,
                      transform: 'translate(-50%, -50%)',
                    }}
                    className={`absolute z-10 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold transition-colors ${
                      isSelected
                        ? 'border-rose-600 bg-rose-100 text-rose-900 ring-2 ring-rose-300'
                        : edge.origin === 'virtual'
                          ? 'border-violet-300 bg-white text-violet-800 hover:bg-violet-50'
                          : 'border-rose-300 bg-white text-rose-800 hover:bg-rose-50'
                    }`}
                  >
                    {edge.origin === 'virtual'
                      ? `Virtual · ${edge.constraintName}`
                      : edge.constraintName}
                  </button>
                );
              })}

              {cyclicLayout.nodes.map((node) => (
                <div
                  key={node.id}
                  data-testid={`subset-graph-node-${node.id}`}
                  style={{
                    left: `${node.x}px`,
                    top: `${node.y}px`,
                    width: `${node.width}px`,
                    height: `${node.height}px`,
                  }}
                  className="absolute flex flex-col justify-between rounded-xl border-2 border-rose-300 bg-white p-3"
                >
                  <span
                    title={node.id}
                    className="block w-full font-mono text-xs font-semibold text-slate-900 truncate"
                  >
                    {node.id}
                  </span>
                  <div className="w-full min-w-0">
                    <span className="inline-flex items-center rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold leading-tight text-rose-800">
                      Cycle
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 truncate">Cyclic FK dependency</p>
                </div>
              ))}
            </div>
          </div>
        </ScrollableRegion>

        <aside
          aria-label="Cycle inspector"
          data-testid="subset-table-inspector"
          className="w-full lg:w-80 xl:w-96 shrink-0 bg-white flex flex-col max-h-[480px]"
        >
          <ScrollableRegion
            axis="y"
            ariaLabel="Cycle inspector details"
            className="flex-1 min-h-0 p-4 space-y-3"
          >
            <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
              <div className="flex items-center gap-1.5">
                <TriangleExclamationPoint className="h-4 w-4 text-rose-700" aria-hidden="true" />
                <span className="text-[11px] font-semibold uppercase tracking-wider text-rose-800">
                  Cycle Inspector
                </span>
              </div>
              {activeCycleEdge && (
                <button
                  type="button"
                  aria-label="Clear selected cycle edge"
                  onClick={() => {
                    pendingCycleClearIdRef.current = activeCycleEdge.id;
                    armCycleClearFocus();
                    setSelectedCycleEdgeId(null);
                  }}
                  className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>

            {preview.cycle && (
              <div className="rounded-lg border border-rose-200 bg-rose-50/70 p-2.5">
                <p className="text-[11px] font-medium text-rose-900 mb-1">Cycle path</p>
                <p className="font-mono text-[11px] text-rose-800 break-all">
                  {preview.cycle.join(' → ')}
                </p>
              </div>
            )}

            {activeCycleEdge ? (
              <div className="space-y-2.5">
                <p className="text-[11px] font-semibold text-slate-700">Selected cycle edge</p>
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-1.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-slate-900 truncate">
                      {activeCycleEdge.constraintName}
                    </span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                        activeCycleEdge.origin === 'virtual'
                          ? 'border-violet-200 bg-violet-100 text-violet-800'
                          : 'border-rose-200 bg-rose-100 text-rose-800'
                      }`}
                    >
                      {activeCycleEdge.origin === 'virtual' ? 'Virtual FK' : 'Physical FK'}
                    </span>
                  </div>
                  <p className="font-mono text-[11px] text-slate-600">
                    {activeCycleEdge.fromId} → {activeCycleEdge.toId}
                  </p>
                </div>
                {renderCycleActionButton(activeCycleEdge.candidate, firstCycleBreakBtnRef)}
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-xs text-slate-600">
                  Click a red edge on the diagram or choose a candidate edge below to break the
                  cycle.
                </p>
                <div className="space-y-2">
                  {cyclicLayout.edges.map((edge, index) => (
                    <div
                      key={`inspect:${edge.id}`}
                      className="rounded-lg border border-slate-200 bg-slate-50/60 p-2.5 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-mono font-medium text-slate-900 truncate">
                          {edge.fromId} → {edge.toId}
                        </span>
                        <span
                          className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${
                            edge.origin === 'virtual'
                              ? 'border-violet-200 bg-violet-100 text-violet-800'
                              : 'border-rose-200 bg-rose-100 text-rose-800'
                          }`}
                        >
                          {edge.origin === 'virtual' ? 'Virtual' : 'Physical'}
                        </span>
                      </div>
                      {renderCycleActionButton(
                        edge.candidate,
                        index === 0 ? firstCycleBreakBtnRef : undefined,
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </ScrollableRegion>
        </aside>
      </div>
    );
  }

  if (!dagLayout || dagLayout.nodes.length === 0) {
    return (
      <div
        data-testid="subset-dag-graph"
        className="rounded-lg border border-slate-200 bg-white px-4 py-8 text-center text-xs text-slate-600"
      >
        No tables available to visualize in the FK cascade graph.
      </div>
    );
  }

  const scaledW = Math.round(dagLayout.width * zoom);
  const scaledH = Math.round(dagLayout.height * zoom);

  const handleSelectLinkedTable = (tableId: string) => {
    onSelectTable(tableId);
    const targetNode = dagLayout.nodesById.get(tableId);
    if (targetNode) {
      scrollNodeIntoView(targetNode);
    }
  };

  const selectedIncoming = validSelectedNode
    ? (dagLayout.incomingByTable.get(validSelectedNode.id) ?? [])
    : [];
  const selectedOutgoing = validSelectedNode
    ? (dagLayout.outgoingByTable.get(validSelectedNode.id) ?? [])
    : [];
  const selectedEstimate = validSelectedNode
    ? (estimateByTable.get(validSelectedNode.id) ?? null)
    : null;
  const hasActiveFocus = activeFocusNodeId !== null;

  return (
    <div
      data-testid="subset-dag-graph"
      className="flex flex-col lg:flex-row rounded-lg border border-slate-200 bg-white overflow-hidden"
    >
      {/* Left: Layered SVG DAG Canvas */}
      <div className="relative flex-1 min-w-0 flex flex-col border-b lg:border-b-0 lg:border-r border-slate-200">
        <ScrollableRegion
          ref={viewportRef}
          axis="both"
          ariaLabel="Foreign-key cascade diagram canvas"
          inert={hasZeroMatches}
          className="flex-1 min-w-0 min-h-[320px] max-h-[520px] bg-slate-50 dag-grid p-4"
        >
          <div
            className="relative mx-auto"
            style={{ width: `${scaledW}px`, height: `${scaledH}px` }}
          >
            <div
              className="relative origin-top-left"
              style={{
                width: `${dagLayout.width}px`,
                height: `${dagLayout.height}px`,
                transform: `scale(${zoom})`,
              }}
            >
              {/* SVG Edges Layer */}
              <svg
                role="img"
                aria-label="Foreign-key cascade DAG diagram"
                className="absolute inset-0 h-full w-full"
                viewBox={`0 0 ${dagLayout.width} ${dagLayout.height}`}
                fill="none"
              >
                <defs>
                  <marker
                    id={`${markerPrefix}-arrow-physical`}
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--md-primary)" />
                  </marker>
                  <marker
                    id={`${markerPrefix}-arrow-virtual`}
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--md-accent)" />
                  </marker>
                </defs>

                {dagLayout.edges.map((edge) => (
                  <DagEdgeItem
                    key={edge.id}
                    edge={edge}
                    markerPrefix={markerPrefix}
                    isHovered={hoveredEdgeId === edge.id}
                    isConnected={connectedToFocus.edgeIds.has(edge.id)}
                    hasActiveFocus={hasActiveFocus}
                    onMouseEnter={handleEdgeMouseEnter}
                    onMouseLeave={handleEdgeMouseLeave}
                  />
                ))}
              </svg>

              {/* Wave Row Labels */}
              {dagLayout.waveRows.map((row) => (
                <div
                  key={`wave-label:${row.index}`}
                  style={{ top: `${row.y + 4}px`, left: '8px' }}
                  className="absolute pointer-events-none"
                >
                  <span className="inline-block rounded border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                    Wave {row.index + 1}
                  </span>
                </div>
              ))}

              {/* Interactive Table Node Cards */}
              {dagLayout.nodes.map((node) => {
                const est = estimateByTable.get(node.id);
                const isSelected = validSelectedNode?.id === node.id;
                const matchesFilter = matchingNodeIds.has(node.id);
                const isConnected = connectedToFocus.nodeIds.has(node.id);
                const isDimmed =
                  (hasFilter && !matchesFilter) || (!hasFilter && hasActiveFocus && !isConnected);
                const isSearchMatch = normalizedSearch.length > 0 && matchesFilter;

                return (
                  <DagNodeCard
                    key={node.id}
                    node={node}
                    estimate={est}
                    isSelected={isSelected}
                    isDimmed={isDimmed}
                    isSearchMatch={isSearchMatch}
                    tabIndex={hasZeroMatches ? -1 : undefined}
                    onSelectTable={onSelectTable}
                    onMouseEnter={handleNodeMouseEnter}
                    onMouseLeave={handleNodeMouseLeave}
                    onKeyDown={handleNodeKeyDown}
                    registerButtonRef={registerNodeButtonRef}
                    roleBadgeClass={roleBadgeClass}
                    roleLabel={roleLabel}
                    formatTableRowFlow={formatTableRowFlow}
                  />
                );
              })}

              {/* Foreground Edge-Label Pills Overlay (above node cards) */}
              <svg
                aria-hidden="true"
                data-testid="subset-dag-edge-labels"
                className="absolute inset-0 h-full w-full pointer-events-none z-30"
                viewBox={`0 0 ${dagLayout.width} ${dagLayout.height}`}
                fill="none"
              >
                {dagLayout.edges.map((edge) => {
                  const isConnected = connectedToFocus.edgeIds.has(edge.id);
                  const isHovered = hoveredEdgeId === edge.id;
                  const showLabel = isHovered || (activeFocusNodeId !== null && isConnected);
                  if (!showLabel) return null;

                  const isVirtual = edge.edge.origin === 'virtual';
                  const labelText = isVirtual ? `Virtual · ${edge.columnLabel}` : edge.columnLabel;
                  const displayText =
                    labelText.length > 28 ? `${labelText.slice(0, 27)}…` : labelText;
                  const pillWidth = estimatePillWidth(displayText);
                  const maxPillX = Math.max(8, dagLayout.width - pillWidth - 8);
                  const pillX = Math.min(maxPillX, Math.max(8, edge.labelX - pillWidth / 2));
                  const maxPillY = Math.max(4, dagLayout.height - 24);
                  const pillY = Math.min(maxPillY, Math.max(4, edge.labelY - 10));

                  return (
                    <g key={`label:${edge.id}`} data-testid="subset-dag-edge-label">
                      <rect
                        x={pillX}
                        y={pillY}
                        width={pillWidth}
                        height={20}
                        rx={4}
                        fill="var(--md-surface-container-lowest)"
                        stroke={isVirtual ? 'var(--md-accent-border)' : 'var(--md-outline-variant)'}
                        strokeWidth={1}
                      />
                      <text
                        x={pillX + pillWidth / 2}
                        y={pillY + 14}
                        textAnchor="middle"
                        fontSize={10.5}
                        fontWeight={500}
                        fontFamily="var(--font-mono)"
                        fill={
                          isVirtual ? 'var(--md-on-accent-container)' : 'var(--md-primary-text)'
                        }
                      >
                        {displayText}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          </div>
        </ScrollableRegion>
        {hasZeroMatches && (
          <div
            data-testid="subset-graph-empty-overlay"
            className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center p-4"
          >
            <div className="pointer-events-auto w-full max-w-sm rounded-xl border border-slate-300 bg-white p-5 text-center shadow-md space-y-2.5">
              <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-600">
                <FunnelX className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <p className="text-xs font-semibold text-slate-900">
                  No tables match the active filter.
                </p>
                {emptyDetailText && <p className="text-xs text-slate-600">{emptyDetailText}</p>}
              </div>
              {onClearFilters && (
                <ActionButton
                  ref={emptyClearFiltersBtnRef}
                  tone="primary"
                  size="sm"
                  onClick={onClearFilters}
                  className="focus-ring-visible"
                >
                  Clear filters
                </ActionButton>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Right: Docked Table Inspector Panel */}
      <aside
        aria-label="Table inspector"
        data-testid="subset-table-inspector"
        className="w-full lg:w-80 xl:w-96 shrink-0 bg-white flex flex-col max-h-[520px]"
      >
        <ScrollableRegion
          axis="y"
          ariaLabel="Table inspector details"
          className="flex-1 min-h-0 flex flex-col"
        >
          {validSelectedNode ? (
            <>
              <div className="p-4 border-b border-slate-200 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                    Table Inspector
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span className="rounded border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                      Wave {validSelectedNode.waveIndex + 1}
                    </span>
                    <button
                      type="button"
                      aria-label="Close table inspector selection"
                      onClick={() => {
                        pendingTableCloseIdRef.current = validSelectedNode.id;
                        armTableCloseFocus();
                        onSelectTable(null);
                      }}
                      className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h5 className="font-mono text-sm font-semibold text-slate-900 break-all">
                    {validSelectedNode.id}
                  </h5>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${roleBadgeClass(
                      validSelectedNode.step.role,
                      validSelectedNode.step.isUnionTarget,
                    )}`}
                  >
                    {roleLabel(
                      validSelectedNode.step.role,
                      validSelectedNode.step.samplePercent,
                      validSelectedNode.step.isUnionTarget,
                    )}
                  </span>
                </div>
              </div>

              {/* Volume metrics */}
              <div className="p-4 border-b border-slate-200 space-y-2">
                <h6 className="text-xs font-semibold text-slate-700">Volume metrics</h6>
                {selectedEstimate ? (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-600">Estimated rows</span>
                      <span className="font-mono tabular-nums font-medium text-slate-900">
                        {formatTableRowFlow(selectedEstimate)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-600">Retention rate</span>
                      <span className="font-mono tabular-nums font-semibold text-indigo-800">
                        {selectedEstimate.row_retention_pct != null
                          ? `${selectedEstimate.row_retention_pct.toFixed(1)}% retention`
                          : 'Unknown'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-600">Storage footprint</span>
                      <span className="font-mono tabular-nums font-medium text-slate-900">
                        {formatTableByteFlow(selectedEstimate)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-200 text-[11px] text-slate-600">
                      <span>Pre-subset</span>
                      <span className="font-mono tabular-nums">
                        {selectedEstimate.source_rows != null
                          ? `${formatNumber(selectedEstimate.source_rows)} rows`
                          : 'Unknown'}{' '}
                        ·{' '}
                        {selectedEstimate.source_bytes != null
                          ? formatBytes(selectedEstimate.source_bytes)
                          : 'Unknown'}
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-slate-600">
                    Volume estimates are not available for this table yet.
                  </p>
                )}
              </div>

              {/* Incoming FKs */}
              <div className="p-4 border-b border-slate-200 space-y-2">
                <div className="flex items-center justify-between">
                  <h6 className="text-xs font-semibold text-slate-700">Incoming FKs</h6>
                  <span className="font-mono text-xs text-slate-600">
                    {selectedIncoming.length}
                  </span>
                </div>
                {selectedIncoming.length === 0 ? (
                  <p className="text-xs text-slate-600">No incoming foreign-key edges.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {selectedIncoming.map((edge, idx) => {
                      const isVirtual = edge.origin === 'virtual';
                      return (
                        <li
                          key={`in:${edge.origin}:${edge.fromTable}:${edge.constraintName}:${idx}`}
                        >
                          <button
                            type="button"
                            onClick={() => handleSelectLinkedTable(edge.fromTable)}
                            className={`w-full rounded-lg border p-2 text-left transition-colors ${
                              isVirtual
                                ? 'border-violet-200 bg-violet-50/70 hover:bg-violet-100/70'
                                : 'border-slate-200 bg-white hover:bg-slate-50'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-slate-900 truncate">
                                {isVirtual ? (
                                  <LinkHorizontal
                                    className="h-3.5 w-3.5 shrink-0 text-violet-700"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <ArrowDownRight
                                    className="h-3.5 w-3.5 shrink-0 text-indigo-700"
                                    aria-hidden="true"
                                  />
                                )}
                                <span className="truncate">{edge.fromTable}</span>
                              </span>
                              {isVirtual && (
                                <span className="shrink-0 rounded-full border border-violet-200 bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800">
                                  Virtual
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 pl-5 font-mono text-[11px] text-slate-600 truncate">
                              {formatEdgeColumns(edge)}
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {/* Outgoing FKs */}
              <div className="p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h6 className="text-xs font-semibold text-slate-700">Outgoing FKs</h6>
                  <span className="font-mono text-xs text-slate-600">
                    {selectedOutgoing.length}
                  </span>
                </div>
                {selectedOutgoing.length === 0 ? (
                  <p className="text-xs text-slate-600">No outgoing foreign-key edges.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {selectedOutgoing.map((edge, idx) => {
                      const isVirtual = edge.origin === 'virtual';
                      return (
                        <li
                          key={`out:${edge.origin}:${edge.toTable}:${edge.constraintName}:${idx}`}
                        >
                          <button
                            type="button"
                            onClick={() => handleSelectLinkedTable(edge.toTable)}
                            className={`w-full rounded-lg border p-2 text-left transition-colors ${
                              isVirtual
                                ? 'border-violet-200 bg-violet-50/70 hover:bg-violet-100/70'
                                : 'border-slate-200 bg-white hover:bg-slate-50'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-medium text-slate-900 truncate">
                                {isVirtual ? (
                                  <LinkHorizontal
                                    className="h-3.5 w-3.5 shrink-0 text-violet-700"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <ArrowUpRight
                                    className="h-3.5 w-3.5 shrink-0 text-sky-700"
                                    aria-hidden="true"
                                  />
                                )}
                                <span className="truncate">{edge.toTable}</span>
                              </span>
                              {isVirtual && (
                                <span className="shrink-0 rounded-full border border-violet-200 bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800">
                                  Virtual
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 pl-5 font-mono text-[11px] text-slate-600 truncate">
                              {formatEdgeColumns(edge)}
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </>
          ) : (
            <div className="p-4 space-y-3">
              <div className="flex items-center gap-1.5">
                <GitBranch className="h-4 w-4 text-indigo-700" aria-hidden="true" />
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  Table Inspector
                </span>
              </div>
              <p className="text-xs text-slate-600">
                Select a table node on the diagram to inspect its wave placement, incoming and
                outgoing foreign keys, and estimated row/byte volume.
              </p>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-1.5 text-xs">
                {hasFilter ? (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Matching tables</span>
                    <span
                      data-testid="subset-inspector-matching-count"
                      className="font-mono tabular-nums font-medium text-slate-900"
                    >
                      {matchingNodes.length} of {dagLayout.nodes.length}
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600">Tables</span>
                    <span className="font-mono tabular-nums font-medium text-slate-900">
                      {dagLayout.nodes.length}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Execution waves</span>
                  <span className="font-mono tabular-nums font-medium text-slate-900">
                    {dagLayout.waveRows.length}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Physical FK edges</span>
                  <span className="font-mono tabular-nums font-medium text-slate-900">
                    {totalPhysicalEdges}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-600">Virtual FK edges</span>
                  <span className="font-mono tabular-nums font-medium text-violet-800">
                    {totalVirtualEdges}
                  </span>
                </div>
                {hasFilter && onClearFilters && (
                  <div className="pt-1.5 border-t border-slate-200">
                    <button
                      type="button"
                      onClick={onClearFilters}
                      className="min-h-6 text-xs font-medium text-indigo-700 hover:underline focus-ring-visible"
                    >
                      Clear filters
                    </button>
                  </div>
                )}
              </div>
              <div className="space-y-1.5 pt-1 text-[11px] text-slate-600">
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="inline-block h-0.5 w-6 bg-indigo-600 rounded"
                  />
                  <span>Physical foreign key</span>
                </div>
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="inline-block h-0.5 w-6 border-t-2 border-dashed border-violet-600"
                  />
                  <span>Virtual foreign key</span>
                </div>
              </div>
            </div>
          )}
        </ScrollableRegion>
      </aside>
    </div>
  );
}
