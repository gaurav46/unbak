import type {
  SubsetCycleEdgeCandidate,
  SubsetEdgeOrigin,
  SubsetGraphPreview,
  SubsetPreviewEdge,
  SubsetPreviewRole,
  SubsetPreviewStep,
} from './subsetGraph';

const NODE_WIDTH = 256;
const NODE_HEIGHT = 96;
const NODE_GAP_X = 28;
const WAVE_GAP_Y = 76;
const WAVE_LABEL_GUTTER = 88;
const PADDING_X = 24;
const PADDING_Y = 20;
const OBSTACLE_CLEARANCE = 12;
const SKIP_LANE_CLEARANCE = 34;
const SKIP_LANE_SPACING = 28;
const SKIP_LANE_LEFT_MIN_X = WAVE_LABEL_GUTTER + 16;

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

function evaluateCubicBezier(
  x0: number,
  y0: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x3: number,
  y3: number,
  t: number,
): { x: number; y: number } {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * x0 + 3 * mt2 * t * cx1 + 3 * mt * t2 * cx2 + t2 * t * x3,
    y: mt2 * mt * y0 + 3 * mt2 * t * cy1 + 3 * mt * t2 * cy2 + t2 * t * y3,
  };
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
  return evaluateCubicBezier(x0, y0, cx1, cy1, cx2, cy2, x3, y3, 0.5);
}

