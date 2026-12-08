export type Disposable = () => void;

export type KernelErrorCode =
  | 'UNKNOWN_NODE'
  | 'UNKNOWN_NODE_TYPE'
  | 'UNKNOWN_PORT'
  | 'INVALID_PORT_DIRECTION'
  | 'INCOMPATIBLE_PORT_KIND'
  | 'SELF_CONNECTION'
  | 'DUPLICATE_REGISTRATION'
  | 'INCOMPATIBLE_SDK_VERSION'
  | 'MISSING_REQUIRED_CAPABILITY'
  | 'INVALID_SNAPSHOT'
  | 'BACKPRESSURE_OVERFLOW'
  | 'CONFLICTING_NODE_ID'
  | 'CONFLICTING_EDGE_POLICY'
  | 'INVALID_CONTRIBUTION';

export class KernelError extends Error {
  readonly code: KernelErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: KernelErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'KernelError';
    this.code = code;
    this.details = details;
  }
}

export interface ReadonlySignal<T> {
  (): T;
  subscribe(listener: (value: T) => void): Disposable;
}

export interface Signal<T> extends ReadonlySignal<T> {
  set(next: T | ((prev: T) => T)): T;
}

export type PluginRuntime = 'main' | 'worker' | 'hybrid';

export type CapabilityLevel = boolean | 'optional' | 'required';

export interface PluginCapabilities {
  sharedArrayBuffer?: 'optional' | 'required';
  wasm?: CapabilityLevel;
  wasmSimd?: CapabilityLevel;
  webgl2?: CapabilityLevel;
  webgpu?: CapabilityLevel;
  offscreenCanvas?: CapabilityLevel;
  webSerial?: CapabilityLevel;
  opfs?: CapabilityLevel;
}

export interface PluginDocExample {
  title: string;
  description: string;
  snippet?: string;
}

export interface PluginDocs {
  summary: string;
  usage: string;
  protocol?: string;
  examples?: readonly PluginDocExample[];
  notes?: readonly string[];
  homepage?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  sdkVersion: string;
  runtime: PluginRuntime;
  mainEntry?: string;
  workerEntry?: string;
  workerIsolation?: 'shared-pool' | 'dedicated';
  capabilities?: PluginCapabilities;
  docs?: PluginDocs;
  contributes?: {
    shells?: string[];
    views?: string[];
    layouts?: string[];
    slots?: string[];
    nodes?: string[];
    widgets?: string[];
    themes?: string[];
    commands?: string[];
    i18n?: string[];
  };
}

export type DataKind =
  | 'bytes'
  | 'channels'
  | 'text'
  | 'json'
  | 'frame'
  | 'event';

export interface ColumnarBlock {
  readonly sampleCount: number;
  readonly timestamps: Float64Array;
  readonly channelIds: readonly string[];
  readonly columns: readonly Float32Array[];
}

export interface DataPacket<T = unknown> {
  readonly kind: DataKind;
  readonly payload: T;
  readonly timestamp: number;
  readonly sourceNodeId: string;
  readonly sourcePort: string;
  readonly trace: readonly string[];
  readonly ttl: number;
  readonly meta?: Record<string, unknown>;
}

export type BackpressurePolicy = 'bounded-fifo' | 'ring-overwrite' | 'throttle';

export const BOUNDED_FIFO_MAX_PACKETS = 512;
export const BOUNDED_FIFO_MAX_BYTES = 2 * 1024 * 1024;
export const BOUNDED_FIFO_BACKPRESSURE_THRESHOLD = 0.85;
export const RING_BACKPRESSURE_THRESHOLD = 0.9;

export interface DispatchResult {
  /** Number of edges that accepted the packet into their ring/queue or direct delivery path */
  accepted: number;
  /** Number of edges where the packet remains buffered (e.g. edge is paused) */
  queued: number;
  /** Number of synchronous target callbacks that succeeded without throwing or returning false */
  delivered: number;
  /** Number of target callbacks that threw or synchronously returned false (e.g. TX queue full) */
  failed: number;
  /** Packets dropped due to cycle guard, throttle, or bounded-fifo overflow */
  droppedPackets: number;
  /** Bytes dropped due to cycle guard, throttle, or bounded-fifo overflow */
  droppedBytes: number;
  /** Unread bytes evicted/overwritten in ring-overwrite channels during this dispatch */
  overwrittenBytes: number;
  /** Convenience alias equal to droppedPackets */
  dropped: number;
  /** True when any edge exceeded its backpressure threshold, dropped, failed, or overwrote unread data */
  backpressured: boolean;
}

