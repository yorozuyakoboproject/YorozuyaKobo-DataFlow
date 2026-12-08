import {
  KernelError,
  untrack,
  type CommandContribution,
  type Disposable,
  type FlowEdge,
  type FlowNodeState,
  type NodeDefinition,
  type PluginContext,
  type PluginModule,
  type ShellDefinition,
  type SlotContribution,
  type StorageService,
  type ThemeManifest,
  type ViewContribution,
  type WidgetDefinition,
  type WidgetInstanceState,
  type WorkspaceSnapshot,
} from '@workbench/sdk';
import { KernelFlowEngine } from './flow-engine.js';
import { KernelGpuService, KernelMemoryService, KernelWasmService, KernelWorkerService } from './hardware.js';
import { KernelPluginHost } from './plugin-host.js';
import { KernelTelemetry } from './telemetry.js';
import { KernelUiRegistry } from './ui-registry.js';

const CURRENT_SNAPSHOT_VERSION = 2;
const AUTOSAVE_WORKSPACE_KEY = 'workspace-autosave';
const LEGACY_AUTOSAVE_WORKSPACE_KEY = 'workspace-autosave-v7';
const MAX_SNAPSHOT_NODES = 256;
const MAX_SNAPSHOT_EDGES = 1024;
const MAX_SNAPSHOT_WIDGETS = 128;
const MAX_SNAPSHOT_TABS = 32;
const MAX_SNAPSHOT_FLOATING_VIEWS = 16;
const MAX_CONFIG_JSON_BYTES = 128 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_TITLE_LENGTH = 256;

function safeSerializeLength(value: unknown, label: string): number {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') {
      throw new KernelError('INVALID_SNAPSHOT', `${label} 无法序列化为有效 JSON。`, { label });
    }
    return serialized.length;
  } catch (err) {
    if (err instanceof KernelError) throw err;
    throw new KernelError(
      'INVALID_SNAPSHOT',
      `${label} 包含不可序列化的数据（如循环引用或 BigInt）：${err instanceof Error ? err.message : String(err)}`,
      { label },
    );
  }
}

function validateConfigSize(config: Record<string, unknown>, label: string): Record<string, unknown> {
  const size = safeSerializeLength(config, label);
  if (size > MAX_CONFIG_JSON_BYTES) {
    throw new KernelError(
      'INVALID_SNAPSHOT',
      `${label} 配置体积超过上限（${MAX_CONFIG_JSON_BYTES} bytes）。`,
      { label, size },
    );
  }
  try {
    return structuredClone(config);
  } catch (err) {
    throw new KernelError(
      'INVALID_SNAPSHOT',
      `${label} 包含不可克隆对象：${err instanceof Error ? err.message : String(err)}`,
      { label },
    );
  }
}

function validateIdString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_ID_LENGTH) {
    throw new KernelError('INVALID_SNAPSHOT', `字段 ${field} 必须为非空字符串且长度不超过 ${MAX_ID_LENGTH}。`, { field });
  }
  return value;
}

function validateTitleString(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || !value.trim()) return fallback.slice(0, MAX_TITLE_LENGTH);
  if (value.length > MAX_TITLE_LENGTH) {
    throw new KernelError('INVALID_SNAPSHOT', `标题长度超过上限（${MAX_TITLE_LENGTH}）。`);
  }
  return value;
}

/**
 * Validate and migrate a workspace snapshot across schema versions (v1 -> v2).
 * Enforces total size cap, uniqueness, referential integrity, strict policy names (`bounded-fifo` | `ring-overwrite` | `throttle`),
 * clamped/bounded floating view rects & widget geometry, and wraps all clone/JSON errors into `KernelError('INVALID_SNAPSHOT')`.
 */
