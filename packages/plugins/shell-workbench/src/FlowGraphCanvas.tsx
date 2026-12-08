import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  formatBytesPerSec,
  type DataKind,
  type FlowNodeState,
  type PluginContext,
  type PortSpec,
} from '@workbench/sdk';
import { StableSelect, useI18n, useSdkSignal } from '@workbench/ui-solid';
import {
  clampZoom,
  computeAllFlowEdgeRoutes,
  computeAllNodePortLayouts,
  computeAutoLayoutPositions,
  computeFitTransform,
  FLOW_NODE_WIDTH,
  zoomAroundPoint,
  type NodeBox,
  type PortVisualSide,
  type ViewportTransform,
} from './flow-viewport.js';

const NODE_WIDTH = FLOW_NODE_WIDTH;

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface ActiveWire {
  nodeId: string;
  portId: string;
  dir: 'in' | 'out';
  side: PortVisualSide;
  kinds: readonly DataKind[];
  startX: number;
  startY: number;
  currX: number;
  currY: number;
  dragging: boolean;
}

export function FlowGraphCanvas(props: { ctx: PluginContext }) {
  const graph = useSdkSignal(props.ctx.flow.graph);
  const defs = useSdkSignal(props.ctx.flow.nodeDefinitions);
  const rawTelemetry = useSdkSignal(props.ctx.telemetry.snapshot);
  const activeViewId = useSdkSignal(props.ctx.ui.activeViewId);
  const widgets = useSdkSignal(props.ctx.ui.widgets);
  const tabs = useSdkSignal(props.ctx.ui.tabs);
  const { tx, tOr, label } = useI18n(props.ctx);

  // Stop telemetry-driven SVG edge re-renders completely while Topology view is hidden
  const isFlowVisible = () => activeViewId() === 'view.flow';
  const telemetry = createMemo(() => (isFlowVisible() ? rawTelemetry() : null));

  let stageEl: HTMLDivElement | undefined;

  const [pendingFrom, setPendingFrom] = createSignal<{ nodeId: string; portId: string; dir: 'in' | 'out'; kinds: readonly DataKind[] } | null>(null);
  const [dragWire, setDragWire] = createSignal<ActiveWire | null>(null);
  const [selectedAddType, setSelectedAddType] = createSignal('codec.binary-frame');
  const [camera, setCamera] = createSignal<ViewportTransform>({ panX: 0, panY: 0, zoom: 1 });
  const [animateCamera, setAnimateCamera] = createSignal(false);
  const [isPanning, setIsPanning] = createSignal(false);

  let animTimer: ReturnType<typeof setTimeout> | null = null;
  let hasAutoFitted = false;

  const applyCamera = (next: ViewportTransform, animate = false) => {
    if (animTimer) {
      clearTimeout(animTimer);
      animTimer = null;
    }
    if (animate) {
      setAnimateCamera(true);
      animTimer = setTimeout(() => {
        setAnimateCamera(false);
        animTimer = null;
      }, 240);
    } else {
      setAnimateCamera(false);
    }
    setCamera(next);
  };

  onCleanup(() => {
    if (animTimer) clearTimeout(animTimer);
  });

  const nodeMap = createMemo(() => {
    const map = new Map<string, FlowNodeState>();
    for (const n of graph().nodes) map.set(n.id, n);
    return map;
  });

  const widgetByNodeId = createMemo(() => {
    const map = new Map<string, { widgetId: string; tabId: string }>();
    for (const w of widgets()) map.set(w.nodeId, { widgetId: w.id, tabId: w.tabId });
    return map;
  });

  const tabOptions = createMemo(() => tabs().map((tab) => ({ value: tab.id, label: label(tab.title) })));

  const nodeIds = createMemo(() => graph().nodes.map((n) => n.id), [], { equals: sameStringArray });
  const edgeIds = createMemo(() => graph().edges.map((e) => e.id), [], { equals: sameStringArray });

  const getDef = (type: string) => defs().find((d) => d.type === type);

  const portLayouts = createMemo(() =>
    computeAllNodePortLayouts(graph().nodes, graph().edges, (n) => getDef(n.type)?.ports ?? []),
  );

  const estimateNodeHeight = (node: FlowNodeState): number => {
    const layout = portLayouts().get(node.id);
    const portRows = layout
      ? Math.max(1, layout.left.length, layout.right.length)
      : Math.max(1, (getDef(node.type)?.ports ?? []).length);
    const hasWidgetTab = widgetByNodeId().has(node.id);
    return 35 + 12 + portRows * 24 + (hasWidgetTab ? 34 : 0) + 25;
  };

  const measureNodeHeight = (nodeId: string): number => {
    const el = stageEl?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`);
    if (el && el.offsetHeight > 0) return el.offsetHeight;
    const node = nodeMap().get(nodeId);
    return node ? estimateNodeHeight(node) : 140;
  };

  const getPortAnchor = (node: FlowNodeState, portId: string, dir: 'in' | 'out') => {
    const entry = portLayouts().get(node.id)?.byId.get(portId);
    const side: PortVisualSide = entry?.side ?? (dir === 'in' ? 'left' : 'right');
    const idx = entry?.index ?? 0;
    return {
      x: side === 'left' ? node.x : node.x + NODE_WIDTH,
      y: node.y + 49 + idx * 24,
      side,
    };
  };

  const edgeRoutes = createMemo(() =>
    computeAllFlowEdgeRoutes(graph().edges, (nodeId, portId, dir) => {
      const n = nodeMap().get(nodeId);
      return n ? getPortAnchor(n, portId, dir) : null;
    }),
  );

  const fitView = (animate = true) => {
    if (!stageEl || stageEl.clientWidth <= 0 || stageEl.clientHeight <= 0) return;
    const boxes: NodeBox[] = graph().nodes.map((n) => {
      const el = stageEl?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(n.id)}"]`);
      return {
        id: n.id,
        x: n.x,
        y: n.y,
        width: el?.offsetWidth || NODE_WIDTH,
        height: (el && el.offsetHeight > 0 ? el.offsetHeight : estimateNodeHeight(n)),
      };
    });
    // Include routed edge curve extents so arched return wires never clip at viewport edges
    for (const r of edgeRoutes().values()) {
      boxes.push({
        x: r.bounds.minX,
        y: r.bounds.minY,
        width: Math.max(1, r.bounds.maxX - r.bounds.minX),
        height: Math.max(1, r.bounds.maxY - r.bounds.minY),
      });
    }
    const next = computeFitTransform(
      boxes,
      { width: stageEl.clientWidth, height: stageEl.clientHeight },
      { padding: 36, maxFitZoom: 1 },
    );
    applyCamera(next, animate);
  };

  const zoomBy = (factor: number) => {
    if (!stageEl) return;
    const focal = { x: stageEl.clientWidth / 2, y: stageEl.clientHeight / 2 };
    const cur = camera();
    applyCamera(zoomAroundPoint(cur, clampZoom(cur.zoom * factor), focal), true);
  };

  const resetZoom100 = () => {
    if (!stageEl) return;
    const focal = { x: stageEl.clientWidth / 2, y: stageEl.clientHeight / 2 };
    applyCamera(zoomAroundPoint(camera(), 1, focal), true);
  };

  const autoLayoutAndFit = () => {
    const current = graph();
    if (current.nodes.length === 0) return;
    const positions = computeAutoLayoutPositions(
      current.nodes,
      current.edges,
      (n) => getDef(n.type)?.category,
      (n) => measureNodeHeight(n.id),
    );
    for (const [id, pos] of positions) {
      props.ctx.flow.updateNodePosition(id, pos.x, pos.y);
    }
    requestAnimationFrame(() => fitView(true));
    props.ctx.ui.showToast(tx('已自动整理拓扑布局并适应画布', 'Auto-arranged topology layout and fit canvas'));
  };

  // Auto-fit once when entering the Topology view (waiting until restored nodes exist)
  createEffect(() => {
    if (!isFlowVisible()) return;
    const count = nodeIds().length;
    if (hasAutoFitted || count === 0) return;
    requestAnimationFrame(() => {
      if (!hasAutoFitted && stageEl && stageEl.clientWidth > 0 && stageEl.clientHeight > 0 && graph().nodes.length > 0) {
        hasAutoFitted = true;
        fitView(false);
      }
    });
  });

  // Keyboard shortcuts while Topology view is active: F = Fit, 0 = 100%, +/- = Zoom
  createEffect(() => {
    if (!isFlowVisible()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        fitView(true);
      } else if (e.key === '0') {
        e.preventDefault();
        resetZoom100();
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        zoomBy(1.2);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomBy(1 / 1.2);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  const addableOptions = createMemo(() =>
    defs()
      .filter((d) => d.category !== 'widget')
      .map((d) => ({ value: d.type, label: `[${d.category}] ${tOr(`nodeDef.${d.type}`, label(d.title))}` })),
  );

  const makePreviewCurve = (startX: number, startY: number, currX: number, currY: number, side: PortVisualSide) => {
    const exitDir = side === 'right' ? 1 : -1;
    const dx = Math.max(52, Math.abs(currX - startX) * 0.44);
    const enterDir = currX >= startX ? -1 : 1;
    return `M ${startX} ${startY} C ${startX + exitDir * dx} ${startY}, ${currX + enterDir * dx} ${currY}, ${currX} ${currY}`;
  };

  const activeSource = () => {
    const wire = dragWire();
    if (wire?.dragging) return { nodeId: wire.nodeId, portId: wire.portId, dir: wire.dir, kinds: wire.kinds };
    return pendingFrom();
  };

  const isPortCompatibleTarget = (nodeId: string, port: PortSpec): boolean => {
    const src = activeSource();
    if (!src) return false;
    if (src.nodeId === nodeId) return false;
    if (src.dir === port.direction) return false;
    return port.kinds.some((k) => src.kinds.includes(k));
  };

  const connectPair = (
    a: { nodeId: string; portId: string; dir: 'in' | 'out' },
    b: { nodeId: string; portId: string; dir: 'in' | 'out' },
    viaDrag: boolean,
  ) => {
    if (a.nodeId === b.nodeId || a.dir === b.dir) return false;
    const outEnd = a.dir === 'out' ? a : b;
    const inEnd = a.dir === 'in' ? a : b;
    const defaultPolicy =
      outEnd.portId === 'ack' || inEnd.portId === 'tx' || inEnd.portId === 'control'
        ? 'bounded-fifo'
        : 'ring-overwrite';
    props.ctx.flow.connect({
      fromNodeId: outEnd.nodeId,
      fromPort: outEnd.portId,
      toNodeId: inEnd.nodeId,
      toPort: inEnd.portId,
      policy: defaultPolicy,
    });
    props.ctx.ui.showToast(
      viaDrag ? tx('已拖拽建立数据连线', 'Connected ports via drag') : tx('已建立数据连线', 'Connected ports'),
    );
    return true;
  };

  const clientToCanvas = (clientX: number, clientY: number) => {
    const rect = stageEl?.getBoundingClientRect();
    if (!rect) return { x: clientX, y: clientY };
    const cam = camera();
    return {
      x: (clientX - rect.left - cam.panX) / cam.zoom,
      y: (clientY - rect.top - cam.panY) / cam.zoom,
    };
  };

  let panOrigin: { pointerId: number; startX: number; startY: number; origPanX: number; origPanY: number } | null = null;
  let pendingPan: { panX: number; panY: number } | null = null;
  let rafPan = false;

  const onStagePointerDown = (e: PointerEvent) => {
    const target = e.target as HTMLElement | null;
    const isMiddle = e.button === 1;
    if (!isMiddle) {
      if (e.button !== 0) return;
      if (target?.closest('.wb-flow-node, .wb-flow-edge, .wb-flow-hud, button, select, input')) return;
    }
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const cam = camera();
    panOrigin = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origPanX: cam.panX,
      origPanY: cam.panY,
    };
    setAnimateCamera(false);
    setIsPanning(true);
  };

  const onStagePointerMove = (e: PointerEvent) => {
    if (!panOrigin || e.pointerId !== panOrigin.pointerId) return;
    pendingPan = {
      panX: Math.round(panOrigin.origPanX + (e.clientX - panOrigin.startX)),
      panY: Math.round(panOrigin.origPanY + (e.clientY - panOrigin.startY)),
    };
    if (!rafPan) {
      rafPan = true;
      requestAnimationFrame(() => {
        rafPan = false;
        if (pendingPan) {
          const next = pendingPan;
          pendingPan = null;
          setCamera((prev) => ({ ...prev, panX: next.panX, panY: next.panY }));
        }
      });
    }
  };

  const onStagePointerUp = (e: PointerEvent) => {
    if (panOrigin && e.pointerId === panOrigin.pointerId) {
      try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      if (pendingPan) {
        const next = pendingPan;
        pendingPan = null;
        setCamera((prev) => ({ ...prev, panX: next.panX, panY: next.panY }));
      }
      panOrigin = null;
      setIsPanning(false);
    }
  };

  const onStageWheel = (e: WheelEvent) => {
    if (!stageEl) return;
    e.preventDefault();
    const rect = stageEl.getBoundingClientRect();
    const clampedDelta = Math.max(-180, Math.min(180, e.deltaY));
    const factor = Math.exp(-clampedDelta * 0.0014);
    const cur = camera();
    const nextZoom = clampZoom(cur.zoom * factor);
    applyCamera(
      zoomAroundPoint(cur, nextZoom, { x: e.clientX - rect.left, y: e.clientY - rect.top }),
      false,
    );
  };

  const onStageDblClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('.wb-flow-node, .wb-flow-edge, .wb-flow-hud, button, select, input')) return;
    fitView(true);
  };

  /**
   * Unified Port Pointer Handler:
   * - Drag (> 6px) from any output/input port draws a live preview wire and connects on drop over a compatible port.
   * - Short click (< 6px) keeps classic two-click port connection working smoothly.
   */
  const onPortPointerDown = (e: PointerEvent, nodeId: string, port: PortSpec) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();

    const node = nodeMap().get(nodeId);
    if (!node) return;
    const anchor = getPortAnchor(node, port.id, port.direction);
    const downClientX = e.clientX;
    const downClientY = e.clientY;
    let movedEnough = false;

    setDragWire({
      nodeId,
      portId: port.id,
      dir: port.direction,
      side: anchor.side,
      kinds: port.kinds,
      startX: anchor.x,
      startY: anchor.y,
      currX: anchor.x,
      currY: anchor.y,
      dragging: false,
    });

    const onMove = (ev: PointerEvent) => {
      const dist = Math.hypot(ev.clientX - downClientX, ev.clientY - downClientY);
      if (dist >= 6) movedEnough = true;
      if (!movedEnough) return;
      const pt = clientToCanvas(ev.clientX, ev.clientY);
      setDragWire((prev) => (prev ? { ...prev, currX: pt.x, currY: pt.y, dragging: true } : null));
    };

    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);

      const finalWire = dragWire();
      setDragWire(null);

      if (movedEnough && finalWire) {
        const hitEl = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-port-node]');
        if (hitEl) {
          const hitNodeId = hitEl.dataset.portNode!;
          const hitPortId = hitEl.dataset.portId!;
          const hitDir = hitEl.dataset.portDir as 'in' | 'out';
          connectPair(
            { nodeId: finalWire.nodeId, portId: finalWire.portId, dir: finalWire.dir },
            { nodeId: hitNodeId, portId: hitPortId, dir: hitDir },
            true,
          );
        }
        setPendingFrom(null);
        return;
      }

      // Short click fallback: classic click-source -> click-target connection
      const cur = pendingFrom();
      if (!cur) {
        setPendingFrom({ nodeId, portId: port.id, dir: port.direction, kinds: port.kinds });
      } else if (cur.nodeId === nodeId && cur.portId === port.id) {
        setPendingFrom(null);
      } else if (cur.dir !== port.direction && cur.nodeId !== nodeId) {
        connectPair(cur, { nodeId, portId: port.id, dir: port.direction }, false);
        setPendingFrom(null);
      } else {
        setPendingFrom({ nodeId, portId: port.id, dir: port.direction, kinds: port.kinds });
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const openNodeDocs = (nodeType: string) => {
    const owner = props.ctx.plugins.findOwnerPluginId('node', nodeType);
    if (owner) props.ctx.ui.openPluginDocs(owner);
  };

  const addSelectedNode = () => {
    const type = selectedAddType();
    if (!type) return;
    props.ctx.flow.addNode(type);
    const title = tOr(`nodeDef.${type}`, label(getDef(type)?.title ?? type));
    props.ctx.ui.showToast(tx(`已添加节点：${title}`, `Added node: ${title}`));
  };

  const previewPath = createMemo(() => {
    const w = dragWire();
    if (!w || !w.dragging) return null;
    return makePreviewCurve(w.startX, w.startY, w.currX, w.currY, w.side);
  });

  return (
    <div class="wb-flow-view">
      <div class="wb-flow-toolbar wb-panel">
        <span class="wb-flow-hint">
          <Show
            when={tx('zh', 'en') === 'en'}
            fallback={<>拖空白平移 · 滚轮缩放 · 按 <b>F</b> 或双击空白适应画布 · <b>拖端口拉线</b> · 点击连线删除</>}
          >
            <>Drag canvas to pan · Scroll to zoom · Press <b>F</b> or double-click to fit · <b>Drag port to wire</b> · Click wire to delete</>
          </Show>
        </span>
        <div class="wb-flow-legend" aria-label={tx('连线状态图例', 'Edge status legend')}>
          <span><i class="wb-legend-dot is-idle" />{tx('空闲', 'Idle')}</span>
          <span><i class="wb-legend-dot is-active" />{tx('正常流动', 'Active')}</span>
          <span><i class="wb-legend-dot is-hot" />{tx('高吞吐(>64KB/s)', 'High (>64KB/s)')}</span>
          <span><i class="wb-legend-dot is-drop" />{tx('丢包/环路', 'Drops / Cycle')}</span>
        </div>
        <div class="wb-spacer" />
        <Show when={pendingFrom()}>
          <span class="wb-badge is-ext">
            {tx('请选择高亮的目标端口…', 'Select a highlighted target port…')}
            <button type="button" class="wb-inline-x" onClick={() => setPendingFrom(null)}>×</button>
          </span>
        </Show>
        <StableSelect
          class="wb-mini-select"
          ariaLabel={tx('选择要添加的节点类型', 'Select node type to add')}
          value={selectedAddType()}
          options={addableOptions()}
          onChange={setSelectedAddType}
        />
        <button type="button" class="wb-btn-primary" onClick={addSelectedNode}>
          {tx('+ 添加节点', '+ Add Node')}
        </button>
      </div>

      <div
        ref={stageEl}
        class={`wb-flow-stage ${isPanning() ? 'is-panning' : ''}`}
        style={{
          'background-size': `${Math.max(10, 22 * camera().zoom)}px ${Math.max(10, 22 * camera().zoom)}px`,
          'background-position': `${camera().panX}px ${camera().panY}px`,
        }}
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={onStagePointerUp}
        onPointerCancel={onStagePointerUp}
        onWheel={onStageWheel}
        onDblClick={onStageDblClick}
      >
        <div
          class={`wb-flow-viewport ${animateCamera() ? 'is-animated' : ''}`}
          style={{
            transform: `translate3d(${camera().panX}px, ${camera().panY}px, 0) scale(${camera().zoom})`,
          }}
        >
          <svg class="wb-flow-svg" width="1" height="1">
            <defs>
              <marker id="wb-arrow-accent" viewBox="0 0 10 10" refX="11" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">
                <path d="M 1 2 L 8.5 5 L 1 8 L 3 5 Z" fill="var(--wb-accent)" />
              </marker>
              <marker id="wb-arrow-rev" viewBox="0 0 10 10" refX="11" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">
                <path d="M 1 2 L 8.5 5 L 1 8 L 3 5 Z" fill="var(--wb-tx)" />
              </marker>
              <marker id="wb-arrow-rx" viewBox="0 0 10 10" refX="11" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">
                <path d="M 1 2 L 8.5 5 L 1 8 L 3 5 Z" fill="var(--wb-rx)" />
              </marker>
              <marker id="wb-arrow-warn" viewBox="0 0 10 10" refX="11" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">
                <path d="M 1 2 L 8.5 5 L 1 8 L 3 5 Z" fill="var(--wb-warn)" />
              </marker>
              <marker id="wb-arrow-error" viewBox="0 0 10 10" refX="11" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto">
                <path d="M 1 2 L 8.5 5 L 1 8 L 3 5 Z" fill="var(--wb-error)" />
              </marker>
            </defs>
            <For each={edgeIds()}>
              {(edgeId) => {
                const geom = () => edgeRoutes().get(edgeId) ?? null;
                const metric = () => telemetry()?.edges[edgeId];
                const bps = () => metric()?.bytesPerSec ?? 0;
                const drops = () => metric()?.droppedCount ?? 0;
                const strokeColor = (isRev: boolean) => {
                  if (drops() > 0) return 'var(--wb-error)';
                  if (bps() > 64 * 1024) return 'var(--wb-warn)';
                  if (bps() > 0) return 'var(--wb-rx)';
                  return isRev ? 'var(--wb-tx)' : 'var(--wb-accent)';
                };
                const markerEnd = (isRev: boolean) => {
                  if (drops() > 0) return 'url(#wb-arrow-error)';
                  if (bps() > 64 * 1024) return 'url(#wb-arrow-warn)';
                  if (bps() > 0) return 'url(#wb-arrow-rx)';
                  return isRev ? 'url(#wb-arrow-rev)' : 'url(#wb-arrow-accent)';
                };
                const strokeWidth = () => {
                  if (bps() > 64 * 1024) return 3.4;
                  if (bps() > 1024) return 2.6;
                  return 1.9;
                };
                return (
                  <Show when={geom()}>
                    {(g) => (
                      <g
                        class={`wb-flow-edge ${g().isReverse ? 'is-reverse' : ''}`}
                        data-edge-id={edgeId}
                        data-edge-reverse={g().isReverse ? '1' : '0'}
                        onClick={() => {
                          props.ctx.flow.disconnect(edgeId);
                          props.ctx.ui.showToast(tx('已断开连线', 'Disconnected wire'));
                        }}
                      >
                        <path d={g().d} fill="none" stroke="transparent" stroke-width="14" />
                        <path
                          d={g().d}
                          fill="none"
                          stroke={strokeColor(g().isReverse)}
                          stroke-width={strokeWidth()}
                          stroke-opacity={g().isReverse && bps() === 0 && drops() === 0 ? 0.8 : 0.94}
                          marker-end={markerEnd(g().isReverse)}
                          class={bps() > 0 ? 'wb-edge-active' : ''}
                        />
                        <Show when={bps() > 0 || drops() > 0}>
                          <text x={g().midX} y={g().midY - 8} class="wb-edge-label" text-anchor="middle">
                            {formatBytesPerSec(bps())}{drops() > 0 ? ` · ${drops()} drop` : ''}
                          </text>
                        </Show>
                      </g>
                    )}
                  </Show>
                );
              }}
            </For>

            <Show when={previewPath()}>
              {(d) => (
                <path
                  d={d()}
                  fill="none"
                  class="wb-edge-preview"
                />
              )}
            </Show>
          </svg>

          <For each={nodeIds()}>
            {(nodeId) => {
              const node = () => nodeMap().get(nodeId);
              const statusSig = props.ctx.flow.getNodeStatus(nodeId);
              const nodeStatus = statusSig
                ? useSdkSignal(statusSig)
                : () => node()?.status ?? { state: 'idle' as const };
              const def = () => {
                const n = node();
                return n ? getDef(n.type) : undefined;
              };
              const widgetMeta = () => widgetByNodeId().get(nodeId);
              const leftPorts = createMemo(() => portLayouts().get(nodeId)?.left ?? []);
              const rightPorts = createMemo(() => portLayouts().get(nodeId)?.right ?? []);
              const nodeMetric = () => telemetry()?.nodes[nodeId];

              let dragOrigin: { pointerId: number; startX: number; startY: number; origX: number; origY: number } | null = null;
              let pendingPos: { x: number; y: number } | null = null;
              let rafMove = false;

              const onHeaderPointerDown = (e: PointerEvent) => {
                if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
                const n = node();
                if (!n) return;
                e.preventDefault();
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                dragOrigin = {
                  pointerId: e.pointerId,
                  startX: e.clientX,
                  startY: e.clientY,
                  origX: n.x,
                  origY: n.y,
                };
              };

              const onHeaderPointerMove = (e: PointerEvent) => {
                if (!dragOrigin || e.pointerId !== dragOrigin.pointerId) return;
                const scale = camera().zoom;
                pendingPos = {
                  x: Math.round(dragOrigin.origX + (e.clientX - dragOrigin.startX) / scale),
                  y: Math.round(dragOrigin.origY + (e.clientY - dragOrigin.startY) / scale),
                };
                if (!rafMove) {
                  rafMove = true;
                  requestAnimationFrame(() => {
                    rafMove = false;
                    if (pendingPos) {
                      props.ctx.flow.updateNodePosition(nodeId, pendingPos.x, pendingPos.y);
                      pendingPos = null;
                    }
                  });
                }
              };

              const onHeaderPointerUp = (e: PointerEvent) => {
                if (dragOrigin && e.pointerId === dragOrigin.pointerId) {
                  try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* ignore */ }
                  if (pendingPos) {
                    props.ctx.flow.updateNodePosition(nodeId, pendingPos.x, pendingPos.y);
                    pendingPos = null;
                  }
                  dragOrigin = null;
                }
              };

              return (
                <Show when={node()}>
                  {(n) => (
                    <div
                      class={`wb-flow-node cat-${def()?.category ?? 'processor'}`}
                      data-node-id={nodeId}
                      style={{ left: `${n().x}px`, top: `${n().y}px`, width: `${NODE_WIDTH}px` }}
                    >
                      <div
                        class="wb-flow-node-head"
                        onPointerDown={onHeaderPointerDown}
                        onPointerMove={onHeaderPointerMove}
                        onPointerUp={onHeaderPointerUp}
                        onPointerCancel={onHeaderPointerUp}
                      >
                        <span class={`wb-status-dot state-${nodeStatus().state}`} />
                        <strong class="wb-node-title" title={label(n().title)}>{label(n().title)}</strong>
                        <Show when={n().autoCreated}>
                          <span
                            class="wb-node-auto-badge"
                            title={tx(
                              '由控件快捷协议自动创建托管；失去所有下游引用后自动清理',
                              'Auto-managed helper node; automatically cleaned up when no downstream links remain',
                            )}
                          >
                            {tx('托管', 'Auto')}
                          </span>
                        </Show>
                        <Show when={def()?.mountConfigPanel}>
                          <button
                            type="button"
                            class="wb-node-cfg"
                            title={tx('配置该节点参数', 'Configure node settings')}
                            onClick={() => props.ctx.ui.openNodeConfig(nodeId)}
                          >
                            ⚙
                          </button>
                        </Show>
                        <button
                          type="button"
                          class="wb-node-help"
                          title={tx('查看该节点插件说明与端口格式', 'View node plugin docs & port specs')}
                          onClick={() => openNodeDocs(n().type)}
                        >
                          ?
                        </button>
                        <Show when={def()?.category !== 'widget'}>
                          <button
                            type="button"
                            class="wb-node-del"
                            title={tx('移除节点', 'Remove node')}
                            onClick={() => void props.ctx.flow.removeNodeAsync(nodeId)}
                          >
                            ×
                          </button>
                        </Show>
                      </div>

                      <div class="wb-flow-ports">
                        <div class="wb-port-col left">
                          <For each={leftPorts()}>
                            {(p) => {
                              const isSelected = () =>
                                activeSource()?.nodeId === nodeId && activeSource()?.portId === p.id;
                              const compatClass = () => {
                                if (!activeSource() || isSelected()) return '';
                                return isPortCompatibleTarget(nodeId, p) ? 'is-accepting' : 'is-incompatible';
                              };
                              const pLabel = () => tOr(`port.${n().type}.${p.id}`, p.label);
                              const pDesc = () => (p.description ? tOr(`portDesc.${n().type}.${p.id}`, p.description) : '');
                              return (
                                <button
                                  type="button"
                                  data-port-node={nodeId}
                                  data-port-id={p.id}
                                  data-port-dir={p.direction}
                                  data-port-side="left"
                                  class={`wb-port-btn ${p.direction} ${isSelected() ? 'is-selected' : ''} ${compatClass()}`}
                                  onPointerDown={(e) => onPortPointerDown(e, nodeId, p)}
                                  title={`${p.direction === 'in' ? tx('输入端口(可拖拽连线)', 'Input port (drag to wire)') : tx('输出端口(可拖拽连线)', 'Output port (drag to wire)')}: ${pLabel()} [${p.kinds.join(' / ')}]${pDesc() ? ` — ${pDesc()}` : ''}`}
                                >
                                  <span class={`wb-port-dot dir-${p.direction}`} />
                                  <span>{pLabel()}</span>
                                </button>
                              );
                            }}
                          </For>
                        </div>
                        <div class="wb-port-col right">
                          <For each={rightPorts()}>
                            {(p) => {
                              const isSelected = () =>
                                activeSource()?.nodeId === nodeId && activeSource()?.portId === p.id;
                              const compatClass = () => {
                                if (!activeSource() || isSelected()) return '';
                                return isPortCompatibleTarget(nodeId, p) ? 'is-accepting' : 'is-incompatible';
                              };
                              const pLabel = () => tOr(`port.${n().type}.${p.id}`, p.label);
                              const pDesc = () => (p.description ? tOr(`portDesc.${n().type}.${p.id}`, p.description) : '');
                              return (
                                <button
                                  type="button"
                                  data-port-node={nodeId}
                                  data-port-id={p.id}
                                  data-port-dir={p.direction}
                                  data-port-side="right"
                                  class={`wb-port-btn ${p.direction} ${isSelected() ? 'is-selected' : ''} ${compatClass()}`}
                                  onPointerDown={(e) => onPortPointerDown(e, nodeId, p)}
                                  title={`${p.direction === 'in' ? tx('输入端口(可拖拽连线)', 'Input port (drag to wire)') : tx('输出端口(可拖拽连线)', 'Output port (drag to wire)')}: ${pLabel()} [${p.kinds.join(' / ')}]${pDesc() ? ` — ${pDesc()}` : ''}`}
                                >
                                  <span>{pLabel()}</span>
                                  <span class={`wb-port-dot dir-${p.direction}`} />
                                </button>
                              );
                            }}
                          </For>
                        </div>
                      </div>

                      <Show when={widgetMeta()}>
                        {(meta) => (
                          <div class="wb-flow-node-tab">
                            <span>{tx('所在页签', 'Tab')}</span>
                            <StableSelect
                              class="wb-node-tab-select"
                              ariaLabel={tx(`选择 ${label(n().title)} 所在画布页签`, `Select tab for ${label(n().title)}`)}
                              value={meta().tabId}
                              options={tabOptions()}
                              onChange={(nextTabId) => {
                                props.ctx.ui.updateWidget(meta().widgetId, { tabId: nextTabId });
                                const tabName = label(tabs().find((t) => t.id === nextTabId)?.title ?? nextTabId);
                                props.ctx.ui.showToast(
                                  tx(`「${label(n().title)}」已移至页签「${tabName}」`, `Moved "${label(n().title)}" to tab "${tabName}"`),
                                );
                              }}
                            />
                          </div>
                        )}
                      </Show>

                      <div class="wb-flow-node-foot wb-mono">
                        <span>{nodeStatus().label ? label(nodeStatus().label) : n().type}</span>
                        <Show when={nodeMetric()}>
                          {(m) => <span>{formatBytesPerSec(m().rxBytesPerSec + m().txBytesPerSec)}</span>}
                        </Show>
                      </div>
                    </div>
                  )}
                </Show>
              );
            }}
          </For>
        </div>

        <div class="wb-flow-hud" role="toolbar" aria-label={tx('拓扑画布缩放与适应视图控制', 'Graph zoom and fit controls')}>
          <button
            type="button"
            class="wb-hud-btn"
            title={tx('缩小画布 (-)', 'Zoom out (-)')}
            aria-label={tx('缩小拓扑画布', 'Zoom out')}
            onClick={() => zoomBy(1 / 1.2)}
          >
            −
          </button>
          <button
            type="button"
            class="wb-hud-btn wb-hud-zoom wb-mono"
            title={tx('点击重置缩放为 100% (快捷键 0)', 'Reset zoom to 100% (shortcut 0)')}
            aria-label={tx('重置缩放为 100%', 'Reset zoom to 100%')}
            onClick={resetZoom100}
          >
            {Math.round(camera().zoom * 100)}%
          </button>
          <button
            type="button"
            class="wb-hud-btn"
            title={tx('放大画布 (+)', 'Zoom in (+)')}
            aria-label={tx('放大拓扑画布', 'Zoom in')}
            onClick={() => zoomBy(1.2)}
          >
            +
          </button>
          <span class="wb-hud-sep" aria-hidden="true" />
          <button
            type="button"
            class="wb-hud-btn wb-hud-accent"
            title={tx('一键缩放并居中适配全部节点（快捷键 F 或双击画布空白处）', 'Fit all nodes to canvas (shortcut F or double-click canvas)')}
            aria-label={tx('一键适应画布', 'Fit canvas')}
            onClick={() => fitView(true)}
          >
            {tx('⊡ 适应画布', '⊡ Fit')}
          </button>
          <button
            type="button"
            class="wb-hud-btn"
            title={tx('按数据流向自动分列整理全部节点并适应画布', 'Auto-arrange nodes by flow direction and fit canvas')}
            aria-label={tx('自动整理布局', 'Auto layout')}
            onClick={autoLayoutAndFit}
          >
            {tx('⊞ 自动整理', '⊞ Auto Layout')}
          </button>
        </div>
      </div>
    </div>
  );
}