export interface PortSpec {
  id: string;
  label: string;
  description?: string;
  direction: 'in' | 'out';
  kinds: readonly DataKind[];
  defaultPolicy?: BackpressurePolicy;
  allowLoopback?: boolean;
}

export type NodeCategory = 'transport' | 'codec' | 'processor' | 'widget' | 'telemetry';

export interface NodeInstanceContext<TConfig = Record<string, unknown>> {
  readonly nodeId: string;
  readonly config: ReadonlySignal<TConfig>;
  readonly sdk: PluginContext;
  updateConfig(patch: Partial<TConfig>): void;
  emit<T>(portId: string, kind: DataKind, payload: T, meta?: Record<string, unknown>, originPacket?: DataPacket): DispatchResult;
  setStatus(status: NodeRuntimeStatus): void;
}

export interface NodeRuntimeStatus {
  state: 'idle' | 'connecting' | 'running' | 'error';
  label?: string;
  detail?: string;
}

export interface NodeInstance {
  /**
   * Synchronous packet sink handler.
   * Return `false` to signal immediate backpressure / rejection (e.g. bounded hardware TX queue full);
   * returning `void` or `true` indicates the callback accepted the packet (hardware I/O may still be async).
   */
  onInput?(portId: string, packet: DataPacket): void | boolean;
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
  /** 可选自定义操作（供 UI/命令调用，如打开串口/启动测速/重配参数） */
  invoke?(action: string, payload?: unknown): unknown | Promise<unknown>;
}

export interface NodeDefinition<TConfig = Record<string, unknown>> {
  type: string;
  category: NodeCategory;
  title: string;
  description?: string;
  icon?: string;
  /**
   * Declarative runtime preference hint (metadata).
   * Built-in codecs honoring `'worker'` spawn dedicated Workers via `sdk.workers`;
   * other plugins run on the main thread unless they explicitly manage their own Worker.
   */
  preferredRuntime?: 'main' | 'worker';
  ports: readonly PortSpec[];
  defaultConfig: TConfig;
  createInstance(ctx: NodeInstanceContext<TConfig>): NodeInstance;
  mountConfigPanel?: MountFn<{
    nodeId: string;
    config: ReadonlySignal<TConfig>;
    status: ReadonlySignal<NodeRuntimeStatus>;
    updateConfig: (patch: Partial<TConfig>) => void;
    invoke: (action: string, payload?: unknown) => Promise<unknown>;
    ctx: PluginContext;
  }>;
}

export interface FlowNodeState {
  id: string;
  type: string;
  title: string;
  x: number;
  y: number;
  config: Record<string, unknown>;
  /**
   * Non-reactive snapshot of node status (for initial render / export).
   * Runtime status updates do NOT republish `flow.graph`; always subscribe via `flow.getNodeStatus(nodeId)`.
   */
  status: NodeRuntimeStatus;
  /** True when created automatically by a widget's shortcut protocol/route binding */
  autoCreated?: boolean;
}

export interface FlowEdge {
  id: string;
  fromNodeId: string;
  fromPort: string;
  toNodeId: string;
  toPort: string;
  policy: BackpressurePolicy;
  throttleMs?: number;
  managedBy?: string;
}

export interface FlowGraphSnapshot {
  nodes: FlowNodeState[];
  edges: FlowEdge[];
}

/**
 * Declarative rendering surface metadata hint.
 * Reflected as `data-render-surface` on widget cards and in plugin docs; widgets mount their own renderer inside `mount()`.
 */
export type RenderSurfaceMode = 'dom' | 'canvas2d' | 'webgl2' | 'webgpu' | 'offscreen';

export type MountFn<TProps = unknown> = (
  container: HTMLElement,
  props: TProps,
) => void | Disposable;

export interface CanvasTab {
  id: string;
  title: string;
}

export interface WidgetInstanceState {
  id: string;
  tabId: string;
  type: string;
  title: string;
  nodeId: string;
  colSpan: number;
  rowSpan: number;
  heightPx?: number;
  config: Record<string, unknown>;
}