export function validateAndMigrateWorkspaceSnapshot(raw: unknown): WorkspaceSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new KernelError('INVALID_SNAPSHOT', '工作区快照必须是 JSON 对象。');
  }
  const totalBytes = safeSerializeLength(raw, 'snapshot');
  if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
    throw new KernelError(
      'INVALID_SNAPSHOT',
      `工作区快照总大小超过安全上限（${MAX_SNAPSHOT_TOTAL_BYTES} bytes）。`,
      { size: totalBytes },
    );
  }

  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === 'number' ? obj.version : 1;
  if (!Number.isInteger(version) || version < 1 || version > CURRENT_SNAPSHOT_VERSION) {
    throw new KernelError(
      'INVALID_SNAPSHOT',
      `不支持的工作区快照版本：${String(obj.version)}（当前支持 v1 ~ v${CURRENT_SNAPSHOT_VERSION}）。`,
      { version: obj.version },
    );
  }

  const rawGraph = obj.graph;
  if (!rawGraph || typeof rawGraph !== 'object' || Array.isArray(rawGraph)) {
    throw new KernelError('INVALID_SNAPSHOT', '工作区快照缺少有效的 graph 对象。');
  }
  const gObj = rawGraph as Record<string, unknown>;
  if (!Array.isArray(gObj.nodes) || !Array.isArray(gObj.edges)) {
    throw new KernelError('INVALID_SNAPSHOT', '工作区快照的 graph.nodes 与 graph.edges 必须为数组。');
  }
  if (gObj.nodes.length > MAX_SNAPSHOT_NODES) {
    throw new KernelError('INVALID_SNAPSHOT', `节点数量超过安全上限（${MAX_SNAPSHOT_NODES}）。`);
  }
  if (gObj.edges.length > MAX_SNAPSHOT_EDGES) {
    throw new KernelError('INVALID_SNAPSHOT', `连线数量超过安全上限（${MAX_SNAPSHOT_EDGES}）。`);
  }

  const nodeIds = new Set<string>();
  const nodeTypeById = new Map<string, string>();
  const nodes: FlowNodeState[] = [];
  for (const item of gObj.nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new KernelError('INVALID_SNAPSHOT', 'graph.nodes 包含非法节点项。');
    }
    const n = item as Record<string, unknown>;
    const id = validateIdString(n.id, 'node.id');
    const type = validateIdString(n.type, 'node.type');
    if (nodeIds.has(id)) {
      throw new KernelError('INVALID_SNAPSHOT', `快照中存在重复节点 ID：${id}`, { nodeId: id });
    }
    nodeIds.add(id);
    nodeTypeById.set(id, type);
    const cfg = n.config && typeof n.config === 'object' && !Array.isArray(n.config)
      ? validateConfigSize(n.config as Record<string, unknown>, `node:${id}`)
      : {};
    const x = typeof n.x === 'number' && Number.isFinite(n.x) ? Math.max(-20000, Math.min(20000, n.x)) : 80;
    const y = typeof n.y === 'number' && Number.isFinite(n.y) ? Math.max(-20000, Math.min(20000, n.y)) : 80;
    nodes.push({
      id,
      type,
      title: validateTitleString(n.title, type),
      x,
      y,
      config: cfg,
      status: { state: 'idle' },
      ...(n.autoCreated === true ? { autoCreated: true } : {}),
    });
  }

  // v1 -> v2 migration: default tabs, floatingViews, drawerOpen, activeViewId when absent
  const rawTabs = obj.tabs === undefined ? [{ id: 'tab_main', title: '综合工作台' }] : obj.tabs;
  if (!Array.isArray(rawTabs)) {
    throw new KernelError('INVALID_SNAPSHOT', 'tabs 必须为数组。');
  }
  if (rawTabs.length > MAX_SNAPSHOT_TABS) {
    throw new KernelError('INVALID_SNAPSHOT', `页签数量超过安全上限（${MAX_SNAPSHOT_TABS}）。`);
  }
  const tabIds = new Set<string>();
  const tabs: WorkspaceSnapshot['tabs'] = [];
  for (let idx = 0; idx < rawTabs.length; idx += 1) {
    const t = rawTabs[idx];
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      throw new KernelError('INVALID_SNAPSHOT', 'tabs 包含非法页签项。');
    }
    const tObj = t as Record<string, unknown>;
    const tabId = tObj.id !== undefined ? validateIdString(tObj.id, 'tab.id') : `tab_${idx + 1}`;
    if (tabIds.has(tabId)) {
      throw new KernelError('INVALID_SNAPSHOT', `快照中存在重复页签 ID：${tabId}`, { tabId });
    }
    tabIds.add(tabId);
    tabs.push({
      id: tabId,
      title: validateTitleString(tObj.title, `画布 ${idx + 1}`),
    });
  }
  if (tabs.length === 0) {
    tabs.push({ id: 'tab_main', title: '综合工作台' });
    tabIds.add('tab_main');
  }

  const rawWidgets = obj.widgets === undefined ? [] : obj.widgets;
  if (!Array.isArray(rawWidgets)) {
    throw new KernelError('INVALID_SNAPSHOT', 'widgets 必须为数组。');
  }
  if (rawWidgets.length > MAX_SNAPSHOT_WIDGETS) {
    throw new KernelError('INVALID_SNAPSHOT', `控件数量超过安全上限（${MAX_SNAPSHOT_WIDGETS}）。`);
  }
  const widgetIds = new Set<string>();
  const widgetNodeIds = new Set<string>();
  const widgets: WidgetInstanceState[] = [];
  for (const item of rawWidgets) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new KernelError('INVALID_SNAPSHOT', 'widgets 包含非法控件项。');
    }
    const w = item as Record<string, unknown>;
    const wId = validateIdString(w.id, 'widget.id');
    const wType = validateIdString(w.type, 'widget.type');
    const wNodeId = validateIdString(w.nodeId, 'widget.nodeId');
    if (widgetIds.has(wId)) {
      throw new KernelError('INVALID_SNAPSHOT', `快照中存在重复控件 ID：${wId}`, { widgetId: wId });
    }
    if (widgetNodeIds.has(wNodeId)) {
      throw new KernelError('INVALID_SNAPSHOT', `多个控件绑定了相同的 nodeId：${wNodeId}`, { nodeId: wNodeId });
    }
    const existingNodeType = nodeTypeById.get(wNodeId);
    if (existingNodeType !== undefined && existingNodeType !== `widget.${wType}`) {
      throw new KernelError(
        'INVALID_SNAPSHOT',
        `控件 "${wId}" 的 nodeId "${wNodeId}" 与已有节点类型 "${existingNodeType}" 冲突。`,
        { widgetId: wId, nodeId: wNodeId, existingNodeType },
      );
    }

    const colSpan = w.colSpan === undefined ? 6 : w.colSpan;
    if (typeof colSpan !== 'number' || !Number.isFinite(colSpan) || colSpan < 3 || colSpan > 12) {
      throw new KernelError('INVALID_SNAPSHOT', `控件 "${wId}" 的 colSpan 必须在 3~12 之间。`, { widgetId: wId, colSpan });
    }
    const rowSpan = w.rowSpan === undefined ? 1 : w.rowSpan;
    if (typeof rowSpan !== 'number' || !Number.isFinite(rowSpan) || rowSpan < 1 || rowSpan > 12) {
      throw new KernelError('INVALID_SNAPSHOT', `控件 "${wId}" 的 rowSpan 必须在 1~12 之间。`, { widgetId: wId, rowSpan });
    }
    let heightPx: number | undefined;
    if (w.heightPx !== undefined) {
      if (typeof w.heightPx !== 'number' || !Number.isFinite(w.heightPx) || w.heightPx < 200 || w.heightPx > 2000) {
        throw new KernelError('INVALID_SNAPSHOT', `控件 "${wId}" 的 heightPx 必须在 200~2000 之间。`, { widgetId: wId, heightPx: w.heightPx });
      }
      heightPx = Math.round(w.heightPx);
    }

    widgetIds.add(wId);
    widgetNodeIds.add(wNodeId);

    const cfg = w.config && typeof w.config === 'object' && !Array.isArray(w.config)
      ? validateConfigSize(w.config as Record<string, unknown>, `widget:${wId}`)
      : {};
    widgets.push({
      id: wId,
      tabId: typeof w.tabId === 'string' && tabIds.has(w.tabId) ? w.tabId : tabs[0].id,
      type: wType,
      title: validateTitleString(w.title, wType),
      nodeId: wNodeId,
      colSpan: Math.round(colSpan),
      rowSpan: Math.round(rowSpan),
      heightPx,
      config: cfg,
    });
  }

  // Validate edges including endpoint node existence within snapshot (zero dangling edges!)
  const allSnapshotNodeIds = new Set<string>([...nodeIds, ...widgetNodeIds]);
  const edgeIds = new Set<string>();
  const edges: FlowEdge[] = [];
  for (const item of gObj.edges) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new KernelError('INVALID_SNAPSHOT', 'graph.edges 包含非法连线项。');
    }
    const e = item as Record<string, unknown>;
    const fromNodeId = validateIdString(e.fromNodeId, 'edge.fromNodeId');
    const fromPort = validateIdString(e.fromPort, 'edge.fromPort');
    const toNodeId = validateIdString(e.toNodeId, 'edge.toNodeId');
    const toPort = validateIdString(e.toPort, 'edge.toPort');
    if (!allSnapshotNodeIds.has(fromNodeId) || !allSnapshotNodeIds.has(toNodeId)) {
      throw new KernelError(
        'INVALID_SNAPSHOT',
        `连线引用了快照中不存在的节点：${fromNodeId} -> ${toNodeId}。`,
        { fromNodeId, toNodeId },
      );
    }
    // Strict policy validation: NO legacy 'lossless' compatibility!
    if (e.policy !== 'bounded-fifo' && e.policy !== 'throttle' && e.policy !== 'ring-overwrite') {
      throw new KernelError(
        'INVALID_SNAPSHOT',
        `连线使用了不支持的背压策略 "${String(e.policy)}"（仅支持 bounded-fifo / ring-overwrite / throttle）。`,
        { policy: e.policy },
      );
    }
    const edgeId = e.id !== undefined ? validateIdString(e.id, 'edge.id') : `edge_${edges.length + 1}`;
    if (edgeIds.has(edgeId)) {
      throw new KernelError('INVALID_SNAPSHOT', `快照中存在重复连线 ID：${edgeId}`, { edgeId });
    }
    edgeIds.add(edgeId);
    edges.push({
      id: edgeId,
      fromNodeId,
      fromPort,
      toNodeId,
      toPort,
      policy: e.policy,
      throttleMs: typeof e.throttleMs === 'number' && Number.isFinite(e.throttleMs) && e.throttleMs >= 0 && e.throttleMs <= 60000
        ? e.throttleMs
        : undefined,
      managedBy: typeof e.managedBy === 'string' && e.managedBy.length <= MAX_ID_LENGTH ? e.managedBy : undefined,
    });
  }

  // Strict per-item floatingViews validation with realistic screen/size/zIndex bounds
  const rawFloating = obj.floatingViews === undefined ? [] : obj.floatingViews;
  if (!Array.isArray(rawFloating)) {
    throw new KernelError('INVALID_SNAPSHOT', 'floatingViews 必须为数组。');
  }
  if (rawFloating.length > MAX_SNAPSHOT_FLOATING_VIEWS) {
    throw new KernelError('INVALID_SNAPSHOT', `悬浮窗数量超过安全上限（${MAX_SNAPSHOT_FLOATING_VIEWS}）。`);
  }
  const floatingIds = new Set<string>();
  const floatingViews: NonNullable<WorkspaceSnapshot['floatingViews']> = [];
  for (const item of rawFloating) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new KernelError('INVALID_SNAPSHOT', 'floatingViews 包含非法项。');
    }
    const fv = item as Record<string, unknown>;
    const viewId = validateIdString(fv.viewId, 'floatingView.viewId');
    if (floatingIds.has(viewId)) {
      throw new KernelError('INVALID_SNAPSHOT', `floatingViews 包含重复 viewId：${viewId}`);
    }
    const rect = fv.rect as Record<string, unknown> | undefined;
    if (
      !rect ||
      typeof rect !== 'object' ||
      typeof rect.x !== 'number' || !Number.isFinite(rect.x) || rect.x < -4096 || rect.x > 8192 ||
      typeof rect.y !== 'number' || !Number.isFinite(rect.y) || rect.y < -4096 || rect.y > 8192 ||
      typeof rect.width !== 'number' || !Number.isFinite(rect.width) || rect.width < 240 || rect.width > 4096 ||
      typeof rect.height !== 'number' || !Number.isFinite(rect.height) || rect.height < 180 || rect.height > 4096
    ) {
      throw new KernelError('INVALID_SNAPSHOT', `floatingViews "${viewId}" 的 rect 坐标或尺寸超出安全范围。`);
    }
    const zRaw = fv.zIndex === undefined ? 4000 : fv.zIndex;
    if (typeof zRaw !== 'number' || !Number.isFinite(zRaw) || zRaw < 1 || zRaw > 100000) {
      throw new KernelError('INVALID_SNAPSHOT', `floatingViews "${viewId}" 的 zIndex 超出安全范围（1~100000）。`);
    }
    floatingIds.add(viewId);
    floatingViews.push({
      viewId,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      zIndex: Math.round(zRaw),
    });
  }

  const colorScheme = obj.colorScheme === 'light' || obj.colorScheme === 'dark' || obj.colorScheme === 'system'
    ? obj.colorScheme
    : 'system';

  return {
    version: CURRENT_SNAPSHOT_VERSION,
    activeShellId: typeof obj.activeShellId === 'string' && obj.activeShellId ? obj.activeShellId : 'wb.shell.workbench',
    activeViewId: typeof obj.activeViewId === 'string' && obj.activeViewId ? obj.activeViewId : 'view.workspace',
    drawerOpen: typeof obj.drawerOpen === 'boolean' ? obj.drawerOpen : true,
    tabs,
    activeTabId: typeof obj.activeTabId === 'string' && tabIds.has(obj.activeTabId) ? obj.activeTabId : tabs[0].id,
    floatingViews,
    activeThemeId: typeof obj.activeThemeId === 'string' && obj.activeThemeId ? obj.activeThemeId : 'wb.theme.glass',
    colorScheme,
    language: typeof obj.language === 'string' && obj.language ? obj.language : 'zh-CN',
    graph: { nodes, edges },
    widgets,
  };
}

