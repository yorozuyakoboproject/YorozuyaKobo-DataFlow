import {
  BOUNDED_FIFO_BACKPRESSURE_THRESHOLD,
  BOUNDED_FIFO_MAX_BYTES,
  BOUNDED_FIFO_MAX_PACKETS,
  createDualTrackByteRing,
  createSignal,
  KernelError,
  RING_BACKPRESSURE_THRESHOLD,
  type BackpressurePolicy,
  type ByteRingReader,
  type ByteRingWriter,
  type ColumnarBlock,
  type DataKind,
  type DataPacket,
  type DispatchResult,
  type Disposable,
  type FlowEdge,
  type FlowGraphSnapshot,
  type FlowNodeState,
  type FlowService,
  type NodeDefinition,
  type NodeInstance,
  type NodeRuntimeStatus,
  type PluginContext,
  type ReadonlySignal,
  type Signal,
} from '@workbench/sdk';
import type { KernelMemoryService } from './hardware.js';
import type { KernelTelemetry } from './telemetry.js';

interface ManagedNode {
  state: FlowNodeState;
  def: NodeDefinition<any>;
  configSignal: Signal<Record<string, unknown>>;
  statusSignal: Signal<NodeRuntimeStatus>;
  instance: NodeInstance;
  disposed: boolean;
}

interface QueuedPacketEntry {
  packet: DataPacket;
  bytes: number;
}

interface EdgeRuntimeChannel {
  byteRing?: {
    writer: ByteRingWriter;
    reader: ByteRingReader;
    disposeRing: () => void;
    lastDroppedBytes: number;
    lastMeta?: Record<string, unknown>;
    lastPacketTemplate?: DataPacket;
  };
  queue: QueuedPacketEntry[];
  queuedBytes: number;
  paused: boolean;
  draining: boolean;
}

const DEFAULT_TTL = 16;
const BYTE_EDGE_RING_CAPACITY = 65536;
const RING_PACKET_MAX = 64;

function emptyDispatchResult(): DispatchResult {
  return {
    accepted: 0,
    queued: 0,
    delivered: 0,
    failed: 0,
    droppedPackets: 0,
    droppedBytes: 0,
    overwrittenBytes: 0,
    dropped: 0,
    backpressured: false,
  };
}

function isValidBackpressurePolicy(policy: unknown): policy is BackpressurePolicy {
  return policy === 'bounded-fifo' || policy === 'ring-overwrite' || policy === 'throttle';
}

function estimatePacketBytes(kind: DataKind, payload: unknown): number {
  if (kind === 'bytes' && payload instanceof Uint8Array) return payload.byteLength;
  if (kind === 'channels' && payload && typeof payload === 'object') {
    const block = payload as ColumnarBlock;
    return block.sampleCount * (8 + block.columns.length * 4);
  }
  if (kind === 'text' && typeof payload === 'string') return payload.length;
  if (kind === 'json') return 64;
  return 16;
}

export class KernelFlowEngine implements FlowService {
  private readonly definitions = new Map<string, NodeDefinition<any>>();
  private readonly _nodeDefinitions = createSignal<readonly NodeDefinition[]>([]);
  private readonly nodes = new Map<string, ManagedNode>();
  private readonly edges = new Map<string, FlowEdge>();
  private readonly edgeChannels = new Map<string, EdgeRuntimeChannel>();
  private readonly edgesBySource = new Map<string, FlowEdge[]>();
  private readonly edgeLastEmit = new Map<string, number>();
  private readonly inputSubscribers = new Map<string, Set<(packet: DataPacket) => void>>();
  private readonly nodeRemovedListeners = new Set<(nodeId: string, nodeType: string) => void>();
  private readonly nodeConfigListeners = new Set<(nodeId: string, config: Record<string, unknown>) => void>();
  private readonly _graph = createSignal<FlowGraphSnapshot>({ nodes: [], edges: [] });
  private seq = 0;
  private suppressAutoCleanup = false;
  private contextFactory!: (pluginId: string) => PluginContext;

  constructor(
    private readonly telemetry: KernelTelemetry,
    private readonly memory?: KernelMemoryService,
  ) {}

  setContextFactory(factory: (pluginId: string) => PluginContext): void {
    this.contextFactory = factory;
  }

  onNodeRemoved(listener: (nodeId: string, nodeType: string) => void): Disposable {
    this.nodeRemovedListeners.add(listener);
    return () => this.nodeRemovedListeners.delete(listener);
  }

  onNodeConfigUpdated(listener: (nodeId: string, config: Record<string, unknown>) => void): Disposable {
    this.nodeConfigListeners.add(listener);
    return () => this.nodeConfigListeners.delete(listener);
  }

  get graph(): ReadonlySignal<FlowGraphSnapshot> {
    return this._graph;
  }

  get nodeDefinitions(): ReadonlySignal<readonly NodeDefinition[]> {
    return this._nodeDefinitions;
  }

  registerNodeDefinition<TConfig = Record<string, unknown>>(def: NodeDefinition<TConfig>): Disposable {
    if (this.definitions.has(def.type)) {
      throw new KernelError(
        'DUPLICATE_REGISTRATION',
        `Node type "${def.type}" is already registered.`,
        { type: def.type },
      );
    }
    const stored = def as NodeDefinition<any>;
    this.definitions.set(def.type, stored);
    this._nodeDefinitions.set([...this.definitions.values()]);
    return () => {
      if (this.definitions.get(def.type) === stored) {
        this.definitions.delete(def.type);
        this._nodeDefinitions.set([...this.definitions.values()]);
      }
    };
  }

  getNodeDefinition(type: string): NodeDefinition<any> | undefined {
    return this.definitions.get(type);
  }

