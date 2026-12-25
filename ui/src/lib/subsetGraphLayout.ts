import type {
  SubsetCycleEdgeCandidate,
  SubsetEdgeOrigin,
  SubsetGraphPreview,
  SubsetPreviewEdge,
  SubsetPreviewRole,
  SubsetPreviewStep,
} from './subsetGraph';

const NODE_WIDTH = 228;
const NODE_HEIGHT = 76;
const NODE_GAP_X = 28;
const WAVE_GAP_Y = 76;
const WAVE_LABEL_GUTTER = 88;
const PADDING_X = 24;
const PADDING_Y = 20;

export interface DagLayoutNode {
  id: string;
  step: SubsetPreviewStep;
  waveIndex: number;
  orderInWave: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DagLayoutEdge {
  id: string;
  edge: SubsetPreviewEdge;
  fromId: string;
  toId: string;
  path: string;
  labelX: number;
  labelY: number;
  columnLabel: string;
}

export interface DagWaveRow {
  index: number;
  y: number;
  height: number;
}

export interface DagGraphLayout {
  width: number;
  height: number;
  nodes: DagLayoutNode[];
  nodesById: Map<string, DagLayoutNode>;
  edges: DagLayoutEdge[];
  waveRows: DagWaveRow[];
  incomingByTable: Map<string, SubsetPreviewEdge[]>;
  outgoingByTable: Map<string, SubsetPreviewEdge[]>;
}

export interface CyclicLayoutNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isCycleMember: boolean;
}

export interface CyclicLayoutEdge {
  id: string;
  fromId: string;
  toId: string;
  origin: SubsetEdgeOrigin;
  constraintName: string;
  candidate: SubsetCycleEdgeCandidate;
  path: string;
  labelX: number;
  labelY: number;
}

export interface CyclicGraphLayout {
  width: number;
  height: number;
  nodes: CyclicLayoutNode[];
  nodesById: Map<string, CyclicLayoutNode>;
  edges: CyclicLayoutEdge[];
}

function formatEdgeColumnLabel(edge: SubsetPreviewEdge): string {
  if (edge.columns.length === 0) {
    return edge.constraintName;
  }
  if (edge.direction === 'child_to_lookup') {
    return edge.columns.join(', ');
  }
  return `${edge.columns.join(', ')} → ${edge.referencedColumns.join(', ')}`;
}

function spreadPortOffset(index: number, total: number, span: number): number {
  if (total <= 1) return 0;
  const usable = Math.min(span, (total - 1) * 28);
  return -usable / 2 + (index / (total - 1)) * usable;
}

function cubicBezierMidpoint(
  x0: number,
  y0: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x3: number,
  y3: number,
): { x: number; y: number } {
  return {
    x: 0.125 * x0 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x3,
    y: 0.125 * y0 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y3,
  };
}

/**
 * Deterministically lay out a valid `SubsetGraphPreview` into layered wave rows
 * (parent waves above child waves) with routed cubic Bézier SVG edge paths.
 */