export class WorkbenchKernel {
  readonly memory: KernelMemoryService;
  readonly wasm: KernelWasmService;
  readonly gpu: KernelGpuService;
  readonly workers: KernelWorkerService;
  readonly telemetry: KernelTelemetry;
  readonly flow: KernelFlowEngine;
  readonly ui: KernelUiRegistry;
  readonly plugins: KernelPluginHost;
  readonly storage: StorageService;

  private shellCleanup: Disposable | null = null;
  private mountedShell: ShellDefinition | null = null;
  private mountSubs: Disposable[] = [];
  private autosaveSubs: Disposable[] = [];
  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private autosavePaused = false;
  private lastStorageErrorToastAt = 0;
  private defaultWorkspaceFactory: (() => void | Promise<void>) | null = null;

  constructor() {
    this.memory = new KernelMemoryService();
    this.wasm = new KernelWasmService();
    this.gpu = new KernelGpuService();
    this.workers = new KernelWorkerService();
    this.telemetry = new KernelTelemetry(this.memory, this.gpu);
    this.flow = new KernelFlowEngine(this.telemetry, this.memory);
    this.ui = new KernelUiRegistry(this.flow);

    this.storage = {
      get: <T>(key: string, fallback: T): T => {
        if (typeof localStorage === 'undefined') return fallback;
        try {
          const raw = localStorage.getItem(`wb:${key}`);
          return raw === null ? fallback : (JSON.parse(raw) as T);
        } catch {
          return fallback;
        }
      },
      set: <T>(key: string, value: T): void => {
        if (typeof localStorage === 'undefined') return;
        try {
          localStorage.setItem(`wb:${key}`, JSON.stringify(value));
        } catch (err) {
          console.warn(`[WorkbenchKernel] Failed to persist storage key "wb:${key}":`, err);
          const now = Date.now();
          if (now - this.lastStorageErrorToastAt > 10000) {
            this.lastStorageErrorToastAt = now;
            this.ui.showToast('本地存储写入失败（可能超出配额），部分配置未能自动保存。', true);
          }
        }
      },
      remove: (key: string): void => {
        if (typeof localStorage === 'undefined') return;
        try {
          localStorage.removeItem(`wb:${key}`);
        } catch { /* ignore */ }
      },
      exportWorkspace: (): WorkspaceSnapshot => ({
        version: 2,
        activeShellId: this.ui.activeShellId(),
        activeViewId: this.ui.activeViewId(),
        drawerOpen: this.ui.drawerOpen(),
        tabs: structuredClone([...this.ui.tabs()]),
        activeTabId: this.ui.activeTabId(),
        floatingViews: structuredClone([...this.ui.floatingViews()]),
        activeThemeId: this.ui.activeThemeId(),
        colorScheme: this.ui.colorScheme(),
        language: this.ui.language(),
        graph: this.flow.exportSnapshot(),
        widgets: structuredClone([...this.ui.widgets()]),
      }),
      importWorkspace: async (rawSnapshot: WorkspaceSnapshot): Promise<void> => {
        // Phase 1: Complete structural + live-registry pre-validation BEFORE mutating any live state (atomic!)
        const snapshot = validateAndMigrateWorkspaceSnapshot(rawSnapshot);
        this.prevalidateSnapshotAgainstRegistry(snapshot);

        const rollbackSnapshot = this.storage.exportWorkspace();
        this.autosavePaused = true;
        try {
          await this.applyValidatedSnapshot(snapshot);
        } catch (err) {
          // Best-effort atomic rollback to previous clean workspace if mid-commit throws unexpectedly
          try {
            await this.applyValidatedSnapshot(rollbackSnapshot);
          } catch (rbErr) {
            console.error('[WorkbenchKernel] Rollback after failed importWorkspace also failed:', rbErr);
          }
          throw err;
        } finally {
          this.autosavePaused = false;
        }
        this.storage.saveAutoWorkspace();
      },
      saveAutoWorkspace: (): void => {
        if (this.autosavePaused) return;
        this.storage.set(AUTOSAVE_WORKSPACE_KEY, this.storage.exportWorkspace());
      },
      resetWorkspace: async (): Promise<void> => {
        this.autosavePaused = true;
        if (this.autosaveTimer) {
          clearTimeout(this.autosaveTimer);
          this.autosaveTimer = null;
        }
        try {
          this.storage.remove(AUTOSAVE_WORKSPACE_KEY);
          this.storage.remove(LEGACY_AUTOSAVE_WORKSPACE_KEY);
          await this.clearWorkspaceState();
          await this.defaultWorkspaceFactory?.();
        } finally {
          this.autosavePaused = false;
        }
      },
    };

    this.flow.setContextFactory((pluginId) => this.createPluginContext(pluginId, []));
    this.plugins = new KernelPluginHost(
      (pluginId, bucket) => this.createPluginContext(pluginId, bucket),
      async ({ nodeTypes, widgetTypes }) => {
        for (const wType of widgetTypes) {
          await this.ui.removeWidgetsByTypeAsync(wType);
        }
        for (const nType of nodeTypes) {
          await this.flow.removeNodesByTypeAsync(nType);
        }
      },
    );

    // Built-in self-bootstrapping Telemetry node registered as a first-class documented kernel plugin.
    this.plugins.registerBuiltin({
      manifest: {
        id: 'wb.kernel.telemetry',
        name: '内核自举性能数据源',
        version: '1.0.0',
        description: '将微内核实时 FPS、帧耗时、总吞吐、丢包数与内存占用作为标准多通道数据源输出。',
        sdkVersion: '^1.0.0',
        runtime: 'main',
        capabilities: { sharedArrayBuffer: 'optional' },
        contributes: { nodes: ['system.telemetry'] },
        docs: {
          summary: '微内核内建的性能指标源节点，让系统自身的运行健康度也能像硬件传感器一样进入多向数据流。',
          usage: [
            '### 如何使用',
            '1. 切换到「多向数据流拓扑」视图，在顶部节点下拉框选择 `[telemetry] 系统性能源` 并点击 `+ 添加节点`。',
            '2. 将其 `性能通道` 端口直接连到「实时多通道示波器」的输入口，即可把 FPS、帧耗时(ms)、总吞吐(KB/s)、丢包数和内存占用(MB)实时画成波形。',
            '3. 或将其 `快照 JSON` 端口连到「数据日志 & 发送终端」，每 250ms 记录一条完整的 JSON 性能快照。',
          ].join('\n'),
          protocol: '通道列式顺序：[ch0: fps, ch1: frameMs, ch2: throughputKBps, ch3: drops, ch4: heapMB]，采样周期 250ms。',
          examples: [
            {
              title: '自举性能波形监控',
              description: '在拓扑视图把 `系统性能源.性能通道` 连到任意示波器节点，边对硬件进行 100kHz 高频压测边观察主线程帧率与吞吐曲线。',
            },
          ],
          notes: [
            '该数据源由微内核低开销聚合采样，不参与高频字节热路径分配。',
            '可在节点配置中设置 `enabled: false` 暂停推送。',
          ],
        },
      },
      setup: (ctx) => {
        ctx.registerI18n('zh-CN', {
          'pluginName.wb.kernel.telemetry': '微内核系统性能源',
          'pluginSummary.wb.kernel.telemetry': '微内核内建的性能指标源节点，让系统自身的运行健康度也能像硬件传感器一样进入多向数据流。',
          'nodeDef.system.telemetry': '系统性能源',
          'port.system.telemetry.channels': '性能通道',
          'port.system.telemetry.snapshot': '快照 JSON',
          'portDesc.system.telemetry.channels': '每 250ms 输出 [FPS, 帧耗时ms, 吞吐KB/s, 丢包数, 堆内存MB] 5 路浮点列式数据。',
          'portDesc.system.telemetry.snapshot': '每 250ms 输出完整的 TelemetrySnapshot JSON 快照。',
        });
        ctx.registerI18n('en-US', {
          'pluginName.wb.kernel.telemetry': 'Kernel System Telemetry',
          'pluginSummary.wb.kernel.telemetry': 'Built-in microkernel telemetry source that streams FPS, frame time, throughput, drops, and heap metrics into the dataflow graph.',
          'nodeDef.system.telemetry': 'System Telemetry',
          'port.system.telemetry.channels': 'Metrics Channels',
          'port.system.telemetry.snapshot': 'Snapshot JSON',
          'portDesc.system.telemetry.channels': 'Emits 5 float channels every 250ms: [FPS, frameMs, throughputKBps, drops, heapMB].',
          'portDesc.system.telemetry.snapshot': 'Emits the full TelemetrySnapshot JSON object every 250ms.',
        });
        ctx.registerNode(this.telemetry.createTelemetryNodeDefinition());
      },
    });
  }