export interface WidgetMountProps<TConfig = Record<string, unknown>> {
  widgetId: string;
  nodeId: string;
  title: string;
  config: ReadonlySignal<TConfig>;
  updateConfig: (patch: Partial<TConfig>) => void;
  onPacket: (portId: string, handler: (packet: DataPacket) => void) => Disposable;
  emit: <T>(portId: string, kind: DataKind, payload: T, meta?: Record<string, unknown>) => DispatchResult;
  ctx: PluginContext;
}

export interface WidgetDefinition<TConfig = Record<string, unknown>> {
  type: string;
  title: string;
  description?: string;
  icon?: string;
  renderSurface: RenderSurfaceMode;
  ports: readonly PortSpec[];
  defaultConfig: TConfig;
  defaultSize?: { colSpan: number; rowSpan: number; heightPx?: number };
  mount: MountFn<WidgetMountProps<TConfig>>;
  mountConfigPanel?: MountFn<{
    widgetId: string;
    config: ReadonlySignal<TConfig>;
    updateConfig: (patch: Partial<TConfig>) => void;
    ctx: PluginContext;
  }>;
}

export interface FloatingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FloatingViewState {
  viewId: string;
  rect: FloatingRect;
  zIndex: number;
}

export interface ViewMountProps {
  ctx: PluginContext;
  presentation: 'view' | 'floating';
}

export interface ViewContribution {
  id: string;
  title: string;
  order?: number;
  badge?: () => string | number | undefined;
  supportsFloating?: boolean;
  defaultFloatRect?: FloatingRect;
  mount: MountFn<ViewMountProps>;
}

export interface TransportCardSlotPayload {
  nodeId: string;
  node: FlowNodeState;
  definition: NodeDefinition;
}

export interface SlotContribution<TPayload = any> {
  id: string;
  slot: string;
  order?: number;
  /** Optional contextual capability predicate: only mounts when returning true for the host payload */
  when?: (payload?: TPayload, ctx?: PluginContext) => boolean;
  mount: MountFn<{ ctx: PluginContext; payload?: TPayload }>;
}

export interface ShellMountProps {
  ctx: PluginContext;
}

export interface ShellDefinition {
  id: string;
  title: string;
  declaredSlots: readonly string[];
  mount: MountFn<ShellMountProps>;
}

export interface ThemeManifest {
  id: string;
  name: string;
  colorScheme: 'light' | 'dark' | 'system';
  tokens: Record<string, string>;
  darkTokens?: Record<string, string>;
  stylesheet?: string;
}

export interface CommandContribution {
  id: string;
  title: string;
  shortcut?: string;
  run: (args?: unknown) => void | Promise<void>;
}

export interface RingDescriptor {
  kind: 'shared-byte-ring' | 'local-byte-ring';
  capacity: number;
  policy: BackpressurePolicy;
  buffer?: SharedArrayBuffer;
}

export interface ByteRingWriter {
  readonly isShared: boolean;
  readonly capacity: number;
  readonly policy: BackpressurePolicy;
  write(chunk: Uint8Array): number;
  acquireWriteView(minBytes: number): Uint8Array | null;
  commitWrite(writtenBytes: number): void;
  getFillRatio(): number;
  getUnreadBytes?(): number;
  getDescriptor(): RingDescriptor;
  dispose?(): void;
}

export interface ByteRingReader {
  readonly isShared: boolean;
  readonly availableBytes: number;
  readonly droppedBytes: number;
  readInto(target: Uint8Array): number;
  drain(visitor: (view: Uint8Array) => void, maxBytes?: number): number;
  dispose?(): void;
}

export interface MinMaxBucket {
  min: number;
  max: number;
  hasData: boolean;
}

export interface ChannelRingHandle {
  readonly channelCount: number;
  readonly capacity: number;
  readonly length: number;
  readonly channelIds: readonly string[];
  pushBlock(block: ColumnarBlock): void;
  pushSample(timestamp: number, values: ArrayLike<number>): void;
  sampleMinMax(channelIndex: number, buckets: number, outMin: Float32Array, outMax: Float32Array): number;
  getTimeRange(): { startMs: number; endMs: number } | null;
  sampleMinMaxByTime(
    channelIndex: number,
    startMs: number,
    endMs: number,
    buckets: number,
    outMin: Float32Array,
    outMax: Float32Array,
  ): number;
  clear(): void;
}