  private publishGraph(): void {
    this._graph.set({
      nodes: [...this.nodes.values()].map((m) => ({
        ...m.state,
        config: { ...m.configSignal() },
        status: { ...m.statusSignal() },
      })),
      edges: [...this.edges.values()].map((e) => ({ ...e })),
    });
  }

  private rebuildEdgeIndex(): void {
    this.edgesBySource.clear();
    for (const edge of this.edges.values()) {
      const key = `${edge.fromNodeId}:${edge.fromPort}`;
      let list = this.edgesBySource.get(key);
      if (!list) {
        list = [];
        this.edgesBySource.set(key, list);
      }
      list.push(edge);
    }
  }

  private createEdgeChannel(edge: FlowEdge): EdgeRuntimeChannel {
    const fromNode = this.nodes.get(edge.fromNodeId);
    const toNode = this.nodes.get(edge.toNodeId);
    const fromPort = fromNode?.def.ports.find((p) => p.id === edge.fromPort);
    const toPort = toNode?.def.ports.find((p) => p.id === edge.toPort);
    const isByteRingEdge =
      edge.policy === 'ring-overwrite' &&
      Boolean(fromPort?.kinds.includes('bytes')) &&
      Boolean(toPort?.kinds.includes('bytes'));

    let byteRing: EdgeRuntimeChannel['byteRing'];
    if (isByteRingEdge) {
      const ring = this.memory
        ? this.memory.createByteRing(BYTE_EDGE_RING_CAPACITY, 'ring-overwrite')
        : createDualTrackByteRing(BYTE_EDGE_RING_CAPACITY, 'ring-overwrite');
      byteRing = {
        writer: ring.writer,
        reader: ring.createReader(),
        disposeRing: ring.dispose,
        lastDroppedBytes: 0,
      };
    }

    return {
      byteRing,
      queue: [],
      queuedBytes: 0,
      paused: false,
      draining: false,
    };
  }

  private disposeEdgeResources(edgeId: string): void {
    const ch = this.edgeChannels.get(edgeId);
    if (ch) {
      ch.byteRing?.reader.dispose?.();
      ch.byteRing?.disposeRing();
      ch.queue.length = 0;
      ch.queuedBytes = 0;
      this.edgeChannels.delete(edgeId);
    }
    this.edgeLastEmit.delete(edgeId);
    this.telemetry.removeEdge(edgeId);
  }

  private validateEdgeEndpoints(fromNodeId: string, fromPort: string, toNodeId: string, toPort: string): void {
    const fromNode = this.nodes.get(fromNodeId);
    if (!fromNode) {
      throw new KernelError('UNKNOWN_NODE', `Source node "${fromNodeId}" does not exist.`, { nodeId: fromNodeId });
    }
    const toNode = this.nodes.get(toNodeId);
    if (!toNode) {
      throw new KernelError('UNKNOWN_NODE', `Target node "${toNodeId}" does not exist.`, { nodeId: toNodeId });
    }

    const srcSpec = fromNode.def.ports.find((p) => p.id === fromPort);
    if (!srcSpec) {
      throw new KernelError(
        'UNKNOWN_PORT',
        `Port "${fromPort}" does not exist on source node "${fromNodeId}" (${fromNode.state.type}).`,
        { nodeId: fromNodeId, portId: fromPort },
      );
    }
    const dstSpec = toNode.def.ports.find((p) => p.id === toPort);
    if (!dstSpec) {
      throw new KernelError(
        'UNKNOWN_PORT',
        `Port "${toPort}" does not exist on target node "${toNodeId}" (${toNode.state.type}).`,
        { nodeId: toNodeId, portId: toPort },
      );
    }

    if (srcSpec.direction !== 'out') {
      throw new KernelError(
        'INVALID_PORT_DIRECTION',
        `Source port "${fromNodeId}:${fromPort}" must have direction "out" (got "${srcSpec.direction}").`,
        { nodeId: fromNodeId, portId: fromPort, direction: srcSpec.direction },
      );
    }
    if (dstSpec.direction !== 'in') {
      throw new KernelError(
        'INVALID_PORT_DIRECTION',
        `Target port "${toNodeId}:${toPort}" must have direction "in" (got "${dstSpec.direction}").`,
        { nodeId: toNodeId, portId: toPort, direction: dstSpec.direction },
      );
    }
    if (fromNodeId === toNodeId && !dstSpec.allowLoopback) {
      throw new KernelError(
        'SELF_CONNECTION',
        `Self-connection on node "${fromNodeId}" requires target port allowLoopback=true.`,
        { nodeId: fromNodeId, fromPort, toPort },
      );
    }

    const compatible = srcSpec.kinds.some((k) => dstSpec.kinds.includes(k));
    if (!compatible) {
      throw new KernelError(
        'INCOMPATIBLE_PORT_KIND',
        `Incompatible port kinds: "${fromNodeId}:${fromPort}" [${srcSpec.kinds.join(', ')}] -> "${toNodeId}:${toPort}" [${dstSpec.kinds.join(', ')}].`,
        { fromKinds: srcSpec.kinds, toKinds: dstSpec.kinds },
      );
    }
  }

  private bumpSeqFromId(id: string): void {
    const m = id.match(/_(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > this.seq) this.seq = n;
    }
  }

  private nextNodeId(type: string): string {
    const prefix = type.replace(/[^a-z0-9]/gi, '_');
    let id = `${prefix}_${++this.seq}`;
    while (this.nodes.has(id)) {
      id = `${prefix}_${++this.seq}`;
    }
    return id;
  }

  private nextEdgeId(): string {
    let id = `edge_${++this.seq}`;
    while (this.edges.has(id)) {
      id = `edge_${++this.seq}`;
    }
    return id;
  }