  createPluginContext(pluginId: string, bucket: Disposable[]): PluginContext {
    const track = (d: Disposable): Disposable => {
      bucket.push(d);
      return d;
    };
    return {
      pluginId,
      flow: this.flow,
      ui: this.ui,
      plugins: this.plugins,
      memory: this.memory,
      wasm: this.wasm,
      gpu: this.gpu,
      workers: this.workers,
      telemetry: this.telemetry,
      storage: this.storage,
      registerNode: <TConfig = Record<string, unknown>>(def: NodeDefinition<TConfig>) => {
        const u1 = this.flow.registerNodeDefinition(def);
        const u2 = this.plugins.trackNode(pluginId, def);
        return track(() => { u2(); u1(); });
      },
      registerWidget: <TConfig = Record<string, unknown>>(def: WidgetDefinition<TConfig>) => {
        const u1 = this.ui.registerWidget(def);
        const u2 = this.plugins.trackWidget(pluginId, def);
        return track(() => { u2(); u1(); });
      },
      registerView: (view: ViewContribution) => {
        const u1 = this.ui.registerView(view);
        const u2 = this.plugins.trackView(pluginId, view);
        return track(() => { u2(); u1(); });
      },
      registerShell: (def: ShellDefinition) => {
        const u1 = this.ui.registerShell(def);
        const u2 = this.plugins.trackShell(pluginId, def);
        return track(() => { u2(); u1(); });
      },
      registerSlot: (contribution: SlotContribution) => {
        const u1 = this.ui.registerSlot(contribution);
        const u2 = this.plugins.trackSlot(pluginId, contribution);
        return track(() => { u2(); u1(); });
      },
      registerTheme: (theme: ThemeManifest) => {
        const u1 = this.ui.registerTheme(theme);
        const u2 = this.plugins.trackTheme(pluginId, theme);
        return track(() => { u2(); u1(); });
      },
      registerCommand: (command: CommandContribution) => track(this.ui.registerCommand(command)),
      registerI18n: (lang, messages) => track(this.ui.registerI18n(lang, messages)),
      executeCommand: (commandId, args) => this.ui.executeCommand(commandId, args),
    };
  }

