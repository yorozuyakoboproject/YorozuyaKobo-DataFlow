import { createMemo, For, onCleanup, onMount, Show } from 'solid-js';
import {
  isEnglishLang,
  localizeKnownText,
  type BackpressurePolicy,
  type DataKind,
  type FlowEdge,
  type FlowGraphSnapshot,
  type FlowNodeState,
  type NodeDefinition,
  type PluginContext,
  type PortSpec,
  type UiService,
} from '@workbench/sdk';
import { StableSelect, useI18n, useSdkSignal } from '@workbench/ui-solid';

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function kindsOverlap(a: readonly DataKind[], b: readonly DataKind[]): boolean {
  return a.some((k) => b.includes(k));
}

function isBytesToChannelsCodec(def: NodeDefinition | undefined): boolean {
  if (!def) return false;
  return (
    (def.category === 'codec' || def.category === 'processor') &&
    def.ports.some((p) => p.direction === 'in' && p.kinds.includes('bytes')) &&
    def.ports.some((p) => p.direction === 'out' && p.kinds.includes('channels'))
  );
}

function defaultPolicyFor(fromNode: FlowNodeState | undefined, fromPort: string, toPort: string): BackpressurePolicy {
  if (fromPort === 'ack' || toPort === 'tx' || toPort === 'control') return 'bounded-fifo';
  if (fromNode?.type === 'transport.mock' && fromPort === 'rx' && toPort === 'rx') return 'throttle';
  return 'ring-overwrite';
}

/**
 * Inspects a node's real-time connection counts & hover tooltip summary straight from the topology graph.
 */
export function summarizeNodeConnections(
  graph: FlowGraphSnapshot,
  nodeId: string,
  ui?: Pick<UiService, 't' | 'language'>,
): { inCount: number; outCount: number; total: number; tooltip: string } {
  const en = ui ? isEnglishLang(ui.language()) : false;
  const loc = (text: string) => (ui ? localizeKnownText(ui, text) : text);
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const inEdges = graph.edges.filter((e) => e.toNodeId === nodeId);
  const outEdges = graph.edges.filter((e) => e.fromNodeId === nodeId);
  const sep = en ? ', ' : '、';
  const inLabels = inEdges.map((e) => `${loc(nodeMap.get(e.fromNodeId)?.title ?? e.fromNodeId)}.${e.fromPort}`);
  const outLabels = outEdges.map((e) => `${loc(nodeMap.get(e.toNodeId)?.title ?? e.toNodeId)}.${e.toPort}`);

  const lines: string[] = [];
  if (inLabels.length > 0) lines.push(en ? `IN (${inLabels.length}): ${inLabels.join(sep)}` : `输入 (${inLabels.length}): ${inLabels.join(sep)}`);
  if (outLabels.length > 0) lines.push(en ? `OUT (${outLabels.length}): ${outLabels.join(sep)}` : `输出 (${outLabels.length}): ${outLabels.join(sep)}`);
  if (lines.length === 0) lines.push(en ? 'No ports connected' : '当前未连接任何端口');
  lines.push(en ? 'Click to manage port connections (live topology sync)' : '点击管理全部输入/输出端口连线（实时同步拓扑）');

  return {
    inCount: inEdges.length,
    outCount: outEdges.length,
    total: inEdges.length + outEdges.length,
    tooltip: lines.join('\n'),
  };
}

interface BridgedLinkInfo {
  codecNode: FlowNodeState;
  codecDef: NodeDefinition;
  outEdge: FlowEdge;
}

function findBridgedLink(
  graph: FlowGraphSnapshot,
  defMap: Map<string, NodeDefinition>,
  sourceNodeId: string,
  sourcePort: string,
  targetNodeId: string,
  targetPort: string,
): BridgedLinkInfo | null {
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  for (const outEdge of graph.edges) {
    if (outEdge.toNodeId !== targetNodeId || outEdge.toPort !== targetPort) continue;
    const codecNode = nodeMap.get(outEdge.fromNodeId);
    const codecDef = codecNode ? defMap.get(codecNode.type) : undefined;
    if (!codecNode || !codecDef || !isBytesToChannelsCodec(codecDef)) continue;
    const inPort = codecDef.ports.find((p) => p.direction === 'in' && p.kinds.includes('bytes'));
    if (!inPort) continue;
    const feedsFromSource = graph.edges.some(
      (e) =>
        e.fromNodeId === sourceNodeId &&
        e.fromPort === sourcePort &&
        e.toNodeId === codecNode.id &&
        e.toPort === inPort.id,
    );
    if (feedsFromSource) {
      return { codecNode, codecDef, outEdge };
    }
  }
  return null;
}