export function layoutSubsetGraph(preview: SubsetGraphPreview): DagGraphLayout {
  const incomingByTable = new Map<string, SubsetPreviewEdge[]>();
  const outgoingByTable = new Map<string, SubsetPreviewEdge[]>();

  for (const wave of preview.waves) {
    for (const step of wave.steps) {
      incomingByTable.set(step.table, [...step.incomingEdges]);
      if (!outgoingByTable.has(step.table)) {
        outgoingByTable.set(step.table, []);
      }
    }
  }

  for (const wave of preview.waves) {
    for (const step of wave.steps) {
      for (const edge of step.incomingEdges) {
        const list = outgoingByTable.get(edge.fromTable);
        if (list) {
          list.push(edge);
        } else {
          outgoingByTable.set(edge.fromTable, [edge]);
        }
      }
    }
  }

  if (preview.waves.length === 0) {
    return {
      width: 640,
      height: 200,
      nodes: [],
      nodesById: new Map(),
      edges: [],
      waveRows: [],
      incomingByTable,
      outgoingByTable,
    };
  }

  // Order steps within each wave using a deterministic barycenter heuristic based on
  // parent positions in earlier waves to reduce edge crossings.
  const orderedWaves: SubsetPreviewStep[][] = [];
  const xOrderByTable = new Map<string, number>();

  for (const wave of preview.waves) {
    const steps = [...wave.steps];
    if (wave.index > 0) {
      const barycenterByTable = new Map<string, number>();
      for (const step of steps) {
        let sum = 0;
        let count = 0;
        for (const edge of step.incomingEdges) {
          const pos = xOrderByTable.get(edge.fromTable);
          if (pos !== undefined) {
            sum += pos;
            count += 1;
          }
        }
        barycenterByTable.set(step.table, count === 0 ? Number.POSITIVE_INFINITY : sum / count);
      }
      steps.sort((a, b) => {
        const sa = barycenterByTable.get(a.table) ?? Number.POSITIVE_INFINITY;
        const sb = barycenterByTable.get(b.table) ?? Number.POSITIVE_INFINITY;
        if (sa !== sb) return sa - sb;
        return a.table.localeCompare(b.table);
      });
    } else {
      steps.sort((a, b) => a.table.localeCompare(b.table));
    }
    orderedWaves.push(steps);
    steps.forEach((step, idx) => {
      xOrderByTable.set(step.table, idx);
    });
  }

  const maxNodesInWave = Math.max(1, ...orderedWaves.map((w) => w.length));
  const contentWidth = maxNodesInWave * NODE_WIDTH + (maxNodesInWave - 1) * NODE_GAP_X;
  const width = Math.max(440, WAVE_LABEL_GUTTER + PADDING_X + contentWidth + PADDING_X);
  const height =
    PADDING_Y * 2 +
    orderedWaves.length * NODE_HEIGHT +
    Math.max(0, orderedWaves.length - 1) * WAVE_GAP_Y;

  const nodes: DagLayoutNode[] = [];
  const nodesById = new Map<string, DagLayoutNode>();
  const waveRows: DagWaveRow[] = [];

  const availableContentWidth = width - WAVE_LABEL_GUTTER - PADDING_X * 2;

  orderedWaves.forEach((steps, waveIdx) => {
    const y = PADDING_Y + waveIdx * (NODE_HEIGHT + WAVE_GAP_Y);
    waveRows.push({ index: waveIdx, y, height: NODE_HEIGHT });

    const rowWidth = steps.length * NODE_WIDTH + Math.max(0, steps.length - 1) * NODE_GAP_X;
    const startX =
      WAVE_LABEL_GUTTER + PADDING_X + Math.max(0, (availableContentWidth - rowWidth) / 2);

    steps.forEach((step, idx) => {
      const x = Math.round(startX + idx * (NODE_WIDTH + NODE_GAP_X));
      const layoutNode: DagLayoutNode = {
        id: step.table,
        step,
        waveIndex: waveIdx,
        orderInWave: idx,
        x,
        y,
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
      };
      nodes.push(layoutNode);
      nodesById.set(step.table, layoutNode);
    });
  });

  // Sort outgoing/incoming edges per node by the opposite endpoint's X coordinate so
  // port offsets never cross unnecessarily at the node boundary.
  interface RawEdge {
    id: string;
    edge: SubsetPreviewEdge;
    from: DagLayoutNode;
    to: DagLayoutNode;
    outPortIndex: number;
    outPortTotal: number;
    inPortIndex: number;
    inPortTotal: number;
  }

  const rawEdges: RawEdge[] = [];
  const outEdgesByNode = new Map<string, RawEdge[]>();
  const inEdgesByNode = new Map<string, RawEdge[]>();

  for (const node of nodes) {
    node.step.incomingEdges.forEach((edge, idx) => {
      const from = nodesById.get(edge.fromTable);
      if (!from) return;
      const id = `${edge.origin}:${edge.fromTable}->${edge.toTable}:${edge.constraintName}:${idx}`;
      const rawEdge: RawEdge = {
        id,
        edge,
        from,
        to: node,
        outPortIndex: 0,
        outPortTotal: 1,
        inPortIndex: 0,
        inPortTotal: 1,
      };
      rawEdges.push(rawEdge);

      const outBucket = outEdgesByNode.get(from.id);
      if (outBucket) {
        outBucket.push(rawEdge);
      } else {
        outEdgesByNode.set(from.id, [rawEdge]);
      }

      const inBucket = inEdgesByNode.get(node.id);
      if (inBucket) {
        inBucket.push(rawEdge);
      } else {
        inEdgesByNode.set(node.id, [rawEdge]);
      }
    });
  }

  for (const outs of outEdgesByNode.values()) {
    outs.sort((a, b) => a.to.x - b.to.x || a.id.localeCompare(b.id));
    const total = outs.length;
    for (let i = 0; i < total; i += 1) {
      const rawEdge = outs[i]!;
      rawEdge.outPortIndex = i;
      rawEdge.outPortTotal = total;
    }
  }

  for (const ins of inEdgesByNode.values()) {
    ins.sort((a, b) => a.from.x - b.from.x || a.id.localeCompare(b.id));
    const total = ins.length;
    for (let i = 0; i < total; i += 1) {
      const rawEdge = ins[i]!;
      rawEdge.inPortIndex = i;
      rawEdge.inPortTotal = total;
    }
  }

  // Count parallel edges between the same (from, to) pair so their labels stagger vertically.
  const pairTotals = new Map<string, number>();
  const pairIndexes = new Map<string, number>();
  for (const r of rawEdges) {
    const key = `${r.from.id}->${r.to.id}`;
    pairTotals.set(key, (pairTotals.get(key) ?? 0) + 1);
  }

  const edges: DagLayoutEdge[] = rawEdges.map(
    ({ id, edge, from, to, outPortIndex, outPortTotal, inPortIndex, inPortTotal }) => {
      const startX =
        from.x + from.width / 2 + spreadPortOffset(outPortIndex, outPortTotal, from.width * 0.55);
      const startY = from.y + from.height;
      const endX =
        to.x + to.width / 2 + spreadPortOffset(inPortIndex, inPortTotal, to.width * 0.55);
      const endY = to.y;

      const dy = Math.max(32, Math.abs(endY - startY) * 0.5);
      const cx1 = startX;
      const cy1 = startY + dy;
      const cx2 = endX;
      const cy2 = endY - dy;

      const path = `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;
      const mid = cubicBezierMidpoint(startX, startY, cx1, cy1, cx2, cy2, endX, endY);

      const pairKey = `${from.id}->${to.id}`;
      const pairTotal = pairTotals.get(pairKey) ?? 1;
      const pairIdx = pairIndexes.get(pairKey) ?? 0;
      pairIndexes.set(pairKey, pairIdx + 1);
      const staggerY = pairTotal > 1 ? Math.round((pairIdx - (pairTotal - 1) / 2) * 24) : 0;

      return {
        id,
        edge,
        fromId: from.id,
        toId: to.id,
        path,
        labelX: Math.round(mid.x),
        labelY: Math.round(mid.y) + staggerY,
        columnLabel: formatEdgeColumnLabel(edge),
      };
    },
  );

  return {
    width,
    height,
    nodes,
    nodesById,
    edges,
    waveRows,
    incomingByTable,
    outgoingByTable,
  };
}

function matchesDagNodeFilter(
  node: DagLayoutNode,
  activeRoleFilter: SubsetPreviewRole | null,
  normalizedSearch: string,
): boolean {
  if (activeRoleFilter !== null && node.step.role !== activeRoleFilter) {
    return false;
  }
  if (normalizedSearch.length > 0 && !node.id.toLowerCase().includes(normalizedSearch)) {
    return false;
  }
  return true;
}

/**
 * Filter laid-out DAG nodes using both the active role filter and normalized
 * search query while preserving barycenter-sorted `dagLayout.nodes` order.
 */
export function filterDagNodes(
  nodes: readonly DagLayoutNode[],
  activeRoleFilter: SubsetPreviewRole | null,
  normalizedSearch: string,
): DagLayoutNode[] {
  if (activeRoleFilter === null && normalizedSearch.length === 0) {
    return [...nodes];
  }
  return nodes.filter((node) => matchesDagNodeFilter(node, activeRoleFilter, normalizedSearch));
}

/**
 * Deterministically lay out the cyclic subgraph when `buildSubsetGraphPreview`
 * reports an unresolved foreign-key cycle.
 */
export function layoutCyclicSubgraph(preview: SubsetGraphPreview): CyclicGraphLayout {
  const seen = new Set<string>();
  const orderedIds: string[] = [];
  const cycleMembers = new Set<string>(preview.cycle ?? []);

  for (const table of preview.cycle ?? []) {
    if (!seen.has(table)) {
      seen.add(table);
      orderedIds.push(table);
    }
  }
  for (const cand of preview.cycleEdgeCandidates) {
    const fromId = `${cand.fromSchema}.${cand.fromTable}`;
    if (!seen.has(fromId)) {
      seen.add(fromId);
      orderedIds.push(fromId);
    }
    if (!seen.has(cand.toTable)) {
      seen.add(cand.toTable);
      orderedIds.push(cand.toTable);
    }
  }

  if (orderedIds.length === 0) {
    return {
      width: 600,
      height: 220,
      nodes: [],
      nodesById: new Map(),
      edges: [],
    };
  }

  const nodes: CyclicLayoutNode[] = [];
  const nodesById = new Map<string, CyclicLayoutNode>();

  let width = 640;
  let height = 260;

  if (orderedIds.length === 1) {
    const x = Math.round((width - NODE_WIDTH) / 2);
    const y = 84;
    const id = orderedIds[0]!;
    const node: CyclicLayoutNode = {
      id,
      x,
      y,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      isCycleMember: cycleMembers.has(id),
    };
    nodes.push(node);
    nodesById.set(id, node);
  } else if (orderedIds.length === 2) {
    // Stack 2-node cycles vertically so wide table cards and constraint pills never clip horizontally.
    width = 480;
    height = 310;
    const x = Math.round((width - NODE_WIDTH) / 2);
    const topY = 24;
    const bottomY = height - NODE_HEIGHT - 24;

    orderedIds.forEach((id, idx) => {
      const node: CyclicLayoutNode = {
        id,
        x,
        y: idx === 0 ? topY : bottomY,
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        isCycleMember: cycleMembers.has(id),
      };
      nodes.push(node);
      nodesById.set(id, node);
    });
  } else {
    // Arrange 3+ cyclic nodes on a clean ellipse so all cycle edges are visible without overlap.
    const radiusX = Math.max(175, orderedIds.length * 46);
    const radiusY = Math.max(105, orderedIds.length * 26);
    width = Math.round(radiusX * 2 + NODE_WIDTH + PADDING_X * 2);
    height = Math.round(radiusY * 2 + NODE_HEIGHT + PADDING_Y * 2 + 40);
    const centerX = width / 2;
    const centerY = height / 2;

    orderedIds.forEach((id, idx) => {
      const angle = -Math.PI / 2 + (idx / orderedIds.length) * Math.PI * 2;
      const x = Math.round(centerX + Math.cos(angle) * radiusX - NODE_WIDTH / 2);
      const y = Math.round(centerY + Math.sin(angle) * radiusY - NODE_HEIGHT / 2);
      const node: CyclicLayoutNode = {
        id,
        x,
        y,
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        isCycleMember: cycleMembers.has(id),
      };
      nodes.push(node);
      nodesById.set(id, node);
    });
  }

  // Track parallel edges between the same unordered pair to curve them apart.
  const pairCount = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  for (const cand of preview.cycleEdgeCandidates) {
    const fromId = `${cand.fromSchema}.${cand.fromTable}`;
    const pairKey = [fromId, cand.toTable].sort().join('<->');
    pairCount.set(pairKey, (pairCount.get(pairKey) ?? 0) + 1);
  }

  const edges: CyclicLayoutEdge[] = [];
  preview.cycleEdgeCandidates.forEach((cand, idx) => {
    const fromId = `${cand.fromSchema}.${cand.fromTable}`;
    const toId = cand.toTable;
    const from = nodesById.get(fromId);
    const to = nodesById.get(toId);
    if (!from || !to) return;

    const id = `cycle:${cand.origin}:${fromId}->${toId}:${cand.constraintName}:${idx}`;

    // Self-referential FK loop.
    if (fromId === toId) {
      const sx = from.x + from.width * 0.72;
      const sy = from.y;
      const ex = from.x + from.width * 0.28;
      const ey = from.y;
      const cx1 = sx + 36;
      const cy1 = sy - 64;
      const cx2 = ex - 36;
      const cy2 = ey - 64;
      const path = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}`;
      const mid = cubicBezierMidpoint(sx, sy, cx1, cy1, cx2, cy2, ex, ey);
      edges.push({
        id,
        fromId,
        toId,
        origin: cand.origin,
        constraintName: cand.constraintName,
        candidate: cand,
        path,
        labelX: Math.round(mid.x),
        labelY: Math.round(mid.y) - 6,
      });
      return;
    }

    const pairKey = [fromId, toId].sort().join('<->');
    const totalForPair = pairCount.get(pairKey) ?? 1;
    const seenIndex = pairSeen.get(pairKey) ?? 0;
    pairSeen.set(pairKey, seenIndex + 1);

    const fcx = from.x + from.width / 2;
    const fcy = from.y + from.height / 2;
    const tcx = to.x + to.width / 2;
    const tcy = to.y + to.height / 2;

    const dx = tcx - fcx;
    const dy = tcy - fcy;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;

    // Anchor on the border of each node box along the direction vector.
    const startX = fcx + ux * (from.width / 2) * 0.92;
    const startY = fcy + uy * (from.height / 2) * 0.92;
    const endX = tcx - ux * (to.width / 2) * 0.92;
    const endY = tcy - uy * (to.height / 2) * 0.92;

    // Canonical normal from the lexicographically smaller node to the larger node so
    // opposing edges and parallel edges always curve to distinct sides.
    const canonicalFrom = fromId < toId ? from : to;
    const canonicalTo = fromId < toId ? to : from;
    const cdx = canonicalTo.x + canonicalTo.width / 2 - (canonicalFrom.x + canonicalFrom.width / 2);
    const cdy =
      canonicalTo.y + canonicalTo.height / 2 - (canonicalFrom.y + canonicalFrom.height / 2);
    const cdist = Math.hypot(cdx, cdy) || 1;
    const nx = -cdy / cdist;
    const ny = cdx / cdist;
    const curveSign = totalForPair === 1 ? 1 : seenIndex % 2 === 0 ? 1 : -1;
    const tier = Math.floor(seenIndex / 2);
    const curveMagnitude = totalForPair === 1 ? 64 : 110 + tier * 56;
    const mx = (startX + endX) / 2 + nx * curveMagnitude * curveSign;
    const my = (startY + endY) / 2 + ny * curveMagnitude * curveSign;

    const path = `M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;
    // Quadratic Bézier midpoint at t = 0.5, with slight vertical stagger for 3+ parallel edges.
    const labelX = Math.round(0.25 * startX + 0.5 * mx + 0.25 * endX);
    const labelY =
      Math.round(0.25 * startY + 0.5 * my + 0.25 * endY) + (tier > 0 ? tier * 24 * curveSign : 0);

    edges.push({
      id,
      fromId,
      toId,
      origin: cand.origin,
      constraintName: cand.constraintName,
      candidate: cand,
      path,
      labelX,
      labelY,
    });
  });

  return {
    width,
    height,
    nodes,
    nodesById,
    edges,
  };
}