  addNode(
    type: string,
    options?: {
      id?: string;
      title?: string;
      x?: number;
      y?: number;
      config?: Record<string, unknown>;
      autoCreated?: boolean;
    },
  ): FlowNodeState {
    const def = this.definitions.get(type);
    if (!def) {
      throw new KernelError('UNKNOWN_NODE_TYPE', `Unknown node type: ${type}`, { type });
    }
    const id = options?.id ?? this.nextNodeId(type);
    this.bumpSeqFromId(id);
    if (this.nodes.has(id)) {
      return this.nodes.get(id)!.state;
    }

    const mergedConfig: Record<string, unknown> = {
      ...structuredClone(def.defaultConfig),
      ...(options?.config ?? {}),
    };
    const configSignal = createSignal<Record<string, unknown>>(mergedConfig);
    const statusSignal = createSignal<NodeRuntimeStatus>({ state: 'idle' });

    const state: FlowNodeState = {
      id,
      type: def.type,
      title: options?.title ?? def.title,
      x: options?.x ?? 80 + ((this.nodes.size % 4) * 240),
      y: options?.y ?? 80 + Math.floor(this.nodes.size / 4) * 160,
      config: mergedConfig,
      status: { state: 'idle' },
      ...(options?.autoCreated ? { autoCreated: true } : {}),
    };

    const managed: ManagedNode = {
      state,
      def,
      configSignal,
      statusSignal,
      instance: {},
      disposed: false,
    };

    managed.instance = def.createInstance({
      nodeId: id,
      config: configSignal,
      sdk: this.contextFactory(`node:${id}`),
      updateConfig: (patch: Record<string, unknown>) => {
        if (managed.disposed) return;
        this.updateNodeConfig(id, patch);
      },
      emit: (portId, kind, payload, meta, originPacket) => {
        if (managed.disposed) return emptyDispatchResult();
        return this.dispatchPacket(id, portId, kind, payload, meta, originPacket);
      },
      // Runtime status is strictly decoupled from persistent graph snapshots (no publishGraph/autosave thrash!)
      setStatus: (nextStatus) => {
        if (managed.disposed) return;
        statusSignal.set(nextStatus);
        state.status = nextStatus;
      },
    });

    this.nodes.set(id, managed);
    this.publishGraph();
    return { ...state };
  }

  removeNode(nodeId: string): void {
    const managed = this.nodes.get(nodeId);
    if (!managed) return;
    managed.disposed = true;
    const nodeType = managed.state.type;
    try { void managed.instance.stop?.(); } catch { /* ignore */ }
    try { void managed.instance.dispose?.(); } catch { /* ignore */ }
    const orphans = this.detachRemovedNode(nodeId, nodeType);
    for (const orphan of orphans) {
      try { void orphan.instance.stop?.(); } catch { /* ignore */ }
      try { void orphan.instance.dispose?.(); } catch { /* ignore */ }
    }
  }

  async removeNodeAsync(nodeId: string): Promise<void> {
    const managed = this.nodes.get(nodeId);
    if (!managed) return;
    managed.disposed = true;
    const nodeType = managed.state.type;
    const orphans = this.detachRemovedNode(nodeId, nodeType);
    const toTeardown = [managed, ...orphans];
    await Promise.allSettled(
      toTeardown.map(async (entry) => {
        try { await entry.instance.stop?.(); } catch { /* ignore */ }
        try { await entry.instance.dispose?.(); } catch { /* ignore */ }
      }),
    );
  }

  private detachRemovedNode(nodeId: string, nodeType: string): ManagedNode[] {
    this.nodes.delete(nodeId);
    this.telemetry.removeNode(nodeId);

    for (const [edgeId, edge] of [...this.edges.entries()]) {
      if (edge.fromNodeId === nodeId || edge.toNodeId === nodeId) {
        this.edges.delete(edgeId);
        this.disposeEdgeResources(edgeId);
      }
    }
    this.rebuildEdgeIndex();
    const orphans = this.suppressAutoCleanup ? [] : this.collectOrphanAutoNodes();
    this.publishGraph();

    for (const listener of this.nodeRemovedListeners) {
      try { listener(nodeId, nodeType); } catch { /* ignore */ }
    }
    return orphans;
  }

  removeNodesByType(type: string): void {
    const matching = [...this.nodes.values()]
      .filter((m) => m.state.type === type)
      .map((m) => m.state.id);
    for (const id of matching) {
      this.removeNode(id);
    }
  }

  async removeNodesByTypeAsync(type: string): Promise<void> {
    const matching = [...this.nodes.values()]
      .filter((m) => m.state.type === type)
      .map((m) => m.state.id);
    await Promise.allSettled(matching.map((id) => this.removeNodeAsync(id)));
  }

  renameNode(nodeId: string, title: string): void {
    const managed = this.nodes.get(nodeId);
    const clean = title.trim();
    if (!managed || !clean) return;
    managed.state.title = clean;
    this.publishGraph();
  }

  updateNodePosition(nodeId: string, x: number, y: number): void {
    const managed = this.nodes.get(nodeId);
    if (!managed) return;
    managed.state.x = Math.round(x);
    managed.state.y = Math.round(y);
    this.publishGraph();
  }

  updateNodeConfig(nodeId: string, patch: Record<string, unknown>): void {
    const managed = this.nodes.get(nodeId);
    if (!managed) return;
    const next = { ...managed.configSignal(), ...patch };
    managed.configSignal.set(next);
    managed.state.config = next;
    this.publishGraph();
    for (const listener of this.nodeConfigListeners) {
      try { listener(nodeId, next); } catch { /* ignore */ }
    }
  }

