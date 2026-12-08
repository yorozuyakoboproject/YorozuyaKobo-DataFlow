import type { FlowEdge, FlowNodeState, NodeCategory, PortSpec } from '@workbench/sdk';

export const FLOW_MIN_ZOOM = 0.35;
export const FLOW_MAX_ZOOM = 1.8;
export const FLOW_NODE_WIDTH = 240;

export type PortVisualSide = 'left' | 'right';

export interface NodeBox {
  id?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NodePortLayout {
  left: PortSpec[];
  right: PortSpec[];
  byId: Map<string, { side: PortVisualSide; index: number }>;
}

export interface EdgeRouteResult {
  d: string;
  midX: number;
  midY: number;
  isReverse: boolean;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface ViewportTransform {
  panX: number;
  panY: number;
  zoom: number;
}

export function clampZoom(zoom: number, min = FLOW_MIN_ZOOM, max = FLOW_MAX_ZOOM): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.max(min, Math.min(max, zoom));
}

/**
 * Compute pan/zoom transform that fits all node bounding boxes cleanly centered
 * inside a viewport with breathing-room padding.
 */
export function computeFitTransform(
  boxes: readonly NodeBox[],
  viewport: { width: number; height: number },
  options?: { padding?: number; minZoom?: number; maxFitZoom?: number },
): ViewportTransform {
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const padding = options?.padding ?? 36;
  const minZoom = options?.minZoom ?? FLOW_MIN_ZOOM;
  const maxFitZoom = options?.maxFitZoom ?? 1;

  if (boxes.length === 0) {
    return { panX: 0, panY: 0, zoom: 1 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const b of boxes) {
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.width > maxX) maxX = b.x + b.width;
    if (b.y + b.height > maxY) maxY = b.y + b.height;
  }

  const contentW = Math.max(1, maxX - minX);
  const contentH = Math.max(1, maxY - minY);
  const availW = Math.max(40, vw - padding * 2);
  const availH = Math.max(40, vh - padding * 2);

  const rawZoom = Math.min(availW / contentW, availH / contentH);
  const zoom = clampZoom(Math.min(rawZoom, maxFitZoom), minZoom, FLOW_MAX_ZOOM);

  const panX = Math.round((vw - contentW * zoom) / 2 - minX * zoom);
  const panY = Math.round((vh - contentH * zoom) / 2 - minY * zoom);

  return { panX, panY, zoom };
}

/**
 * Zoom around a focal screen point (relative to stage top-left) so the canvas
 * coordinate directly under the cursor stays visually anchored.
 */
export function zoomAroundPoint(
  current: ViewportTransform,
  nextZoom: number,
  focal: { x: number; y: number },
): ViewportTransform {
  const zoom = clampZoom(nextZoom);
  const worldX = (focal.x - current.panX) / current.zoom;
  const worldY = (focal.y - current.panY) / current.zoom;
  return {
    zoom,
    panX: Math.round(focal.x - worldX * zoom),
    panY: Math.round(focal.y - worldY * zoom),
  };
}

/**
 * Decide which visual side ('left' | 'right') each port sits on for every node.
 * - Unconnected ports use the intuitive default (`in` -> left, `out` -> right).
 * - Connected ports automatically face their connected peer node(s) so bidirectional
 *   pairs connect cleanly across the facing gap instead of looping behind cards!
 */
export function computeAllNodePortLayouts(
  nodes: readonly FlowNodeState[],
  edges: readonly FlowEdge[],
  getPorts: (node: FlowNodeState) => readonly PortSpec[],
): Map<string, NodePortLayout> {
  const centerX = new Map<string, number>();
  for (const n of nodes) {
    centerX.set(n.id, n.x + FLOW_NODE_WIDTH / 2);
  }

  const layouts = new Map<string, NodePortLayout>();

  for (const n of nodes) {
    const myCx = centerX.get(n.id) ?? 0;
    const ports = getPorts(n);
    const left: PortSpec[] = [];
    const right: PortSpec[] = [];

    for (const p of ports) {
      let peerSum = 0;
      let peerCount = 0;
      for (const e of edges) {
        if (p.direction === 'out' && e.fromNodeId === n.id && e.fromPort === p.id) {
          const cx = centerX.get(e.toNodeId);
          if (cx !== undefined) {
            peerSum += cx;
            peerCount += 1;
          }
        } else if (p.direction === 'in' && e.toNodeId === n.id && e.toPort === p.id) {
          const cx = centerX.get(e.fromNodeId);
          if (cx !== undefined) {
            peerSum += cx;
            peerCount += 1;
          }
        }
      }

      let side: PortVisualSide = p.direction === 'in' ? 'left' : 'right';
      if (peerCount > 0) {
        const avgPeerX = peerSum / peerCount;
        if (avgPeerX > myCx + 40) side = 'right';
        else if (avgPeerX < myCx - 40) side = 'left';
      }

      if (side === 'left') left.push(p);
      else right.push(p);
    }

    // Keep natural port order on each side: on the left put `in` ports first, on the right put `out` ports first
    left.sort((a, b) => (a.direction === b.direction ? 0 : a.direction === 'in' ? -1 : 1));
    right.sort((a, b) => (a.direction === b.direction ? 0 : a.direction === 'out' ? -1 : 1));

    const byId = new Map<string, { side: PortVisualSide; index: number }>();
    left.forEach((p, idx) => byId.set(p.id, { side: 'left', index: idx }));
    right.forEach((p, idx) => byId.set(p.id, { side: 'right', index: idx }));

    layouts.set(n.id, { left, right, byId });
  }

  return layouts;
}

function categoryColumn(category: NodeCategory | undefined): number {
  if (category === 'transport') return 0;
  if (category === 'codec' || category === 'processor') return 1;
  return 2;
}

/**
 * Arrange topology nodes into clean, non-overlapping left-to-right columns
 * (transport -> codec/processor -> widget/telemetry) ordered by upstream barycenter
 * to minimize crossing edges.
 */
export function computeAutoLayoutPositions(
  nodes: readonly FlowNodeState[],
  edges: readonly FlowEdge[],
  getCategory: (node: FlowNodeState) => NodeCategory | undefined,
  getHeight: (node: FlowNodeState) => number = () => 156,
  options?: { startX?: number; startY?: number; columnPitch?: number; rowGap?: number },
): Map<string, { x: number; y: number }> {
  const startX = options?.startX ?? 32;
  const startY = options?.startY ?? 32;
  const columnPitch = options?.columnPitch ?? FLOW_NODE_WIDTH + 112;
  const rowGap = options?.rowGap ?? 36;

  const columns: [FlowNodeState[], FlowNodeState[], FlowNodeState[]] = [[], [], []];
  for (const n of nodes) {
    columns[categoryColumn(getCategory(n))].push(n);
  }

  // Keep transport column stable by existing vertical order
  columns[0].sort((a, b) => a.y - b.y || a.x - b.x);

  const placedY = new Map<string, number>();
  const placedCol = new Map<string, number>();
  const result = new Map<string, { x: number; y: number }>();

  const placeColumn = (colIndex: number, list: FlowNodeState[]) => {
    const getAnchor = (id: string): { y: number | null; hasForward: boolean; maxUpCol: number } => {
      let fwdSum = 0;
      let fwdCount = 0;
      let maxUpCol = -1;
      let revSum = 0;
      let revCount = 0;
      for (const e of edges) {
        if (e.toNodeId === id && placedY.has(e.fromNodeId)) {
          fwdSum += placedY.get(e.fromNodeId)!;
          fwdCount += 1;
          const upCol = placedCol.get(e.fromNodeId) ?? 0;
          if (upCol > maxUpCol) maxUpCol = upCol;
        } else if (e.fromNodeId === id && placedY.has(e.toNodeId)) {
          revSum += placedY.get(e.toNodeId)!;
          revCount += 1;
        }
      }
      if (fwdCount > 0) return { y: fwdSum / fwdCount, hasForward: true, maxUpCol };
      if (revCount > 0) return { y: revSum / revCount, hasForward: false, maxUpCol: -1 };
      return { y: null, hasForward: false, maxUpCol: -1 };
    };

    if (colIndex > 0) {
      list.sort((a, b) => {
        const aa = getAnchor(a.id);
        const ab = getAnchor(b.id);
        if (aa.y !== null && ab.y !== null) {
          if (Math.abs(aa.y - ab.y) > 24) return aa.y - ab.y;
          if (aa.hasForward !== ab.hasForward) return aa.hasForward ? -1 : 1;
          if (aa.maxUpCol !== ab.maxUpCol) return ab.maxUpCol - aa.maxUpCol;
          if (aa.y !== ab.y) return aa.y - ab.y;
        } else if (aa.y !== null && ab.y === null) {
          return -1;
        } else if (aa.y === null && ab.y !== null) {
          return 1;
        }
        return a.y - b.y;
      });
    }

    let cursorY = startY;
    const x = startX + colIndex * columnPitch;
    for (const n of list) {
      const h = Math.max(96, getHeight(n));
      const anchor = colIndex > 0 ? getAnchor(n.id) : null;
      const y = anchor && anchor.y !== null ? Math.max(cursorY, Math.round(anchor.y - h / 2)) : cursorY;
      result.set(n.id, { x, y });
      placedY.set(n.id, y + h / 2);
      placedCol.set(n.id, colIndex);
      cursorY = y + h + rowGap;
    }
  };

  // Compact occupied column indices so empty middle column doesn't leave a giant gap
  const activeCols = columns.filter((col) => col.length > 0);
  activeCols.forEach((col, idx) => placeColumn(idx, col));

  return result;
}

/**
 * Compute a pure, single-segment cubic Bezier SVG curve between two facing ports.
 * - Left-to-right (`right` -> `left`) and right-to-left (`left` -> `right`) always flow directly
 *   across the gap as one continuous cubic Bezier (straight horizontal when aligned, smooth S-curve
 *   when vertically offset — zero artificial bowing or obstacle jumping; cards naturally layer above wires).
 */
export function computeFlowEdgeRoute(params: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fromSide?: PortVisualSide;
  toSide?: PortVisualSide;
}): EdgeRouteResult {
  const { x1, y1, x2, y2 } = params;
  const fromSide: PortVisualSide = params.fromSide ?? 'right';
  const toSide: PortVisualSide = params.toSide ?? 'left';
  const f = (n: number) => Math.round(n * 10) / 10;

  const exitDir = fromSide === 'right' ? 1 : -1;
  const enterDir = toSide === 'left' ? -1 : 1; // direction from target port outward into space
  const isFacingL2R = fromSide === 'right' && toSide === 'left' && x2 > x1 + 16;
  const isFacingR2L = fromSide === 'left' && toSide === 'right' && x1 > x2 + 16;
  const isReverse = x2 < x1 - 16;

  // 1) Direct facing connection: always a pure single-segment cubic Bezier (zero bowing/jumping)
  if (isFacingL2R || isFacingR2L) {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    const dx = Math.max(54, (maxX - minX) * 0.44);
    const d = `M ${f(x1)} ${f(y1)} C ${f(x1 + exitDir * dx)} ${f(y1)}, ${f(x2 + enterDir * dx)} ${f(y2)}, ${f(x2)} ${f(y2)}`;
    return {
      d,
      midX: (x1 + x2) / 2,
      midY: (y1 + y2) / 2,
      isReverse,
      bounds: {
        minX,
        maxX,
        minY: Math.min(y1, y2),
        maxY: Math.max(y1, y2),
      },
    };
  }

  // 2) Same-side vertical / stacked connection (both ports on the same left or right side)
  if (fromSide === toSide) {
    const flare = Math.min(110, Math.max(50, Math.abs(y2 - y1) * 0.28));
    const apexX = fromSide === 'right' ? Math.max(x1, x2) + flare : Math.min(x1, x2) - flare;
    const d = `M ${f(x1)} ${f(y1)} C ${f(apexX)} ${f(y1)}, ${f(apexX)} ${f(y2)}, ${f(x2)} ${f(y2)}`;
    return {
      d,
      midX: (x1 + x2) / 2 + exitDir * flare * 0.72,
      midY: (y1 + y2) / 2,
      isReverse,
      bounds: {
        minX: Math.min(x1, x2, apexX),
        maxX: Math.max(x1, x2, apexX),
        minY: Math.min(y1, y2),
        maxY: Math.max(y1, y2),
      },
    };
  }

  // 3) Rare non-facing overlap fallback (e.g. two dragged nodes temporarily overlapping)
  const dx = Math.max(54, Math.abs(x2 - x1) * 0.44);
  const d = `M ${f(x1)} ${f(y1)} C ${f(x1 + exitDir * dx)} ${f(y1)}, ${f(x2 + enterDir * dx)} ${f(y2)}, ${f(x2)} ${f(y2)}`;
  return {
    d,
    midX: (x1 + x2) / 2,
    midY: (y1 + y2) / 2,
    isReverse,
    bounds: {
      minX: Math.min(x1, x2) - dx * 0.35,
      maxX: Math.max(x1, x2) + dx * 0.35,
      minY: Math.min(y1, y2),
      maxY: Math.max(y1, y2),
    },
  };
}

/**
 * Route all edges in a graph with adaptive facing port sides.
 * Every edge is a single continuous Bezier curve with zero artificial bowing or obstacle jumps.
 */
export function computeAllFlowEdgeRoutes(
  edges: readonly FlowEdge[],
  getPortAnchor: (
    nodeId: string,
    portId: string,
    dir: 'in' | 'out',
  ) => { x: number; y: number; side: PortVisualSide } | null,
): Map<string, EdgeRouteResult> {
  const routes = new Map<string, EdgeRouteResult>();

  for (const edge of edges) {
    const p1 = getPortAnchor(edge.fromNodeId, edge.fromPort, 'out');
    const p2 = getPortAnchor(edge.toNodeId, edge.toPort, 'in');
    if (!p1 || !p2) continue;

    routes.set(
      edge.id,
      computeFlowEdgeRoute({
        x1: p1.x,
        y1: p1.y,
        x2: p2.x,
        y2: p2.y,
        fromSide: p1.side,
        toSide: p2.side,
      }),
    );
  }

  return routes;
}