export interface MemoryService {
  readonly sharedMemorySupported: boolean;
  readonly sabAllocatedBytes: number;
  readonly bufferPoolHitRatio: number;
  createByteRing(capacityBytes: number, policy?: BackpressurePolicy): {
    writer: ByteRingWriter;
    createReader(): ByteRingReader;
    dispose(): void;
  };
  createChannelRing(channelIds: readonly string[], sampleCapacity: number): ChannelRingHandle;
  acquireBuffer(byteLength: number): ArrayBuffer;
  releaseBuffer(buffer: ArrayBuffer): void;
  allocShared(byteLength: number): SharedArrayBuffer | null;
  releaseShared(buffer: SharedArrayBuffer): void;
}

export interface WasmService {
  load(
    source: string | URL | ArrayBuffer | Uint8Array,
    imports?: WebAssembly.Imports,
    options?: { sharedMemory?: WebAssembly.Memory; cacheKey?: string },
  ): Promise<WebAssembly.WebAssemblyInstantiatedSource>;
}

export interface WebGpuDeviceLike {
  readonly features?: ReadonlySet<string>;
  readonly limits?: Record<string, number>;
  destroy?(): void;
}

export interface WebGpuCanvasContextLike {
  configure(configuration: Record<string, unknown>): void;
  getCurrentTexture(): unknown;
}

export interface SharedGpuViewport {
  readonly kind: 'webgl2' | 'webgpu';
  readonly canvas: HTMLCanvasElement;
  readonly context: WebGL2RenderingContext | WebGpuCanvasContextLike | null;
  dispose(): void;
}

export interface GpuService {
  readonly capabilities: {
    webgl2: boolean;
    webgpu: boolean;
    offscreenCanvas: boolean;
    maxRecommendedContexts: number;
    activeContexts: number;
  };
  acquireSharedViewport(canvas: HTMLCanvasElement, kind: 'webgl2' | 'webgpu'): Promise<SharedGpuViewport>;
  getWebGpuDevice(): Promise<WebGpuDeviceLike | null>;
}

export interface TelemetryNodeMetric {
  rxBytesPerSec: number;
  txBytesPerSec: number;
  packetsPerSec: number;
  processP50Ms: number;
  processP95Ms: number;
  processMaxMs: number;
}

export interface TelemetryEdgeMetric {
  /** Delivered bytes/sec in the last sampling window */
  bytesPerSec: number;
  /** Delivered packets/sec in the last sampling window (excludes dropped events) */
  packetsPerSec: number;
  /** Peak queue/ring fill ratio [0..1] observed in the last window */
  queueFillRatio: number;
  /** Dropped events in the last sampling window */
  windowDroppedCount: number;
  /** Dropped bytes in the last sampling window */
  windowDroppedBytes: number;
  /** Cumulative dropped events since edge creation */
  droppedCount: number;
  /** Cumulative dropped bytes since edge creation */
  droppedBytes: number;
  /** Cumulative backpressure hits since edge creation */
  backpressureHits: number;
}

export interface TelemetrySnapshot {
  timestamp: number;
  mainThread: {
    fps: number;
    frameTimeMs: number;
    longTaskCount: number;
    jsHeapUsedBytes?: number;
    jsHeapTotalBytes?: number;
    jsHeapLimitBytes?: number;
    totalMemoryBytes?: number;
  };
  workers: Record<string, {
    busyRatio: number;
    eventLoopLagMs: number;
    activeNodes: number;
    droppedBytes?: number;
    queueFillRatio?: number;
  }>;
  nodes: Record<string, TelemetryNodeMetric>;
  edges: Record<string, TelemetryEdgeMetric>;
  memory: {
    sabMode: boolean;
    sabAllocatedBytes: number;
    bufferPoolHitRatio: number;
  };
  gpu: {
    activeWebGLContexts: number;
    activeWebGPUViewports: number;
  };
}

export interface InstalledPluginRecord {
  manifest: PluginManifest;
  source: 'builtin' | 'url' | 'file' | 'inline';
  sourceRef?: string;
  enabled: boolean;
  status: 'active' | 'disabled' | 'error';
  error?: string;
}

export interface WorkspaceSnapshot {
  version: number;
  activeShellId: string;
  activeViewId: string;
  drawerOpen?: boolean;
  tabs: CanvasTab[];
  activeTabId: string;
  floatingViews?: FloatingViewState[];
  activeThemeId: string;
  colorScheme: 'system' | 'light' | 'dark';
  language: string;
  graph: FlowGraphSnapshot;
  widgets: WidgetInstanceState[];
}