  registerBuiltins(modules: readonly PluginModule[]): void {
    for (const mod of modules) {
      this.plugins.registerBuiltin(mod);
    }
  }

  private prevalidateSnapshotAgainstRegistry(snapshot: WorkspaceSnapshot): void {
    const shells = this.ui.shells();
    if (shells.length > 0 && !shells.some((s) => s.id === snapshot.activeShellId)) {
      throw new KernelError('INVALID_SNAPSHOT', `工作区引用的外壳 "${snapshot.activeShellId}" 未注册。`, {
        activeShellId: snapshot.activeShellId,
      });
    }
    const views = this.ui.views();
    if (views.length > 0 && !views.some((v) => v.id === snapshot.activeViewId)) {
      throw new KernelError('INVALID_SNAPSHOT', `工作区引用的顶层视图 "${snapshot.activeViewId}" 未注册。`, {
        activeViewId: snapshot.activeViewId,
      });
    }
    const themes = this.ui.themes();
    if (themes.length > 0 && !themes.some((t) => t.id === snapshot.activeThemeId)) {
      throw new KernelError('INVALID_SNAPSHOT', `工作区引用的主题 "${snapshot.activeThemeId}" 未注册。`, {
        activeThemeId: snapshot.activeThemeId,
      });
    }
    for (const fv of snapshot.floatingViews ?? []) {
      const def = views.find((v) => v.id === fv.viewId);
      if (!def || !def.supportsFloating) {
        throw new KernelError('INVALID_SNAPSHOT', `悬浮窗 "${fv.viewId}" 未注册或不支持悬浮模式。`, {
          viewId: fv.viewId,
        });
      }
    }

    const typeByNodeId = new Map<string, string>();
    for (const n of snapshot.graph.nodes) {
      if (n.type.startsWith('widget.')) continue;
      if (!this.flow.getNodeDefinition(n.type)) {
        throw new KernelError('INVALID_SNAPSHOT', `工作区包含未注册的节点类型 "${n.type}"（节点 ${n.id}）。`, {
          nodeId: n.id,
          type: n.type,
        });
      }
      typeByNodeId.set(n.id, n.type);
    }

    for (const w of snapshot.widgets) {
      if (!this.ui.getWidgetDefinition(w.type)) {
        throw new KernelError('INVALID_SNAPSHOT', `工作区包含未注册的控件类型 "${w.type}"（控件 ${w.id}）。`, {
          widgetId: w.id,
          type: w.type,
        });
      }
      typeByNodeId.set(w.nodeId, `widget.${w.type}`);
    }

    for (const e of snapshot.graph.edges) {
      const srcType = typeByNodeId.get(e.fromNodeId);
      const dstType = typeByNodeId.get(e.toNodeId);
      if (!srcType || !dstType) {
        throw new KernelError(
          'INVALID_SNAPSHOT',
          `连线 "${e.id}" 引用了不存在的节点：${e.fromNodeId} -> ${e.toNodeId}。`,
          { edgeId: e.id },
        );
      }
      const srcDef = this.flow.getNodeDefinition(srcType);
      const dstDef = this.flow.getNodeDefinition(dstType);
      const srcPort = srcDef?.ports.find((p) => p.id === e.fromPort);
      const dstPort = dstDef?.ports.find((p) => p.id === e.toPort);
      if (!srcPort || srcPort.direction !== 'out') {
        throw new KernelError('INVALID_SNAPSHOT', `连线 "${e.id}" 的源端口 "${e.fromNodeId}:${e.fromPort}" 非法。`, { edgeId: e.id });
      }
      if (!dstPort || dstPort.direction !== 'in') {
        throw new KernelError('INVALID_SNAPSHOT', `连线 "${e.id}" 的目标端口 "${e.toNodeId}:${e.toPort}" 非法。`, { edgeId: e.id });
      }
      if (e.fromNodeId === e.toNodeId && !dstPort.allowLoopback) {
        throw new KernelError('INVALID_SNAPSHOT', `连线 "${e.id}" 包含非法自环。`, { edgeId: e.id });
      }
      if (!srcPort.kinds.some((k) => dstPort.kinds.includes(k))) {
        throw new KernelError('INVALID_SNAPSHOT', `连线 "${e.id}" 的端口数据类型不兼容。`, { edgeId: e.id });
      }
    }
  }