  getNodeConfig<T = Record<string, unknown>>(nodeId: string): T | undefined {
    return this.nodes.get(nodeId)?.configSignal() as T | undefined;
  }

  getNodeConfigSignal<T = Record<string, unknown>>(nodeId: string): ReadonlySignal<T> | undefined {
    return this.nodes.get(nodeId)?.configSignal as ReadonlySignal<T> | undefined;
  }

  getNodeStatus(nodeId: string): ReadonlySignal<NodeRuntimeStatus> | undefined {
    return this.nodes.get(nodeId)?.statusSignal;
  }

  connect(edgeInput: Omit<FlowEdge, 'id'> & { id?: string }): FlowEdge {
    this.validateEdgeEndpoints(
      edgeInput.fromNodeId,
      edgeInput.fromPort,
      edgeInput.toNodeId,
      edgeInput.toPort,
    );
    const resolvedPolicy = edgeInput.policy ?? 'ring-overwrite';
    if (!isValidBackpressurePolicy(resolvedPolicy)) {
      throw new KernelError(
        'INVALID_SNAPSHOT',
        `Unsupported edge backpressure policy "${String(resolvedPolicy)}" (allowed: bounded-fifo | ring-overwrite | throttle).`,
        { policy: resolvedPolicy },
      );
    }

    for (const existing of this.edges.values()) {
      if (
        existing.fromNodeId === edgeInput.fromNodeId &&
        existing.fromPort === edgeInput.fromPort &&
        existing.toNodeId === edgeInput.toNodeId &&
        existing.toPort === edgeInput.toPort
      ) {
        if (
          existing.policy !== resolvedPolicy ||
          (existing.throttleMs ?? undefined) !== (edgeInput.throttleMs ?? undefined)
        ) {
          throw new KernelError(
            'CONFLICTING_EDGE_POLICY',
            `Edge ${edgeInput.fromNodeId}:${edgeInput.fromPort} -> ${edgeInput.toNodeId}:${edgeInput.toPort} already exists with policy "${existing.policy}" (throttleMs=${String(existing.throttleMs)}); disconnect before changing policy to "${resolvedPolicy}".`,
            {
              edgeId: existing.id,
              existingPolicy: existing.policy,
              requestedPolicy: resolvedPolicy,
            },
          );
        }
        return existing;
      }
    }
    let id = edgeInput.id ?? this.nextEdgeId();
    if (this.edges.has(id)) {
      id = this.nextEdgeId();
    } else {
      this.bumpSeqFromId(id);
    }
    const edge: FlowEdge = {
      id,
      fromNodeId: edgeInput.fromNodeId,
      fromPort: edgeInput.fromPort,
      toNodeId: edgeInput.toNodeId,
      toPort: edgeInput.toPort,
      policy: resolvedPolicy,
      throttleMs: edgeInput.throttleMs,
      managedBy: edgeInput.managedBy,
    };
    this.edges.set(id, edge);
    this.edgeChannels.set(id, this.createEdgeChannel(edge));
    this.rebuildEdgeIndex();
    this.publishGraph();
    return edge;
  }

  disconnect(edgeId: string): void {
    if (!this.edges.delete(edgeId)) return;
    this.disposeEdgeResources(edgeId);
    this.rebuildEdgeIndex();
    if (!this.suppressAutoCleanup) {
      this.cleanupOrphanAutoNodes();
    }
    this.publishGraph();
  }

  bindInput(
    targetNodeId: string,
    targetPort: string,
    sourceNodeId: string,
    sourcePort: string,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): FlowEdge {
    const managedBy = options?.managedBy ?? `bind:${targetNodeId}:${targetPort}`;
    this.unbindManaged(managedBy);
    return this.connect({
      fromNodeId: sourceNodeId,
      fromPort: sourcePort,
      toNodeId: targetNodeId,
      toPort: targetPort,
      policy: options?.policy ?? 'ring-overwrite',
      managedBy,
    });
  }

  unbindManaged(managedBy: string): void {
    let changed = false;
    for (const [id, edge] of [...this.edges.entries()]) {
      if (edge.managedBy === managedBy) {
        this.edges.delete(id);
        this.disposeEdgeResources(id);
        changed = true;
      }
    }
    if (changed) {
      this.rebuildEdgeIndex();
      if (!this.suppressAutoCleanup) {
        this.cleanupOrphanAutoNodes();
      }
      this.publishGraph();
    }
  }

  private collectOrphanAutoNodes(): ManagedNode[] {
    const removed: ManagedNode[] = [];
    let passRemoved = true;
    while (passRemoved) {
      passRemoved = false;
      for (const [nodeId, managed] of [...this.nodes.entries()]) {
        if (!managed.state.autoCreated) continue;
        let hasOutgoing = false;
        for (const edge of this.edges.values()) {
          if (edge.fromNodeId === nodeId) {
            hasOutgoing = true;
            break;
          }
        }
        if (!hasOutgoing) {
          managed.disposed = true;
          this.nodes.delete(nodeId);
          this.telemetry.removeNode(nodeId);
          for (const [edgeId, edge] of [...this.edges.entries()]) {
            if (edge.fromNodeId === nodeId || edge.toNodeId === nodeId) {
              this.edges.delete(edgeId);
              this.disposeEdgeResources(edgeId);
            }
          }
          removed.push(managed);
          passRemoved = true;
        }
      }
    }
    if (removed.length > 0) {
      this.rebuildEdgeIndex();
    }
    return removed;
  }

  cleanupOrphanAutoNodes(): void {
    const removed = this.collectOrphanAutoNodes();
    for (const managed of removed) {
      try { void managed.instance.stop?.(); } catch { /* ignore */ }
      try { void managed.instance.dispose?.(); } catch { /* ignore */ }
    }
    if (removed.length > 0) {
      this.publishGraph();
    }
  }