export interface FlowService {
  readonly graph: ReadonlySignal<FlowGraphSnapshot>;
  readonly nodeDefinitions: ReadonlySignal<readonly NodeDefinition[]>;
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
  ): FlowNodeState;
  removeNode(nodeId: string): void;
  /** Remove a node and await its async stop() and dispose() lifecycle hooks. */
  removeNodeAsync(nodeId: string): Promise<void>;
  renameNode(nodeId: string, title: string): void;
  updateNodePosition(nodeId: string, x: number, y: number): void;
  updateNodeConfig(nodeId: string, patch: Record<string, unknown>): void;
  getNodeConfig<T = Record<string, unknown>>(nodeId: string): T | undefined;
  getNodeConfigSignal<T = Record<string, unknown>>(nodeId: string): ReadonlySignal<T> | undefined;
  getNodeStatus(nodeId: string): ReadonlySignal<NodeRuntimeStatus> | undefined;
  connect(edge: Omit<FlowEdge, 'id'> & { id?: string }): FlowEdge;
  disconnect(edgeId: string): void;
  /** 隐式快捷绑定：自动查找/复用连线，支持在控件内下拉选择直接绑定数据源 */
  bindInput(targetNodeId: string, targetPort: string, sourceNodeId: string, sourcePort: string, options?: { policy?: BackpressurePolicy; managedBy?: string }): FlowEdge;
  unbindManaged(managedBy: string): void;
  /** 原子替换目标输入端口的所有入边（传 null 即断开所有入边），并自动清理因此孤立的托管解析节点 */
  replaceInput(
    targetNodeId: string,
    targetPort: string,
    source: { nodeId: string; portId: string } | null,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): FlowEdge | null;
  /** 原子替换源输出端口的所有出边（传 null 即断开所有出边） */
  replaceOutput(
    sourceNodeId: string,
    sourcePort: string,
    target: { nodeId: string; portId: string } | null,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): FlowEdge | null;
  /** 原子建立「字节源 -> 协议解析器 -> 多通道目标」两段式托管通路（替换目标端口旧入边），不同字节源解析器自动隔离防串包 */
  bindBytesToChannels(
    targetNodeId: string,
    targetPort: string,
    sourceNodeId: string,
    sourcePort: string,
    codecType: string,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): { codecNodeId: string; inEdge: FlowEdge; outEdge: FlowEdge };
  /** 追加一路「字节源 -> 协议解析器 -> 多通道目标」托管通路（保留目标端口其他并行扇入连线） */
  attachBytesToChannels(
    targetNodeId: string,
    targetPort: string,
    sourceNodeId: string,
    sourcePort: string,
    codecType: string,
    options?: { policy?: BackpressurePolicy; managedBy?: string },
  ): { codecNodeId: string; inEdge: FlowEdge; outEdge: FlowEdge };
  cleanupOrphanAutoNodes(): void;
  /** Clean up orphaned auto-created helper nodes and await their async stop()/dispose() hooks. */
  cleanupOrphanAutoNodesAsync(): Promise<void>;
  /** Pause or resume an edge's delivery drain (for real backpressure flow control & testing). */
  setEdgePaused(edgeId: string, paused: boolean): void;
  /** Inspect real live buffer fill ratio [0..1] for an edge. */
  getEdgeFillRatio(edgeId: string): number;
  invokeNode(nodeId: string, action: string, payload?: unknown): Promise<unknown>;
  startNode(nodeId: string): Promise<void>;
  stopNode(nodeId: string): Promise<void>;
  dispatchPacket(sourceNodeId: string, sourcePort: string, kind: DataKind, payload: unknown, meta?: Record<string, unknown>, origin?: DataPacket): DispatchResult;
  subscribeNodeInput(nodeId: string, portId: string, handler: (packet: DataPacket) => void): Disposable;
}

export interface CapabilityCheck {
  key: keyof PluginCapabilities;
  label: string;
  requirement: 'required' | 'optional';
  status: 'supported' | 'degraded' | 'unsupported';
  detail: string;
}

export interface PluginIntrospection {
  pluginId: string;
  nodes: readonly NodeDefinition[];
  widgets: readonly WidgetDefinition[];
  views: readonly ViewContribution[];
  themes: readonly ThemeManifest[];
  shells: readonly ShellDefinition[];
  slots: readonly SlotContribution[];
  capabilities: readonly CapabilityCheck[];
}