  private async clearWorkspaceState(): Promise<void> {
    this.ui.closeNodeConfig();
    this.ui.closeNodeRouting();
    await Promise.allSettled([...this.ui.widgets()].map((w) => this.ui.removeWidgetAsync(w.id)));
    await this.flow.disposeAllAsync();
    this.ui.restoreFloatingViews([]);
    this.ui.restoreTabs([{ id: 'tab_main', title: '综合工作台' }], 'tab_main');
    this.ui.setActiveView('view.workspace');
    this.ui.setDrawerOpen(true);
    this.ui.setTheme('wb.theme.glass');
    this.ui.setColorScheme('system');
  }

  private async applyValidatedSnapshot(snapshot: WorkspaceSnapshot): Promise<void> {
    this.ui.closeNodeConfig();
    this.ui.closeNodeRouting();
    await Promise.allSettled([...this.ui.widgets()].map((w) => this.ui.removeWidgetAsync(w.id)));
    await this.flow.disposeAllAsync();

    if (snapshot.activeThemeId) this.ui.setTheme(snapshot.activeThemeId);
    if (snapshot.colorScheme) this.ui.setColorScheme(snapshot.colorScheme);
    if (snapshot.language) this.ui.setLanguage(snapshot.language);
    if (snapshot.activeShellId) this.ui.setActiveShell(snapshot.activeShellId);
    if (snapshot.activeViewId) this.ui.setActiveView(snapshot.activeViewId);
    if (typeof snapshot.drawerOpen === 'boolean') this.ui.setDrawerOpen(snapshot.drawerOpen);

    this.ui.restoreTabs(snapshot.tabs, snapshot.activeTabId);
    this.ui.restoreFloatingViews(snapshot.floatingViews ?? []);

    const savedNodeCoords = new Map<string, { x: number; y: number }>();
    for (const n of snapshot.graph.nodes) savedNodeCoords.set(n.id, { x: n.x, y: n.y });

    await this.flow.restoreSnapshot({
      nodes: snapshot.graph.nodes.filter((n) => !n.type.startsWith('widget.')),
      edges: [],
    });
    await this.ui.restoreWidgetsAsync(snapshot.widgets);
    for (const w of snapshot.widgets) {
      const pos = savedNodeCoords.get(w.nodeId);
      if (pos) this.flow.updateNodePosition(w.nodeId, pos.x, pos.y);
    }
    for (const e of snapshot.graph.edges) {
      this.flow.connect(e);
    }
    await this.flow.cleanupOrphanAutoNodesAsync();
  }