  async cleanupOrphanAutoNodesAsync(): Promise<void> {
    const removed = this.collectOrphanAutoNodes();
    if (removed.length > 0) {
      this.publishGraph();
      await Promise.allSettled(
        removed.map(async (managed) => {
          try { await managed.instance.stop?.(); } catch { /* ignore */ }
          try { await managed.instance.dispose?.(); } catch { /* ignore */ }
        }),
      );
    }
  }

  replaceInput(
    targetNodeId: string,
    targetPort: string,
    source: { nodeId: string; portId: string } | null,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): FlowEdge | null {
    if (source) {
      this.validateEdgeEndpoints(source.nodeId, source.portId, targetNodeId, targetPort);
    }

    for (const [id, edge] of [...this.edges.entries()]) {
      if (edge.toNodeId === targetNodeId && edge.toPort === targetPort) {
        this.edges.delete(id);
        this.disposeEdgeResources(id);
      }
    }

    let created: FlowEdge | null = null;
    if (source) {
      const id = this.nextEdgeId();
      created = {
        id,
        fromNodeId: source.nodeId,
        fromPort: source.portId,
        toNodeId: targetNodeId,
        toPort: targetPort,
        policy: options?.policy ?? 'ring-overwrite',
        managedBy: options?.managedBy,
      };
      this.edges.set(id, created);
      this.edgeChannels.set(id, this.createEdgeChannel(created));
    }

    this.rebuildEdgeIndex();
    if (!this.suppressAutoCleanup) {
      this.cleanupOrphanAutoNodes();
    }
    this.publishGraph();
    return created;
  }

  replaceOutput(
    sourceNodeId: string,
    sourcePort: string,
    target: { nodeId: string; portId: string } | null,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): FlowEdge | null {
    if (target) {
      this.validateEdgeEndpoints(sourceNodeId, sourcePort, target.nodeId, target.portId);
    }

    for (const [id, edge] of [...this.edges.entries()]) {
      if (edge.fromNodeId === sourceNodeId && edge.fromPort === sourcePort) {
        this.edges.delete(id);
        this.disposeEdgeResources(id);
      }
    }

    let created: FlowEdge | null = null;
    if (target) {
      const id = this.nextEdgeId();
      created = {
        id,
        fromNodeId: sourceNodeId,
        fromPort: sourcePort,
        toNodeId: target.nodeId,
        toPort: target.portId,
        policy: options?.policy ?? 'bounded-fifo',
        managedBy: options?.managedBy,
      };
      this.edges.set(id, created);
      this.edgeChannels.set(id, this.createEdgeChannel(created));
    }

    this.rebuildEdgeIndex();
    if (!this.suppressAutoCleanup) {
      this.cleanupOrphanAutoNodes();
    }
    this.publishGraph();
    return created;
  }

  private ensureIsolatedCodec(
    targetNodeId: string,
    sourceNodeId: string,
    sourcePort: string,
    codecType: string,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): { codecNodeId: string; outPortId: string; inEdge: FlowEdge } {
    const sourceManaged = this.nodes.get(sourceNodeId);
    const targetManaged = this.nodes.get(targetNodeId);
    const codecDef = this.definitions.get(codecType);
    if (!sourceManaged || !targetManaged || !codecDef) {
      throw new KernelError(
        'UNKNOWN_NODE',
        `Invalid pipeline binding: ${sourceNodeId} -> ${codecType} -> ${targetNodeId}`,
      );
    }
    const inPort = codecDef.ports.find((p) => p.direction === 'in' && p.kinds.includes('bytes'));
    const outPort = codecDef.ports.find((p) => p.direction === 'out' && p.kinds.includes('channels'));
    if (!inPort || !outPort) {
      throw new KernelError(
        'UNKNOWN_PORT',
        `Codec "${codecType}" must have a bytes input port and a channels output port`,
      );
    }

    let codecNodeId: string | null = null;
    for (const [id, managed] of this.nodes) {
      if (managed.state.type !== codecType) continue;
      const incoming = [...this.edges.values()].filter((e) => e.toNodeId === id && e.toPort === inPort.id);
      if (
        incoming.length === 1 &&
        incoming[0].fromNodeId === sourceNodeId &&
        incoming[0].fromPort === sourcePort
      ) {
        codecNodeId = id;
        break;
      }
    }

    if (!codecNodeId) {
      const midX = Math.round((sourceManaged.state.x + targetManaged.state.x) / 2);
      let midY = Math.round((sourceManaged.state.y + targetManaged.state.y) / 2);
      for (const existing of this.nodes.values()) {
        if (Math.abs(existing.state.x - midX) < 40 && Math.abs(existing.state.y - midY) < 40) {
          midY += 110;
        }
      }
      const shortSource = sourceManaged.state.title.replace(/\s*\(.*?\)\s*/g, '').trim();
      const shortCodec = codecDef.title.replace(/解析器$/, '').trim();
      const createdNode = this.addNode(codecType, {
        title: `${shortCodec} · ${shortSource}`,
        x: Math.max(240, midX),
        y: Math.max(24, midY),
        autoCreated: true,
      });
      codecNodeId = createdNode.id;
    }

    const policy = options?.policy ?? 'ring-overwrite';
    const inEdge = this.connect({
      fromNodeId: sourceNodeId,
      fromPort: sourcePort,
      toNodeId: codecNodeId,
      toPort: inPort.id,
      policy,
      managedBy: options?.managedBy,
    });

    return { codecNodeId, outPortId: outPort.id, inEdge };
  }