export interface LocalizedText {
  en: string;
  'zh-CN'?: string;
  ja?: string;
}

export interface RegistryPluginEntry {
  id: string;
  slug: string;
  tier: 'official' | 'community';
  host: string;
  kind: string;
  version: string;
  apiVersion: number;
  manifestSchemaVersion: number;
  name: string | LocalizedText;
  summary: string | LocalizedText;
  tags: readonly string[];
  author: string;
  repo?: string;
  homepage?: string;
  license?: string;
  manifestUrl: string;
  resolvedManifestUrl: string;
  iconUrl?: string;
  files: Record<string, string>;
  size: number;
  sha256: string;
  hostMeta?: Record<string, unknown>;
}

export interface RegistryIndexDocument {
  registrySchema: number;
  host: string;
  repository?: string;
  generatedAt?: string;
  sourceUrl: string;
  plugins: readonly RegistryPluginEntry[];
}

export interface PluginManagerService {
  readonly plugins: ReadonlySignal<readonly InstalledPluginRecord[]>;
  enable(pluginId: string): Promise<void>;
  disable(pluginId: string): Promise<void>;
  loadFromUrl(url: string): Promise<InstalledPluginRecord>;
  loadFromManifest(
    manifestUrl: string,
    options?: { expectedHashes?: Record<string, string>; persist?: boolean },
  ): Promise<InstalledPluginRecord>;
  fetchRegistry(registryUrl: string): Promise<RegistryIndexDocument>;
  loadFromCode(code: string, name?: string): Promise<InstalledPluginRecord>;
  reload(pluginId: string): Promise<void>;
  uninstall(pluginId: string): Promise<void>;
  inspect(pluginId: string): PluginIntrospection | undefined;
  findOwnerPluginId(kind: 'node' | 'widget' | 'view' | 'theme' | 'shell', idOrType: string): string | undefined;
}

export interface UiService {
  readonly shells: ReadonlySignal<readonly ShellDefinition[]>;
  readonly activeShellId: ReadonlySignal<string>;
  readonly views: ReadonlySignal<readonly ViewContribution[]>;
  readonly activeViewId: ReadonlySignal<string>;
  readonly floatingViews: ReadonlySignal<readonly FloatingViewState[]>;
  readonly tabs: ReadonlySignal<readonly CanvasTab[]>;
  readonly activeTabId: ReadonlySignal<string>;
  readonly drawerOpen: ReadonlySignal<boolean>;
  readonly widgets: ReadonlySignal<readonly WidgetInstanceState[]>;
  readonly widgetDefinitions: ReadonlySignal<readonly WidgetDefinition[]>;
  readonly themes: ReadonlySignal<readonly ThemeManifest[]>;
  readonly commands: ReadonlySignal<readonly CommandContribution[]>;
  readonly activeThemeId: ReadonlySignal<string>;
  readonly colorScheme: ReadonlySignal<'system' | 'light' | 'dark'>;
  readonly language: ReadonlySignal<string>;
  /** All registered UI language codes (e.g. ['zh-CN', 'en-US', ...plugin locales]). */
  readonly availableLanguages: ReadonlySignal<readonly string[]>;
  readonly activeDocPluginId: ReadonlySignal<string | null>;
  readonly activeNodeConfigId: ReadonlySignal<string | null>;
  readonly activeNodeRoutingId: ReadonlySignal<string | null>;
  setActiveShell(shellId: string): void;
  setActiveView(viewId: string): void;
  openFloatingView(viewId: string, rect?: Partial<FloatingRect>): void;
  closeFloatingView(viewId: string): void;
  toggleFloatingView(viewId: string): void;
  focusFloatingView(viewId: string): void;
  updateFloatingViewRect(viewId: string, rect: Partial<FloatingRect>): void;
  setDrawerOpen(open: boolean): void;
  addTab(title?: string, id?: string): CanvasTab;
  removeTab(tabId: string): void;
  /** Remove a tab and await async stop()/dispose() for all widgets and orphaned auto-nodes on that tab. */
  removeTabAsync(tabId: string): Promise<void>;
  renameTab(tabId: string, title: string): void;
  reorderTab(fromTabId: string, toTabId: string): void;
  setActiveTab(tabId: string): void;
  setTheme(themeId: string): void;
  setColorScheme(scheme: 'system' | 'light' | 'dark'): void;
  setLanguage(lang: string): void;
  openPluginDocs(pluginId: string): void;
  closePluginDocs(): void;
  openNodeConfig(nodeId: string): void;
  closeNodeConfig(): void;
  openNodeRouting(nodeId: string): void;
  closeNodeRouting(): void;
  addWidget(type: string, options?: { id?: string; tabId?: string; nodeId?: string; title?: string; config?: Record<string, unknown>; colSpan?: number; rowSpan?: number; heightPx?: number }): WidgetInstanceState;
  removeWidget(widgetId: string): void;
  /** Remove a widget and await its underlying node's async stop() and dispose() hooks. */
  removeWidgetAsync(widgetId: string): Promise<void>;
  reorderWidget(fromWidgetId: string, toWidgetId: string): void;
  updateWidget(widgetId: string, patch: Partial<Pick<WidgetInstanceState, 'title' | 'tabId' | 'colSpan' | 'rowSpan' | 'heightPx' | 'config'>>): void;
  getSlots(slotName: string): ReadonlySignal<readonly SlotContribution[]>;
  showToast(message: string, isError?: boolean): void;
  t(key: string, ...args: unknown[]): string;
}