  setDefaultWorkspaceFactory(factory: () => void | Promise<void>): void {
    this.defaultWorkspaceFactory = factory;
  }

  async initWorkspace(): Promise<{ restored: boolean }> {
    let saved = this.storage.get<unknown>(AUTOSAVE_WORKSPACE_KEY, null);
    if (!saved) {
      const legacy = this.storage.get<unknown>(LEGACY_AUTOSAVE_WORKSPACE_KEY, null);
      if (legacy) {
        saved = legacy;
        this.storage.remove(LEGACY_AUTOSAVE_WORKSPACE_KEY);
      }
    }
    let restored = false;
    if (saved) {
      try {
        await this.storage.importWorkspace(saved as WorkspaceSnapshot);
        restored = true;
      } catch (err) {
        console.warn('[WorkbenchKernel] Failed to restore saved workspace, cleaning state and falling back to default:', err);
        await this.clearWorkspaceState();
      }
    }
    if (!restored) {
      this.autosavePaused = true;
      try {
        await this.defaultWorkspaceFactory?.();
      } finally {
        this.autosavePaused = false;
      }
    }
    this.enableAutosave();
    return { restored };
  }

  private enableAutosave(): void {
    for (const unsub of this.autosaveSubs.splice(0)) unsub();
    const scheduleSave = () => {
      if (this.autosavePaused) return;
      if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
      this.autosaveTimer = setTimeout(() => {
        this.autosaveTimer = null;
        this.storage.saveAutoWorkspace();
      }, 250);
    };
    this.autosaveSubs = [
      this.ui.tabs.subscribe(scheduleSave),
      this.ui.activeTabId.subscribe(scheduleSave),
      this.ui.activeViewId.subscribe(scheduleSave),
      this.ui.floatingViews.subscribe(scheduleSave),
      this.ui.drawerOpen.subscribe(scheduleSave),
      this.ui.widgets.subscribe(scheduleSave),
      this.ui.activeThemeId.subscribe(scheduleSave),
      this.ui.colorScheme.subscribe(scheduleSave),
      this.flow.graph.subscribe(scheduleSave),
    ];
  }