  bindBytesToChannels(
    targetNodeId: string,
    targetPort: string,
    sourceNodeId: string,
    sourcePort: string,
    codecType: string,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): { codecNodeId: string; inEdge: FlowEdge; outEdge: FlowEdge } {
    const policy = options?.policy ?? 'ring-overwrite';
    const { codecNodeId, outPortId, inEdge } = this.ensureIsolatedCodec(
      targetNodeId,
      sourceNodeId,
      sourcePort,
      codecType,
      options,
    );
    const outEdge = this.replaceInput(
      targetNodeId,
      targetPort,
      { nodeId: codecNodeId, portId: outPortId },
      { policy, managedBy: options?.managedBy },
    )!;
    return { codecNodeId, inEdge, outEdge };
  }

  attachBytesToChannels(
    targetNodeId: string,
    targetPort: string,
    sourceNodeId: string,
    sourcePort: string,
    codecType: string,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): { codecNodeId: string; inEdge: FlowEdge; outEdge: FlowEdge } {
    const policy = options?.policy ?? 'ring-overwrite';
    const { codecNodeId, outPortId, inEdge } = this.ensureIsolatedCodec(
      targetNodeId,
      sourceNodeId,
      sourcePort,
      codecType,
      options,
    );
    const outEdge = this.connect({
      fromNodeId: codecNodeId,
      fromPort: outPortId,
      toNodeId: targetNodeId,
      toPort: targetPort,
      policy,
      managedBy: options?.managedBy,
    });
    return { codecNodeId, inEdge, outEdge };
  }

  /** Pause or resume an edge's delivery drain (used for real backpressure flow control & testing). */
  setEdgePaused(edgeId: string, paused: boolean): void {
    const edge = this.edges.get(edgeId);
    const ch = this.edgeChannels.get(edgeId);
    if (!edge || !ch) return;
    ch.paused = paused;
    if (!paused) {
      this.drainEdgeChannel(edge, ch);
    }
  }

  /** Inspect real live buffer fill ratio [0..1] for an edge. */
  getEdgeFillRatio(edgeId: string): number {
    const edge = this.edges.get(edgeId);
    const ch = this.edgeChannels.get(edgeId);
    if (!edge || !ch) return 0;
    if (ch.byteRing) return ch.byteRing.writer.getFillRatio();
    if (edge.policy === 'bounded-fifo') {
      return Math.min(1, Math.max(ch.queue.length / BOUNDED_FIFO_MAX_PACKETS, ch.queuedBytes / BOUNDED_FIFO_MAX_BYTES));
    }
    return Math.min(1, ch.queue.length / RING_PACKET_MAX);
  }

  async invokeNode(nodeId: string, action: string, payload?: unknown): Promise<unknown> {
    const managed = this.nodes.get(nodeId);
    if (!managed) throw new KernelError('UNKNOWN_NODE', `Node not found: ${nodeId}`, { nodeId });
    if (!managed.instance.invoke) {
      throw new Error(`Node "${nodeId}" does not support invoke("${action}")`);
    }
    return managed.instance.invoke(action, payload);
  }

  async startNode(nodeId: string): Promise<void> {
    const managed = this.nodes.get(nodeId);
    if (!managed) return;
    await managed.instance.start?.();
  }

  async stopNode(nodeId: string): Promise<void> {
    const managed = this.nodes.get(nodeId);
    if (!managed) return;
    await managed.instance.stop?.();
  }