export interface TelemetryService {
  readonly snapshot: ReadonlySignal<TelemetrySnapshot>;
  recordNodeProcess(nodeId: string, durationMs: number): void;
  recordNodeTraffic(nodeId: string, direction: 'rx' | 'tx', bytes: number): void;
  recordEdgeTraffic(
    edgeId: string,
    bytes: number,
    queueFillRatio?: number,
    dropped?: number,
    backpressure?: boolean,
    droppedBytes?: number,
    deliveredPackets?: number,
  ): void;
  recordWorkerMetric?(workerId: string, metric: {
    busyRatio: number;
    eventLoopLagMs: number;
    activeNodes: number;
    droppedBytes?: number;
    queueFillRatio?: number;
  }): void;
  removeNode?(nodeId: string): void;
  removeEdge?(edgeId: string): void;
  removeWorker?(workerId: string): void;
}

export interface StorageService {
  get<T>(key: string, fallback: T): T;
  set<T>(key: string, value: T): void;
  remove(key: string): void;
  exportWorkspace(): WorkspaceSnapshot;
  importWorkspace(snapshot: WorkspaceSnapshot): Promise<void>;
  saveAutoWorkspace(): void;
  resetWorkspace(): Promise<void>;
}

export interface WorkerHandle {
  readonly id: string;
  readonly port: MessagePort;
  /** Subscribe to runtime Worker `error` / `messageerror` events for crash recovery & supervision. */
  onError?(listener: (error: Error) => void): Disposable;
  terminate(): void;
}

export interface WorkerService {
  spawnFromUrl(url: string, options?: { name?: string }): WorkerHandle;
  spawnFromCode(code: string, options?: { name?: string }): WorkerHandle;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly flow: FlowService;
  readonly ui: UiService;
  readonly plugins: PluginManagerService;
  readonly memory: MemoryService;
  readonly wasm: WasmService;
  readonly gpu: GpuService;
  readonly workers: WorkerService;
  readonly telemetry: TelemetryService;
  readonly storage: StorageService;
  registerNode<TConfig = Record<string, unknown>>(def: NodeDefinition<TConfig>): Disposable;
  registerWidget<TConfig = Record<string, unknown>>(def: WidgetDefinition<TConfig>): Disposable;
  registerView(view: ViewContribution): Disposable;
  registerShell(def: ShellDefinition): Disposable;
  registerSlot<TPayload = any>(contribution: SlotContribution<TPayload>): Disposable;
  registerTheme(theme: ThemeManifest): Disposable;
  registerCommand(command: CommandContribution): Disposable;
  registerI18n(lang: string, messages: Record<string, string | ((...args: any[]) => string)>): Disposable;
  executeCommand(commandId: string, args?: unknown): Promise<void>;
}

export interface WorkerPluginContext {
  readonly pluginId: string;
  readonly memory: MemoryService;
  readonly wasm: WasmService;
  readonly port: MessagePort;
}

export interface PluginModule {
  manifest: PluginManifest;
  setup(ctx: PluginContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

export interface PluginWorkerModule {
  setupWorker(ctx: WorkerPluginContext): void | Promise<void>;
  disposeWorker?(): void | Promise<void>;
}