  async boot(): Promise<void> {
    if (typeof localStorage !== 'undefined') {
      const savedScheme = localStorage.getItem('wb:color-scheme') ?? localStorage.getItem('wb-color-scheme');
      if (savedScheme === 'light' || savedScheme === 'dark' || savedScheme === 'system') {
        this.ui.setColorScheme(savedScheme);
      }
      const savedLang = localStorage.getItem('wb:language') ?? localStorage.getItem('wb-language');
      if (savedLang) {
        this.ui.setLanguage(savedLang);
      }
    }
    this.telemetry.start();
    await this.plugins.enableAllBuiltins();
    await this.plugins.restorePersistedExternalPlugins();
  }

  mount(rootElement: HTMLElement): Disposable {
    this.unmount();
    const rootCtx = this.createPluginContext('kernel.root', []);

    const syncShell = () => {
      const nextShell = this.ui.getActiveShell() ?? null;
      if (nextShell === this.mountedShell) return;

      if (this.shellCleanup) {
        this.shellCleanup();
        this.shellCleanup = null;
      }
      this.mountedShell = nextShell;
      rootElement.replaceChildren();
      if (!nextShell) {
        rootElement.textContent = 'No Shell plugin registered.';
        return;
      }
      const cleanup = untrack(() => nextShell.mount(rootElement, { ctx: rootCtx }));
      this.shellCleanup = typeof cleanup === 'function' ? cleanup : null;
    };

    syncShell();
    this.mountSubs = [
      this.ui.activeShellId.subscribe(syncShell),
      this.ui.shells.subscribe(syncShell),
    ];

    return () => this.unmount();
  }

  unmount(): void {
    for (const unsub of this.mountSubs.splice(0)) unsub();
    this.shellCleanup?.();
    this.shellCleanup = null;
    this.mountedShell = null;
  }

  async dispose(): Promise<void> {
    if (this.autosaveTimer) {
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
    }
    for (const unsub of this.autosaveSubs.splice(0)) unsub();
    this.unmount();
    this.telemetry.stop();
    await this.flow.disposeAllAsync();
    this.workers.disposeAll();
    await this.plugins.disposeAll();
  }
}