  subscribeNodeInput(nodeId: string, portId: string, handler: (packet: DataPacket) => void): Disposable {
    const key = `${nodeId}:${portId}`;
    let set = this.inputSubscribers.get(key);
    if (!set) {
      set = new Set();
      this.inputSubscribers.set(key, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.inputSubscribers.delete(key);
    };
  }

  private deliverToTarget(edge: FlowEdge, packet: DataPacket, bytes: number): boolean {
    const target = this.nodes.get(edge.toNodeId);
    if (!target || target.disposed) return false;
    this.telemetry.recordNodeTraffic(edge.toNodeId, 'rx', bytes);
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let ok = true;
    try {
      const res = target.instance.onInput?.(edge.toPort, packet);
      if (res === false) {
        ok = false;
      }
      const subs = this.inputSubscribers.get(`${edge.toNodeId}:${edge.toPort}`);
      if (subs) {
        for (const fn of subs) fn(packet);
      }
    } catch (err) {
      ok = false;
      console.error(`[FlowEngine] Node ${edge.toNodeId}:${edge.toPort} error:`, err);
    } finally {
      const dt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
      this.telemetry.recordNodeProcess(edge.toNodeId, dt);
    }
    if (ok) {
      this.telemetry.recordEdgeTraffic(edge.id, bytes, this.getEdgeFillRatio(edge.id), 0, false, 0, 1);
    } else {
      this.telemetry.recordEdgeTraffic(edge.id, 0, this.getEdgeFillRatio(edge.id), 1, true, bytes, 0);
    }
    return ok;
  }

  private drainEdgeChannel(edge: FlowEdge, ch: EdgeRuntimeChannel): { delivered: number; failed: number } {
    if (ch.draining || ch.paused) return { delivered: 0, failed: 0 };
    ch.draining = true;
    let delivered = 0;
    let failed = 0;
    try {
      if (ch.byteRing) {
        const ring = ch.byteRing;
        const tpl = ring.lastPacketTemplate;
        ring.reader.drain((view) => {
          const newlyDropped = ring.reader.droppedBytes - ring.lastDroppedBytes;
          if (newlyDropped > 0) {
            ring.lastDroppedBytes = ring.reader.droppedBytes;
            this.telemetry.recordEdgeTraffic(edge.id, 0, ring.writer.getFillRatio(), 1, true, newlyDropped, 0);
          }
          // Always copy out of ring backing memory (both SAB and Local) so downstream async sinks (TX queues, logs) own immutable bytes
          const payload = view.slice();
          const pkt: DataPacket = tpl
            ? { ...tpl, payload }
            : {
                kind: 'bytes',
                payload,
                timestamp: typeof performance !== 'undefined' ? performance.now() : Date.now(),
                sourceNodeId: edge.fromNodeId,
                sourcePort: edge.fromPort,
                trace: [edge.fromNodeId],
                ttl: DEFAULT_TTL,
              };
          if (this.deliverToTarget(edge, pkt, payload.byteLength)) delivered += 1;
          else failed += 1;
        });
        const residualDrops = ring.reader.droppedBytes - ring.lastDroppedBytes;
        if (residualDrops > 0) {
          ring.lastDroppedBytes = ring.reader.droppedBytes;
          this.telemetry.recordEdgeTraffic(edge.id, 0, ring.writer.getFillRatio(), 1, true, residualDrops, 0);
        }
      }

      while (!ch.paused && ch.queue.length > 0) {
        const next = ch.queue.shift()!;
        ch.queuedBytes = Math.max(0, ch.queuedBytes - next.bytes);
        if (this.deliverToTarget(edge, next.packet, next.bytes)) delivered += 1;
        else failed += 1;
      }
    } finally {
      ch.draining = false;
    }
    return { delivered, failed };
  }

  dispatchPacket(
    sourceNodeId: string,
    sourcePort: string,
    kind: DataKind,
    payload: unknown,
    meta?: Record<string, unknown>,
    origin?: DataPacket,
  ): DispatchResult {
    const ttl = origin ? origin.ttl - 1 : DEFAULT_TTL;
    if (ttl <= 0) return emptyDispatchResult();

    const bytes = estimatePacketBytes(kind, payload);
    this.telemetry.recordNodeTraffic(sourceNodeId, 'tx', bytes);

    const trace = origin ? [...origin.trace, sourceNodeId] : [sourceNodeId];
    const packet: DataPacket = {
      kind,
      payload,
      timestamp: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      sourceNodeId,
      sourcePort,
      trace,
      ttl,
      meta,
    };

    const outgoing = this.edgesBySource.get(`${sourceNodeId}:${sourcePort}`);
    if (!outgoing || outgoing.length === 0) return emptyDispatchResult();

    let accepted = 0;
    let queued = 0;
    let delivered = 0;
    let failed = 0;
    let droppedPackets = 0;
    let droppedBytes = 0;
    let overwrittenBytes = 0;
    let backpressured = false;

    const now = packet.timestamp;
    for (let i = 0; i < outgoing.length; i += 1) {
      const edge = outgoing[i];
      const target = this.nodes.get(edge.toNodeId);
      const targetPortSpec = target?.def.ports.find((p) => p.id === edge.toPort);

      // Cycle guard: prevent infinite loops unless target port explicitly allows loopback.
      if (trace.includes(edge.toNodeId) && !targetPortSpec?.allowLoopback) {
        this.telemetry.recordEdgeTraffic(edge.id, 0, 0, 1, true, bytes, 0);
        droppedPackets += 1;
        droppedBytes += bytes;
        backpressured = true;
        continue;
      }

      if (edge.policy === 'throttle' && edge.throttleMs && edge.throttleMs > 0) {
        const last = this.edgeLastEmit.get(edge.id) ?? -Infinity;
        if (now - last < edge.throttleMs) {
          this.telemetry.recordEdgeTraffic(edge.id, 0, 1, 1, true, bytes, 0);
          droppedPackets += 1;
          droppedBytes += bytes;
          backpressured = true;
          continue;
        }
        this.edgeLastEmit.set(edge.id, now);
        accepted += 1;
        if (this.deliverToTarget(edge, packet, bytes)) delivered += 1;
        else {
          failed += 1;
          backpressured = true;
        }
        continue;
      }

      let ch = this.edgeChannels.get(edge.id);
      if (!ch) {
        ch = this.createEdgeChannel(edge);
        this.edgeChannels.set(edge.id, ch);
      }

      // Real dual-track SAB/Local ByteRing data plane for `ring-overwrite` byte edges
      if (edge.policy === 'ring-overwrite' && ch.byteRing && kind === 'bytes' && payload instanceof Uint8Array) {
        const cap = ch.byteRing.writer.capacity;
        const prevUnread = ch.byteRing.writer.getUnreadBytes
          ? ch.byteRing.writer.getUnreadBytes()
          : Math.round(ch.byteRing.writer.getFillRatio() * cap);
        const evicted = Math.max(0, prevUnread + bytes - cap);
        if (evicted > 0) {
          overwrittenBytes += evicted;
          backpressured = true;
        }
        ch.byteRing.lastPacketTemplate = packet;
        ch.byteRing.writer.write(payload);
        const fillRatio = ch.byteRing.writer.getFillRatio();
        const bp = fillRatio >= RING_BACKPRESSURE_THRESHOLD || evicted > 0;
        if (bp) backpressured = true;
        accepted += 1;
        if (ch.paused) {
          queued += 1;
          this.telemetry.recordEdgeTraffic(edge.id, 0, fillRatio, 0, bp, 0, 0);
        } else {
          const d = this.drainEdgeChannel(edge, ch);
          delivered += d.delivered;
          failed += d.failed;
          if (d.failed > 0) backpressured = true;
        }
        continue;
      }

      // Bounded FIFO queue for `bounded-fifo` edges: preserves strict order without overwriting unread items,
      // and rejects overflow with explicit backpressure signal once 512 pkts / 2 MiB capacity is reached.
      if (edge.policy === 'bounded-fifo') {
        if (ch.queue.length >= BOUNDED_FIFO_MAX_PACKETS || ch.queuedBytes + bytes > BOUNDED_FIFO_MAX_BYTES) {
          this.telemetry.recordEdgeTraffic(edge.id, 0, 1, 1, true, bytes, 0);
          droppedPackets += 1;
          droppedBytes += bytes;
          backpressured = true;
          console.warn(
            `[FlowEngine] Bounded-FIFO edge "${edge.id}" queue overflow (${ch.queue.length} pkts / ${ch.queuedBytes} B).`,
          );
          continue;
        }
        ch.queue.push({ packet, bytes });
        ch.queuedBytes += bytes;
        const fillRatio = Math.min(
          1,
          Math.max(ch.queue.length / BOUNDED_FIFO_MAX_PACKETS, ch.queuedBytes / BOUNDED_FIFO_MAX_BYTES),
        );
        const bp = fillRatio >= BOUNDED_FIFO_BACKPRESSURE_THRESHOLD;
        if (bp) backpressured = true;
        accepted += 1;
        if (ch.paused) {
          queued += 1;
          this.telemetry.recordEdgeTraffic(edge.id, 0, fillRatio, 0, bp, 0, 0);
        } else {
          const d = this.drainEdgeChannel(edge, ch);
          delivered += d.delivered;
          failed += d.failed;
          if (d.failed > 0) backpressured = true;
        }
        continue;
      }

      // Real bounded ring-overwrite queue for non-byte structured packets
      let droppedPkts = 0;
      let evictedBytes = 0;
      if (ch.queue.length >= RING_PACKET_MAX) {
        const evicted = ch.queue.shift()!;
        ch.queuedBytes = Math.max(0, ch.queuedBytes - evicted.bytes);
        droppedPkts = 1;
        evictedBytes = evicted.bytes;
        droppedPackets += 1;
        droppedBytes += evictedBytes;
        overwrittenBytes += evictedBytes;
        backpressured = true;
      }
      ch.queue.push({ packet, bytes });
      ch.queuedBytes += bytes;
      const fillRatio = Math.min(1, ch.queue.length / RING_PACKET_MAX);
      accepted += 1;
      if (ch.paused) {
        queued += 1;
        this.telemetry.recordEdgeTraffic(edge.id, 0, fillRatio, droppedPkts, droppedPkts > 0, evictedBytes, 0);
      } else {
        if (droppedPkts > 0) {
          this.telemetry.recordEdgeTraffic(edge.id, 0, fillRatio, droppedPkts, true, evictedBytes, 0);
        }
        const d = this.drainEdgeChannel(edge, ch);
        delivered += d.delivered;
        failed += d.failed;
        if (d.failed > 0) backpressured = true;
      }
    }

    return {
      accepted,
      queued,
      delivered,
      failed,
      droppedPackets,
      droppedBytes,
      overwrittenBytes,
      dropped: droppedPackets,
      backpressured,
    };
  }

  exportSnapshot(): FlowGraphSnapshot {
    // Strip transient runtime `status` from persistent snapshots so autosave only persists topology & config
    return {
      nodes: [...this.nodes.values()].map((m) => ({
        id: m.state.id,
        type: m.state.type,
        title: m.state.title,
        x: m.state.x,
        y: m.state.y,
        config: structuredClone(m.configSignal()),
        status: { state: 'idle' },
        ...(m.state.autoCreated ? { autoCreated: true } : {}),
      })),
      edges: [...this.edges.values()].map((e) => ({ ...e })),
    };
  }

  async restoreSnapshot(snapshot: FlowGraphSnapshot): Promise<void> {
    await this.disposeAllAsync();
    this.suppressAutoCleanup = true;
    try {
      for (const n of snapshot.nodes) {
        if (!this.definitions.has(n.type)) continue;
        this.addNode(n.type, {
          id: n.id,
          title: n.title,
          x: n.x,
          y: n.y,
          config: n.config,
          autoCreated: n.autoCreated,
        });
      }
      for (const e of snapshot.edges) {
        try {
          this.connect(e);
        } catch (err) {
          console.warn('[FlowEngine] Skipped invalid edge during snapshot restore:', e, err);
        }
      }
    } finally {
      this.suppressAutoCleanup = false;
    }
  }

  disposeAll(): void {
    this.suppressAutoCleanup = true;
    try {
      for (const id of [...this.nodes.keys()]) {
        this.removeNode(id);
      }
      for (const edgeId of [...this.edgeChannels.keys()]) {
        this.disposeEdgeResources(edgeId);
      }
      this.edges.clear();
      this.edgesBySource.clear();
      this.edgeLastEmit.clear();
      this.telemetry.clearAccumulators();
      this.publishGraph();
    } finally {
      this.suppressAutoCleanup = false;
    }
  }

  async disposeAllAsync(): Promise<void> {
    this.suppressAutoCleanup = true;
    try {
      const teardowns: Promise<unknown>[] = [];
      for (const [id, managed] of [...this.nodes.entries()]) {
        managed.disposed = true;
        this.nodes.delete(id);
        this.telemetry.removeNode(id);
        teardowns.push(
          Promise.resolve().then(async () => {
            try { await managed.instance.stop?.(); } catch { /* ignore */ }
            try { await managed.instance.dispose?.(); } catch { /* ignore */ }
          }),
        );
      }
      for (const edgeId of [...this.edgeChannels.keys()]) {
        this.disposeEdgeResources(edgeId);
      }
      this.edges.clear();
      this.edgesBySource.clear();
      this.edgeLastEmit.clear();
      this.telemetry.clearAccumulators();
      this.publishGraph();
      if (teardowns.length > 0) {
        await Promise.allSettled(teardowns);
      }
    } finally {
      this.suppressAutoCleanup = false;
    }
  }
}