function pickDefaultCodecType(
  sourceNode: FlowNodeState | undefined,
  codecDefs: readonly NodeDefinition[],
): string {
  if (codecDefs.length === 0) return '';
  if (sourceNode?.type === 'transport.mock' && sourceNode.config?.outputFormat === 'csv-text') {
    if (codecDefs.some((d) => d.type === 'codec.csv-text')) return 'codec.csv-text';
  }
  if (codecDefs.some((d) => d.type === 'codec.binary-frame')) return 'codec.binary-frame';
  return codecDefs[0].type;
}

function NodeRoutingDrawerContent(props: {
  ctx: PluginContext;
  nodeId: string;
}) {
  const graph = useSdkSignal(props.ctx.flow.graph);
  const nodeDefs = useSdkSignal(props.ctx.flow.nodeDefinitions);
  const { tx, tOr, label, lang } = useI18n(props.ctx);

  const defMap = createMemo(() => {
    const map = new Map<string, NodeDefinition>();
    for (const d of nodeDefs()) map.set(d.type, d);
    return map;
  });

  const node = createMemo(() => graph().nodes.find((n) => n.id === props.nodeId) ?? null);
  const def = createMemo(() => {
    const n = node();
    return n ? defMap().get(n.type) ?? null : null;
  });

  const codecDefs = createMemo(() => nodeDefs().filter((d) => isBytesToChannelsCodec(d)));
  const codecOptions = createMemo(() =>
    codecDefs().map((d) => ({
      value: d.type,
      label: tOr(`codecShort.${d.type}`, label(d.title.replace(/解析器$/, '').trim())),
    })),
  );

  const inPortIds = createMemo(
    () => (def()?.ports ?? []).filter((p) => p.direction === 'in').map((p) => p.id),
    [],
    { equals: sameStringArray },
  );

  const outPortIds = createMemo(
    () => (def()?.ports ?? []).filter((p) => p.direction === 'out').map((p) => p.id),
    [],
    { equals: sameStringArray },
  );

  const getPort = (dir: 'in' | 'out', portId: string): PortSpec | undefined =>
    def()?.ports.find((p) => p.direction === dir && p.id === portId);

  const openOwnerDocs = () => {
    const d = def();
    if (!d) return;
    const owner = props.ctx.plugins.findOwnerPluginId('node', d.type);
    if (owner) props.ctx.ui.openPluginDocs(owner);
  };

  const toggleDirectEdge = (
    fromNodeId: string,
    fromPort: string,
    toNodeId: string,
    toPort: string,
  ) => {
    const g = graph();
    const existing = g.edges.find(
      (e) =>
        e.fromNodeId === fromNodeId &&
        e.fromPort === fromPort &&
        e.toNodeId === toNodeId &&
        e.toPort === toPort,
    );
    if (existing) {
      props.ctx.flow.disconnect(existing.id);
      void props.ctx.flow.cleanupOrphanAutoNodesAsync();
    } else {
      const fromNode = g.nodes.find((n) => n.id === fromNodeId);
      props.ctx.flow.connect({
        fromNodeId,
        fromPort,
        toNodeId,
        toPort,
        policy: defaultPolicyFor(fromNode, fromPort, toPort),
      });
    }
  };

  const toggleBridgedEdge = (
    sourceNodeId: string,
    sourcePort: string,
    targetNodeId: string,
    targetPort: string,
  ) => {
    const g = graph();
    const existing = findBridgedLink(g, defMap(), sourceNodeId, sourcePort, targetNodeId, targetPort);
    if (existing) {
      props.ctx.flow.disconnect(existing.outEdge.id);
      void props.ctx.flow.cleanupOrphanAutoNodesAsync();
      return;
    }
    const sourceNode = g.nodes.find((n) => n.id === sourceNodeId);
    const codecType = pickDefaultCodecType(sourceNode, codecDefs());
    if (!codecType) {
      props.ctx.ui.showToast(tx('当前没有可用的 bytes → channels 协议解析插件', 'No bytes → channels codec plugin available'), true);
      return;
    }
    props.ctx.flow.attachBytesToChannels(
      targetNodeId,
      targetPort,
      sourceNodeId,
      sourcePort,
      codecType,
      { policy: 'ring-overwrite' },
    );
  };

  const switchBridgedCodec = (
    sourceNodeId: string,
    sourcePort: string,
    targetNodeId: string,
    targetPort: string,
    nextCodecType: string,
  ) => {
    const g = graph();
    const existing = findBridgedLink(g, defMap(), sourceNodeId, sourcePort, targetNodeId, targetPort);
    if (existing && existing.codecNode.type === nextCodecType) return;
    if (existing) {
      props.ctx.flow.disconnect(existing.outEdge.id);
    }
    props.ctx.flow.attachBytesToChannels(
      targetNodeId,
      targetPort,
      sourceNodeId,
      sourcePort,
      nextCodecType,
      { policy: 'ring-overwrite' },
    );
    void props.ctx.flow.cleanupOrphanAutoNodesAsync();
  };

  const summary = createMemo(() => {
    lang();
    return summarizeNodeConnections(graph(), props.nodeId, props.ctx.ui);
  });

  const portLabel = (nodeType: string | undefined, p: PortSpec | undefined, fallbackId: string) =>
    p && nodeType ? tOr(`port.${nodeType}.${p.id}`, p.label) : (p?.label ?? fallbackId);
  const portDesc = (nodeType: string | undefined, p: PortSpec) =>
    nodeType ? tOr(`portDesc.${nodeType}.${p.id}`, p.description ?? '') : (p.description ?? '');

  return (
    <div
      class="wb-doc-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`${label(node()?.title)} ${tx('端口连线配置', 'Port Routing')}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.ctx.ui.closeNodeRouting();
      }}
    >
      <article class="wb-doc-drawer wb-panel">
        <header class="wb-doc-header">
          <div class="wb-doc-title-group">
            <div class="wb-plugin-title-row">
              <h2>⇄ {label(node()?.title)}</h2>
              <span class="wb-badge is-ext">
                {tx(`已连 ${summary().total} 路`, `${summary().total} linked`)}
              </span>
              <span class="wb-badge wb-mono">{def()?.type}</span>
            </div>
            <div class="wb-muted">
              {tx(
                '勾选即可自由增删任意输入/输出端口连线（支持多路扇入/扇出，与拓扑图实时双向同步）',
                'Check or uncheck ports to add/remove connections (supports multi-way fan-in/fan-out, synced live with the graph)',
              )}
            </div>
          </div>
          <div class="wb-card-actions">
            <button
              type="button"
              class="wb-btn-ghost"
              title={tx('查看该插件说明与端口格式', 'View plugin documentation & port formats')}
              onClick={openOwnerDocs}
            >
              {tx('? 说明', '? Docs')}
            </button>
            <button
              type="button"
              class="wb-btn-ghost"
              aria-label={tx('关闭端口连线配置', 'Close port routing')}
              onClick={() => props.ctx.ui.closeNodeRouting()}
            >
              {tx('完成 (ESC)', 'Done (ESC)')}
            </button>
          </div>
        </header>

        <div class="wb-doc-body">
          {/* INPUT PORTS */}
          <Show when={inPortIds().length > 0}>
            <section class="wb-doc-section">
              <h4>{tx('输入端口 (IN)', 'Input Ports (IN)')}</h4>
              <For each={inPortIds()}>
                {(portId) => {
                  const port = () => getPort('in', portId)!;
                  const connectedCount = () =>
                    graph().edges.filter((e) => e.toNodeId === props.nodeId && e.toPort === portId).length;

                  const directKeys = createMemo(
                    () => {
                      const p = port();
                      const g = graph();
                      const defs = defMap();
                      const keys: string[] = [];
                      for (const other of g.nodes) {
                        if (other.id === props.nodeId || other.autoCreated) continue;
                        const oDef = defs.get(other.type);
                        if (!oDef) continue;
                        for (const op of oDef.ports) {
                          if (op.direction === 'out' && kindsOverlap(op.kinds, p.kinds)) {
                            keys.push(`${other.id}:${op.id}`);
                          }
                        }
                      }
                      return keys;
                    },
                    [],
                    { equals: sameStringArray },
                  );

                  const bridgeSourceKeys = createMemo(
                    () => {
                      const p = port();
                      if (!p.kinds.includes('channels') || codecDefs().length === 0) return [];
                      const g = graph();
                      const defs = defMap();
                      const keys: string[] = [];
                      for (const other of g.nodes) {
                        if (other.id === props.nodeId || other.autoCreated) continue;
                        const oDef = defs.get(other.type);
                        if (!oDef || oDef.category !== 'transport') continue;
                        for (const op of oDef.ports) {
                          if (op.direction === 'out' && op.kinds.includes('bytes')) {
                            keys.push(`${other.id}:${op.id}`);
                          }
                        }
                      }
                      return keys;
                    },
                    [],
                    { equals: sameStringArray },
                  );

                  return (
                    <div class="wb-route-port-card">
                      <div class="wb-route-port-head">
                        <div class="wb-route-port-title">
                          <strong>{portLabel(def()?.type, port(), port().id)}</strong>
                          <code class="wb-inline-code">{port().id}</code>
                          <span class="wb-badge wb-mono">{port().kinds.join(' / ')}</span>
                        </div>
                        <span class={`wb-status-pill ${connectedCount() > 0 ? 'state-running' : 'state-idle'}`}>
                          {connectedCount() > 0
                            ? tx(`已连 ${connectedCount()} 路`, `${connectedCount()} linked`)
                            : tx('未连接', 'Unlinked')}
                        </span>
                      </div>
                      <Show when={port().description}>
                        <p class="wb-muted wb-route-port-desc">{portDesc(def()?.type, port())}</p>
                      </Show>

                      <Show when={bridgeSourceKeys().length > 0}>
                        <div class="wb-route-group">
                          <small class="wb-route-group-label">
                            {tx('经协议解析接入字节流（不同数据源自动隔离解析）', 'Connect byte stream via codec (auto-isolated per source)')}
                          </small>
                          <For each={bridgeSourceKeys()}>
                            {(key) => {
                              const [srcId, srcPortId] = key.split(':');
                              const srcNode = () => graph().nodes.find((n) => n.id === srcId);
                              const srcPort = () =>
                                defMap().get(srcNode()?.type ?? '')?.ports.find((x) => x.id === srcPortId);
                              const bridged = () =>
                                findBridgedLink(graph(), defMap(), srcId, srcPortId, props.nodeId, portId);

                              return (
                                <div class={`wb-route-row ${bridged() ? 'is-active' : ''}`}>
                                  <label class="wb-route-check">
                                    <input
                                      type="checkbox"
                                      checked={Boolean(bridged())}
                                      onChange={() => toggleBridgedEdge(srcId, srcPortId, props.nodeId, portId)}
                                    />
                                    <span>
                                      <b>{label(srcNode()?.title ?? srcId)}</b>
                                      <small class="wb-muted"> · {portLabel(srcNode()?.type, srcPort(), srcPortId)}</small>
                                    </span>
                                  </label>
                                  <Show when={bridged()}>
                                    {(b) => (
                                      <div class="wb-route-codec-inline">
                                        <StableSelect
                                          class="wb-mini-select"
                                          ariaLabel={tx('选择该字节流的解析协议', 'Select codec protocol')}
                                          value={b().codecNode.type}
                                          options={codecOptions()}
                                          onChange={(nextType) =>
                                            switchBridgedCodec(srcId, srcPortId, props.nodeId, portId, nextType)
                                          }
                                        />
                                        <Show when={b().codecDef.mountConfigPanel}>
                                          <button
                                            type="button"
                                            class="wb-icon-btn wb-cfg-trigger"
                                            title={tx('配置当前协议解析参数', 'Configure codec settings')}
                                            onClick={() => props.ctx.ui.openNodeConfig(b().codecNode.id)}
                                          >
                                            ⚙
                                          </button>
                                        </Show>
                                      </div>
                                    )}
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </Show>

                      <Show when={directKeys().length > 0}>
                        <div class="wb-route-group">
                          <Show when={bridgeSourceKeys().length > 0}>
                            <small class="wb-route-group-label">{tx('直连兼容通道输出', 'Direct compatible channel outputs')}</small>
                          </Show>
                          <For each={directKeys()}>
                            {(key) => {
                              const [srcId, srcPortId] = key.split(':');
                              const srcNode = () => graph().nodes.find((n) => n.id === srcId);
                              const srcPort = () =>
                                defMap().get(srcNode()?.type ?? '')?.ports.find((x) => x.id === srcPortId);
                              const isLinked = () =>
                                graph().edges.some(
                                  (e) =>
                                    e.fromNodeId === srcId &&
                                    e.fromPort === srcPortId &&
                                    e.toNodeId === props.nodeId &&
                                    e.toPort === portId,
                                );

                              return (
                                <label class={`wb-route-row wb-route-check ${isLinked() ? 'is-active' : ''}`}>
                                  <input
                                    type="checkbox"
                                    checked={isLinked()}
                                    onChange={() => toggleDirectEdge(srcId, srcPortId, props.nodeId, portId)}
                                  />
                                  <span>
                                    <b>{label(srcNode()?.title ?? srcId)}</b>
                                    <small class="wb-muted"> · {portLabel(srcNode()?.type, srcPort(), srcPortId)}</small>
                                  </span>
                                  <span class="wb-spacer" />
                                  <code class="wb-inline-code">{srcPort()?.kinds.join('/')}</code>
                                </label>
                              );
                            }}
                          </For>
                        </div>
                      </Show>

                      <Show when={directKeys().length === 0 && bridgeSourceKeys().length === 0}>
                        <p class="wb-muted">{tx('当前图谱中没有兼容的上游输出端口。', 'No compatible upstream output ports in graph.')}</p>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </section>
          </Show>

          {/* OUTPUT PORTS */}
          <Show when={outPortIds().length > 0}>
            <section class="wb-doc-section">
              <h4>{tx('输出端口 (OUT)', 'Output Ports (OUT)')}</h4>
              <For each={outPortIds()}>
                {(portId) => {
                  const port = () => getPort('out', portId)!;
                  const connectedCount = () =>
                    graph().edges.filter((e) => e.fromNodeId === props.nodeId && e.fromPort === portId).length;

                  const directTargetKeys = createMemo(
                    () => {
                      const p = port();
                      const g = graph();
                      const defs = defMap();
                      const keys: string[] = [];
                      for (const other of g.nodes) {
                        if (other.id === props.nodeId || other.autoCreated) continue;
                        const oDef = defs.get(other.type);
                        if (!oDef) continue;
                        for (const ip of oDef.ports) {
                          if (ip.direction === 'in' && kindsOverlap(ip.kinds, p.kinds)) {
                            keys.push(`${other.id}:${ip.id}`);
                          }
                        }
                      }
                      return keys;
                    },
                    [],
                    { equals: sameStringArray },
                  );

                  // For transport bytes outputs, also allow toggling bridged channels targets (e.g. Scope, external Gauge) directly!
                  const bridgeTargetKeys = createMemo(
                    () => {
                      const p = port();
                      if (
                        def()?.category !== 'transport' ||
                        !p.kinds.includes('bytes') ||
                        codecDefs().length === 0
                      ) {
                        return [];
                      }
                      const g = graph();
                      const defs = defMap();
                      const keys: string[] = [];
                      for (const other of g.nodes) {
                        if (other.id === props.nodeId || other.autoCreated) continue;
                        const oDef = defs.get(other.type);
                        if (!oDef || oDef.category !== 'widget') continue;
                        for (const ip of oDef.ports) {
                          if (ip.direction === 'in' && ip.kinds.includes('channels')) {
                            keys.push(`${other.id}:${ip.id}`);
                          }
                        }
                      }
                      return keys;
                    },
                    [],
                    { equals: sameStringArray },
                  );

                  return (
                    <div class="wb-route-port-card">
                      <div class="wb-route-port-head">
                        <div class="wb-route-port-title">
                          <strong>{portLabel(def()?.type, port(), port().id)}</strong>
                          <code class="wb-inline-code">{port().id}</code>
                          <span class="wb-badge wb-mono">{port().kinds.join(' / ')}</span>
                        </div>
                        <span class={`wb-status-pill ${connectedCount() > 0 ? 'state-running' : 'state-idle'}`}>
                          {connectedCount() > 0
                            ? tx(`已连 ${connectedCount()} 路`, `${connectedCount()} linked`)
                            : tx('未连接', 'Unlinked')}
                        </span>
                      </div>
                      <Show when={port().description}>
                        <p class="wb-muted wb-route-port-desc">{portDesc(def()?.type, port())}</p>
                      </Show>

                      <Show when={bridgeTargetKeys().length > 0}>
                        <div class="wb-route-group">
                          <small class="wb-route-group-label">
                            {tx('经协议解析输出至多通道控件（波形 / 仪表）', 'Decode & output to multi-channel widgets (Scope / Gauge)')}
                          </small>
                          <For each={bridgeTargetKeys()}>
                            {(key) => {
                              const [dstId, dstPortId] = key.split(':');
                              const dstNode = () => graph().nodes.find((n) => n.id === dstId);
                              const dstPort = () =>
                                defMap().get(dstNode()?.type ?? '')?.ports.find((x) => x.id === dstPortId);
                              const bridged = () =>
                                findBridgedLink(graph(), defMap(), props.nodeId, portId, dstId, dstPortId);

                              return (
                                <div class={`wb-route-row ${bridged() ? 'is-active' : ''}`}>
                                  <label class="wb-route-check">
                                    <input
                                      type="checkbox"
                                      checked={Boolean(bridged())}
                                      onChange={() => toggleBridgedEdge(props.nodeId, portId, dstId, dstPortId)}
                                    />
                                    <span>
                                      <b>{label(dstNode()?.title ?? dstId)}</b>
                                      <small class="wb-muted"> · {portLabel(dstNode()?.type, dstPort(), dstPortId)}</small>
                                    </span>
                                  </label>
                                  <Show when={bridged()}>
                                    {(b) => (
                                      <div class="wb-route-codec-inline">
                                        <StableSelect
                                          class="wb-mini-select"
                                          ariaLabel={tx('选择解析协议', 'Select codec protocol')}
                                          value={b().codecNode.type}
                                          options={codecOptions()}
                                          onChange={(nextType) =>
                                            switchBridgedCodec(props.nodeId, portId, dstId, dstPortId, nextType)
                                          }
                                        />
                                        <Show when={b().codecDef.mountConfigPanel}>
                                          <button
                                            type="button"
                                            class="wb-icon-btn wb-cfg-trigger"
                                            title={tx('配置当前协议解析参数', 'Configure codec settings')}
                                            onClick={() => props.ctx.ui.openNodeConfig(b().codecNode.id)}
                                          >
                                            ⚙
                                          </button>
                                        </Show>
                                      </div>
                                    )}
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </Show>

                      <Show when={directTargetKeys().length > 0}>
                        <div class="wb-route-group">
                          <Show when={bridgeTargetKeys().length > 0}>
                            <small class="wb-route-group-label">{tx('直连兼容下游端口', 'Direct compatible downstream ports')}</small>
                          </Show>
                          <For each={directTargetKeys()}>
                            {(key) => {
                              const [dstId, dstPortId] = key.split(':');
                              const dstNode = () => graph().nodes.find((n) => n.id === dstId);
                              const dstPort = () =>
                                defMap().get(dstNode()?.type ?? '')?.ports.find((x) => x.id === dstPortId);
                              const isLinked = () =>
                                graph().edges.some(
                                  (e) =>
                                    e.fromNodeId === props.nodeId &&
                                    e.fromPort === portId &&
                                    e.toNodeId === dstId &&
                                    e.toPort === dstPortId,
                                );

                              return (
                                <label class={`wb-route-row wb-route-check ${isLinked() ? 'is-active' : ''}`}>
                                  <input
                                    type="checkbox"
                                    checked={isLinked()}
                                    onChange={() => toggleDirectEdge(props.nodeId, portId, dstId, dstPortId)}
                                  />
                                  <span>
                                    <b>{label(dstNode()?.title ?? dstId)}</b>
                                    <small class="wb-muted"> · {portLabel(dstNode()?.type, dstPort(), dstPortId)}</small>
                                  </span>
                                  <span class="wb-spacer" />
                                  <code class="wb-inline-code">{dstPort()?.kinds.join('/')}</code>
                                </label>
                              );
                            }}
                          </For>
                        </div>
                      </Show>

                      <Show when={directTargetKeys().length === 0 && bridgeTargetKeys().length === 0}>
                        <p class="wb-muted">{tx('当前图谱中没有兼容的下游输入端口。', 'No compatible downstream input ports in graph.')}</p>
                      </Show>
                    </div>
                  );
                }}
              </For>
            </section>
          </Show>
        </div>
      </article>
    </div>
  );
}

export function NodeRoutingModal(props: { ctx: PluginContext }) {
  const activeNodeId = useSdkSignal(props.ctx.ui.activeNodeRoutingId);
  const graph = useSdkSignal(props.ctx.flow.graph);

  const hasNode = createMemo(() => {
    const id = activeNodeId();
    return Boolean(id && graph().nodes.some((n) => n.id === id));
  });

  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeNodeId()) {
        props.ctx.ui.closeNodeRouting();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  return (
    <Show when={hasNode()}>
      <NodeRoutingDrawerContent ctx={props.ctx} nodeId={activeNodeId()!} />
    </Show>
  );
}