function segmentIntersectsBox(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const checks: readonly [number, number][] = [
    [-dx, ax - left],
    [dx, right - ax],
    [-dy, ay - top],
    [dy, bottom - ay],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function cubicIntersectsNode(
  x0: number,
  y0: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x3: number,
  y3: number,
  node: DagLayoutNode,
  margin: number,
): boolean {
  const left = node.x - margin;
  const top = node.y - margin;
  const right = node.x + node.width + margin;
  const bottom = node.y + node.height + margin;
  const steps = 40;
  let prev = { x: x0, y: y0 };
  for (let i = 1; i <= steps; i++) {
    const next = evaluateCubicBezier(x0, y0, cx1, cy1, cx2, cy2, x3, y3, i / steps);
    if (segmentIntersectsBox(prev.x, prev.y, next.x, next.y, left, top, right, bottom)) {
      return true;
    }
    prev = next;
  }
  return false;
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
  let width = Math.max(440, WAVE_LABEL_GUTTER + PADDING_X + contentWidth + PADDING_X);
  const height =
    PADDING_Y * 2 +
    orderedWaves.length * NODE_HEIGHT +
    Math.max(0, orderedWaves.length - 1) * WAVE_GAP_Y;

  const nodes: DagLayoutNode[] = [];
  const nodesById = new Map<string, DagLayoutNode>();
  const nodesByWave: DagLayoutNode[][] = [];
  const waveMinX: number[] = [];
  const waveMaxRight: number[] = [];
  const waveRows: DagWaveRow[] = [];

  const availableContentWidth = width - WAVE_LABEL_GUTTER - PADDING_X * 2;

  orderedWaves.forEach((steps, waveIdx) => {
    const y = PADDING_Y + waveIdx * (NODE_HEIGHT + WAVE_GAP_Y);
    waveRows.push({ index: waveIdx, y, height: NODE_HEIGHT });

    const rowWidth = steps.length * NODE_WIDTH + Math.max(0, steps.length - 1) * NODE_GAP_X;
    const startX =
      WAVE_LABEL_GUTTER + PADDING_X + Math.max(0, (availableContentWidth - rowWidth) / 2);

    const waveNodes: DagLayoutNode[] = [];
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
      waveNodes.push(layoutNode);
      nodesById.set(step.table, layoutNode);
    });
    nodesByWave.push(waveNodes);
    if (waveNodes.length > 0) {
      waveMinX.push(waveNodes[0]!.x);
      const last = waveNodes[waveNodes.length - 1]!;
      waveMaxRight.push(last.x + last.width);
    } else {
      waveMinX.push(Number.POSITIVE_INFINITY);
      waveMaxRight.push(Number.NEGATIVE_INFINITY);
    }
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

  // Detect skip-wave edges whose direct cubic Bézier curve intersects any intermediate node,
  // and assign them to staggered left/right bypass lanes before finalizing coordinates.
  interface SkipLaneAssignment {
    side: 'left' | 'right';
    laneIndex: number;
    sideTotal: number;
    laneX: number;
    anchorX: number;
  }

  interface SkipCandidate {
    raw: RawEdge;
    side: 'left' | 'right';
    anchorX: number;
  }

  const computeDirectCubic = (raw: RawEdge) => {
    const startX =
      raw.from.x +
      raw.from.width / 2 +
      spreadPortOffset(raw.outPortIndex, raw.outPortTotal, raw.from.width * 0.55);
    const startY = raw.from.y + raw.from.height;
    const endX =
      raw.to.x +
      raw.to.width / 2 +
      spreadPortOffset(raw.inPortIndex, raw.inPortTotal, raw.to.width * 0.55);
    const endY = raw.to.y;

    const dy = Math.max(32, Math.abs(endY - startY) * 0.5);
    return {
      startX,
      startY,
      cx1: startX,
      cy1: startY + dy,
      cx2: endX,
      cy2: endY - dy,
      endX,
      endY,
    };
  };

  const skipCandidates: SkipCandidate[] = [];
  for (const raw of rawEdges) {
    if (raw.to.waveIndex - raw.from.waveIndex <= 1) continue;

    const direct = computeDirectCubic(raw);
    const curveMinX = Math.min(direct.startX, direct.endX);
    const curveMaxX = Math.max(direct.startX, direct.endX);

    let collides = false;
    let interMinX = Number.POSITIVE_INFINITY;
    let interMaxRight = Number.NEGATIVE_INFINITY;
    let hasIntermediateNodes = false;

    for (let w = raw.from.waveIndex + 1; w < raw.to.waveIndex; w += 1) {
      const waveNodes = nodesByWave[w];
      if (!waveNodes || waveNodes.length === 0) continue;
      hasIntermediateNodes = true;
      const wMin = waveMinX[w]!;
      const wMax = waveMaxRight[w]!;
      if (wMin < interMinX) interMinX = wMin;
      if (wMax > interMaxRight) interMaxRight = wMax;
      if (collides) continue;
      if (curveMaxX < wMin - OBSTACLE_CLEARANCE || curveMinX > wMax + OBSTACLE_CLEARANCE) {
        continue;
      }
      for (const n of waveNodes) {
        if (n.x - OBSTACLE_CLEARANCE > curveMaxX) break;
        if (n.x + n.width + OBSTACLE_CLEARANCE < curveMinX) continue;
        if (
          cubicIntersectsNode(
            direct.startX,
            direct.startY,
            direct.cx1,
            direct.cy1,
            direct.cx2,
            direct.cy2,
            direct.endX,
            direct.endY,
            n,
            OBSTACLE_CLEARANCE,
          )
        ) {
          collides = true;
          break;
        }
      }
    }

    if (!hasIntermediateNodes || !collides) continue;

    const fromCenterX = raw.from.x + raw.from.width / 2;
    const toCenterX = raw.to.x + raw.to.width / 2;
    const leftCost = fromCenterX - interMinX + (toCenterX - interMinX);
    const rightCost = interMaxRight - fromCenterX + (interMaxRight - toCenterX);
    const side: 'left' | 'right' = leftCost <= rightCost ? 'left' : 'right';
    const anchorX =
      side === 'left'
        ? Math.min(interMinX, raw.from.x, raw.to.x)
        : Math.max(interMaxRight, raw.from.x + raw.from.width, raw.to.x + raw.to.width);

    skipCandidates.push({ raw, side, anchorX });
  }

  const compareSkipCandidates = (a: SkipCandidate, b: SkipCandidate): number =>
    a.raw.from.waveIndex - b.raw.from.waveIndex ||
    a.raw.to.waveIndex - b.raw.to.waveIndex ||
    a.raw.id.localeCompare(b.raw.id);

  const leftCandidates = skipCandidates
    .filter((c) => c.side === 'left')
    .sort(compareSkipCandidates);
  const rightCandidates = skipCandidates
    .filter((c) => c.side === 'right')
    .sort(compareSkipCandidates);

  let leftShift = 0;
  if (leftCandidates.length > 0) {
    const minUnshiftedLeftLaneX = Math.min(
      ...leftCandidates.map((c, idx) => c.anchorX - SKIP_LANE_CLEARANCE - idx * SKIP_LANE_SPACING),
    );
    if (minUnshiftedLeftLaneX < SKIP_LANE_LEFT_MIN_X) {
      leftShift = Math.ceil(SKIP_LANE_LEFT_MIN_X - minUnshiftedLeftLaneX);
    }
  }

  if (leftShift > 0) {
    for (const node of nodes) {
      node.x += leftShift;
    }
    width += leftShift;
  }

  const skipAssignments = new Map<string, SkipLaneAssignment>();
  leftCandidates.forEach((c, idx) => {
    const shiftedAnchorX = c.anchorX + leftShift;
    skipAssignments.set(c.raw.id, {
      side: 'left',
      laneIndex: idx,
      sideTotal: leftCandidates.length,
      laneX: shiftedAnchorX - SKIP_LANE_CLEARANCE - idx * SKIP_LANE_SPACING,
      anchorX: shiftedAnchorX,
    });
  });

  rightCandidates.forEach((c, idx) => {
    const shiftedAnchorX = c.anchorX + leftShift;
    const laneX = shiftedAnchorX + SKIP_LANE_CLEARANCE + idx * SKIP_LANE_SPACING;
    skipAssignments.set(c.raw.id, {
      side: 'right',
      laneIndex: idx,
      sideTotal: rightCandidates.length,
      laneX,
      anchorX: shiftedAnchorX,
    });
  });

  if (rightCandidates.length > 0) {
    const maxRightLaneX = Math.max(
      ...rightCandidates.map((c) => skipAssignments.get(c.raw.id)!.laneX),
    );
    if (maxRightLaneX + PADDING_X > width) {
      width = Math.ceil(maxRightLaneX + PADDING_X);
    }
  }

  // Track side-port counts per (node, side) so multiple skip-wave edges exiting/entering the
  // same side of a card do not overlap at the node boundary.
  const sideOutByNode = new Map<string, string[]>();
  const sideInByNode = new Map<string, string[]>();
  for (const candidate of [...leftCandidates, ...rightCandidates]) {
    const { raw, side } = candidate;
    const outKey = `${raw.from.id}:${side}`;
    const inKey = `${raw.to.id}:${side}`;
    const outs = sideOutByNode.get(outKey);
    if (outs) {
      outs.push(raw.id);
    } else {
      sideOutByNode.set(outKey, [raw.id]);
    }
    const ins = sideInByNode.get(inKey);
    if (ins) {
      ins.push(raw.id);
    } else {
      sideInByNode.set(inKey, [raw.id]);
    }
  }

  const hasSiblingOnSide = (node: DagLayoutNode, side: 'left' | 'right'): boolean => {
    const waveNodes = nodesByWave[node.waveIndex];
    if (!waveNodes) return false;
    return side === 'left' ? node.orderInWave > 0 : node.orderInWave < waveNodes.length - 1;
  };

  // Count parallel direct edges between the same (from, to) pair so their labels stagger vertically.
  const pairTotals = new Map<string, number>();
  const pairIndexes = new Map<string, number>();
  for (const r of rawEdges) {
    if (skipAssignments.has(r.id)) continue;
    const key = `${r.from.id}->${r.to.id}`;
    pairTotals.set(key, (pairTotals.get(key) ?? 0) + 1);
  }

  const edges: DagLayoutEdge[] = rawEdges.map((raw) => {
    const { id, edge, from, to } = raw;
    const skip = skipAssignments.get(id);

    if (skip) {
      const { side, laneIndex, sideTotal, laneX } = skip;
      const fromHasSibling = hasSiblingOnSide(from, side);
      const toHasSibling = hasSiblingOnSide(to, side);
      const direct = computeDirectCubic(raw);

      const sideOutList = sideOutByNode.get(`${from.id}:${side}`) ?? [id];
      const sideInList = sideInByNode.get(`${to.id}:${side}`) ?? [id];
      const sideOutOffset = spreadPortOffset(
        Math.max(0, sideOutList.indexOf(id)),
        sideOutList.length,
        from.height * 0.45,
      );
      const sideInOffset = spreadPortOffset(
        Math.max(0, sideInList.indexOf(id)),
        sideInList.length,
        to.height * 0.45,
      );

      let laneTopY: number;
      let topPath: string;
      if (!fromHasSibling) {
        const startX = side === 'left' ? from.x : from.x + from.width;
        const startY = from.y + from.height / 2 + sideOutOffset;
        laneTopY = from.y + from.height + Math.min(28, WAVE_GAP_Y * 0.35);
        topPath = `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${laneX.toFixed(1)} ${startY.toFixed(1)}, ${laneX.toFixed(1)} ${startY.toFixed(1)}, ${laneX.toFixed(1)} ${laneTopY.toFixed(1)}`;
      } else {
        const startX = direct.startX;
        const startY = direct.startY;
        const channelOffset = Math.min(WAVE_GAP_Y - 22, 20 + (laneIndex % 3) * 10);
        const topChannelY = startY + channelOffset;
        const sign = laneX < startX ? -1 : 1;
        const r = Math.min(14, Math.abs(laneX - startX) / 2, channelOffset - 4);
        laneTopY = topChannelY + r;
        topPath = `M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${startX.toFixed(1)} ${topChannelY.toFixed(1)}, ${(startX + sign * r).toFixed(1)} ${topChannelY.toFixed(1)} L ${(laneX - sign * r).toFixed(1)} ${topChannelY.toFixed(1)} Q ${laneX.toFixed(1)} ${topChannelY.toFixed(1)}, ${laneX.toFixed(1)} ${laneTopY.toFixed(1)}`;
      }

      let laneBottomY: number;
      let bottomPath: string;
      if (!toHasSibling) {
        const endX = side === 'left' ? to.x : to.x + to.width;
        const endY = to.y + to.height / 2 + sideInOffset;
        laneBottomY = to.y - Math.min(28, WAVE_GAP_Y * 0.35);
        bottomPath = `L ${laneX.toFixed(1)} ${laneBottomY.toFixed(1)} C ${laneX.toFixed(1)} ${endY.toFixed(1)}, ${laneX.toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;
      } else {
        const endX = direct.endX;
        const endY = direct.endY;
        const channelOffset = Math.min(WAVE_GAP_Y - 22, 20 + (laneIndex % 3) * 10);
        const bottomChannelY = endY - channelOffset;
        const sign = endX > laneX ? 1 : -1;
        const r = Math.min(14, Math.abs(endX - laneX) / 2, channelOffset - 4);
        laneBottomY = bottomChannelY - r;
        bottomPath = `L ${laneX.toFixed(1)} ${laneBottomY.toFixed(1)} Q ${laneX.toFixed(1)} ${bottomChannelY.toFixed(1)}, ${(laneX + sign * r).toFixed(1)} ${bottomChannelY.toFixed(1)} L ${(endX - sign * r).toFixed(1)} ${bottomChannelY.toFixed(1)} Q ${endX.toFixed(1)} ${bottomChannelY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`;
      }

      const midY = (laneTopY + laneBottomY) / 2;
      const laneStaggerY = sideTotal > 1 ? Math.round((laneIndex - (sideTotal - 1) / 2) * 28) : 0;
      const clampedLabelY = Math.round(
        Math.min(laneBottomY - 12, Math.max(laneTopY + 12, midY + laneStaggerY)),
      );

      return {
        id,
        edge,
        fromId: from.id,
        toId: to.id,
        path: `${topPath} ${bottomPath}`,
        labelX: Math.round(laneX),
        labelY: clampedLabelY,
        columnLabel: formatEdgeColumnLabel(edge),
      };
    }

    const { startX, startY, cx1, cy1, cx2, cy2, endX, endY } = computeDirectCubic(raw);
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
  });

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
    height = 350;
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
