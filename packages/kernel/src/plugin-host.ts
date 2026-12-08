import * as sdkExports from '@workbench/sdk';
import {
  createSignal,
  isSharedArrayBufferAvailable,
  KernelError,
  SDK_VERSION,
  type CapabilityCheck,
  type CapabilityLevel,
  type Disposable,
  type InstalledPluginRecord,
  type NodeDefinition,
  type PluginCapabilities,
  type PluginContext,
  type PluginIntrospection,
  type PluginManagerService,
  type PluginModule,
  type ReadonlySignal,
  type ShellDefinition,
  type SlotContribution,
  type ThemeManifest,
  type ViewContribution,
  type WidgetDefinition,
} from '@workbench/sdk';

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(v: string): Semver | null {
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function cmpSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/** Validate plugin `manifest.sdkVersion` against runtime `SDK_VERSION` (^, ~, >=, exact, *). */
export function isSdkVersionCompatible(range: string, currentVersion = SDK_VERSION): boolean {
  const trimmed = (range || '').trim();
  if (!trimmed || trimmed === '*') return true;
  const cur = parseSemver(currentVersion);
  if (!cur) return true;

  if (trimmed.startsWith('^')) {
    const base = parseSemver(trimmed.slice(1));
    if (!base) return false;
    if (cmpSemver(cur, base) < 0) return false;
    return base.major > 0 ? cur.major === base.major : cur.major === 0 && cur.minor === base.minor;
  }
  if (trimmed.startsWith('~')) {
    const base = parseSemver(trimmed.slice(1));
    if (!base) return false;
    return cmpSemver(cur, base) >= 0 && cur.major === base.major && cur.minor === base.minor;
  }
  if (trimmed.startsWith('>=')) {
    const base = parseSemver(trimmed.slice(2));
    if (!base) return false;
    return cmpSemver(cur, base) >= 0;
  }
  const exact = parseSemver(trimmed);
  return exact ? cmpSemver(cur, exact) === 0 : false;
}

function resolveRequirement(level?: CapabilityLevel): 'required' | 'optional' {
  return level === 'required' ? 'required' : 'optional';
}

interface TrackedContributions {
  nodes: NodeDefinition[];
  widgets: WidgetDefinition[];
  views: ViewContribution[];
  themes: ThemeManifest[];
  shells: ShellDefinition[];
  slots: SlotContribution[];
}

interface PluginEntry {
  module: PluginModule;
  source: 'builtin' | 'url' | 'file' | 'inline';
  sourceRef?: string;
  rawCode?: string;
  enabled: boolean;
  status: 'active' | 'disabled' | 'error';
  error?: string;
  disposables: Disposable[];
  contributions: TrackedContributions;
}

function emptyContributions(): TrackedContributions {
  return { nodes: [], widgets: [], views: [], themes: [], shells: [], slots: [] };
}

function evaluateCapabilities(caps?: PluginCapabilities): CapabilityCheck[] {
  if (!caps) return [];
  const checks: CapabilityCheck[] = [];
  const hasNav = typeof navigator !== 'undefined';

  if (caps.webSerial) {
    const ok = hasNav && 'serial' in navigator;
    const secure = typeof window === 'undefined' ? true : window.isSecureContext;
    const req = resolveRequirement(caps.webSerial);
    checks.push({
      key: 'webSerial',
      label: 'Web Serial API',
      requirement: req,
      status: ok && secure ? 'supported' : req === 'required' ? 'unsupported' : 'degraded',
      detail: ok && secure ? '浏览器已支持串口硬件访问' : '需要桌面版 Chrome/Edge 且运行在 localhost 或 HTTPS 安全上下文',
    });
  }

  if (caps.sharedArrayBuffer) {
    const sabOk = isSharedArrayBufferAvailable();
    const req = caps.sharedArrayBuffer === 'required' ? 'required' : 'optional';
    checks.push({
      key: 'sharedArrayBuffer',
      label: 'SharedArrayBuffer (零拷贝)',
      requirement: req,
      status: sabOk ? 'supported' : req === 'required' ? 'unsupported' : 'degraded',
      detail: sabOk
        ? '已处于跨源隔离环境，启用无锁 SPMC 共享内存'
        : req === 'required'
          ? '未启用 COOP/COEP 跨源隔离'
          : '未启用跨源隔离，自动降级为 Transferable BufferPool',
    });
  }

  if (caps.wasm) {
    const ok = typeof WebAssembly !== 'undefined';
    const req = resolveRequirement(caps.wasm);
    checks.push({
      key: 'wasm',
      label: 'WebAssembly',
      requirement: req,
      status: ok ? 'supported' : req === 'required' ? 'unsupported' : 'degraded',
      detail: ok ? '支持流式 Wasm 加速模块' : '当前环境不支持 WebAssembly',
    });
  }

  if (caps.webgl2) {
    let ok = false;
    if (typeof document !== 'undefined') {
      try { ok = Boolean(document.createElement('canvas').getContext('webgl2')); } catch { ok = false; }
    }
    const req = resolveRequirement(caps.webgl2);
    checks.push({
      key: 'webgl2',
      label: 'WebGL 2',
      requirement: req,
      status: ok ? 'supported' : req === 'required' ? 'unsupported' : 'degraded',
      detail: ok ? '硬件加速渲染可用' : '当前退回 Canvas 2D 软件渲染',
    });
  }

  if (caps.webgpu) {
    const ok = hasNav && 'gpu' in navigator;
    const req = resolveRequirement(caps.webgpu);
    checks.push({
      key: 'webgpu',
      label: 'WebGPU',
      requirement: req,
      status: ok ? 'supported' : req === 'required' ? 'unsupported' : 'degraded',
      detail: ok ? 'WebGPU 设备接口可用' : '浏览器未开启 WebGPU，自动回退 WebGL2/Canvas',
    });
  }

  if (caps.offscreenCanvas) {
    const ok = typeof OffscreenCanvas !== 'undefined';
    const req = resolveRequirement(caps.offscreenCanvas);
    checks.push({
      key: 'offscreenCanvas',
      label: 'OffscreenCanvas',
      requirement: req,
      status: ok ? 'supported' : req === 'required' ? 'unsupported' : 'degraded',
      detail: ok ? '支持离屏 Worker 渲染' : '退回主线程 Canvas 渲染',
    });
  }

  if (caps.opfs) {
    const ok = hasNav && Boolean(navigator.storage && 'getDirectory' in navigator.storage);
    const req = resolveRequirement(caps.opfs);
    checks.push({
      key: 'opfs',
      label: 'OPFS 高速本地存储',
      requirement: req,
      status: ok ? 'supported' : req === 'required' ? 'unsupported' : 'degraded',
      detail: ok ? '支持 Worker 同步高速录盘' : '回退为内存缓冲与浏览器下载导出',
    });
  }

  return checks;
}

const EXTERNAL_PLUGINS_STORAGE_KEY = 'wb:external-plugins';
const LEGACY_EXTERNAL_PLUGINS_KEY = 'wb-external-plugins-v1';

interface PersistedExternalPlugin {
  source: 'url' | 'file' | 'inline';
  sourceRef?: string;
  rawCode?: string;
}

let cachedSdkShimUrl: string | null = null;

export function ensureGlobalSdkBridge(): string {
  const g = globalThis as Record<string, unknown>;
  g.__WORKBENCH_SDK__ = sdkExports;
  if (cachedSdkShimUrl) return cachedSdkShimUrl;
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return '';
  }
  const names = Object.keys(sdkExports).filter((k) => k !== 'default' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k));
  const lines = [
    'const sdk = globalThis.__WORKBENCH_SDK__;',
    ...names.map((name) => `export const ${name} = sdk[${JSON.stringify(name)}];`),
    'export default sdk;',
  ];
  cachedSdkShimUrl = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/javascript' }));
  return cachedSdkShimUrl;
}

function rewriteSdkImports(code: string): string {
  const shimUrl = ensureGlobalSdkBridge();
  if (!shimUrl) return code;
  return code.replace(/^(\s*import\s+[^;\n]*?\s+from\s+)(['"])@workbench\/sdk\2/gm, `$1'${shimUrl}'`);
}

function extractPluginModule(imported: Record<string, unknown>): PluginModule {
  const candidate = (imported.default ?? imported.plugin ?? imported) as Partial<PluginModule> | undefined;
  if (!candidate || typeof candidate !== 'object' || !candidate.manifest?.id || typeof candidate.setup !== 'function') {
    throw new Error('插件模块必须导出包含 manifest.id 和 setup(ctx) 的 PluginModule（default 或 plugin 导出）。');
  }
  return candidate as PluginModule;
}

export class KernelPluginHost implements PluginManagerService {
  private readonly entries = new Map<string, PluginEntry>();
  private readonly _plugins = createSignal<readonly InstalledPluginRecord[]>([]);
  private readonly ownerByNode = new Map<string, string>();
  private readonly ownerByWidget = new Map<string, string>();
  private readonly ownerByView = new Map<string, string>();
  private readonly ownerByTheme = new Map<string, string>();
  private readonly ownerByShell = new Map<string, string>();

  constructor(
    private readonly createScopedContext: (pluginId: string, bucket: Disposable[]) => PluginContext,
    private readonly onPluginDisabling?: (contributions: {
      nodeTypes: readonly string[];
      widgetTypes: readonly string[];
    }) => void | Promise<void>,
  ) {
    ensureGlobalSdkBridge();
  }

  trackNode(pluginId: string, def: NodeDefinition<any>): Disposable {
    const entry = this.entries.get(pluginId);
    entry?.contributions.nodes.push(def);
    this.ownerByNode.set(def.type, pluginId);
    return () => {
      if (this.ownerByNode.get(def.type) === pluginId) this.ownerByNode.delete(def.type);
      if (entry) {
        const idx = entry.contributions.nodes.indexOf(def);
        if (idx >= 0) entry.contributions.nodes.splice(idx, 1);
      }
    };
  }

  trackWidget(pluginId: string, def: WidgetDefinition<any>): Disposable {
    const entry = this.entries.get(pluginId);
    entry?.contributions.widgets.push(def);
    this.ownerByWidget.set(def.type, pluginId);
    this.ownerByNode.set(`widget.${def.type}`, pluginId);
    return () => {
      if (this.ownerByWidget.get(def.type) === pluginId) this.ownerByWidget.delete(def.type);
      if (this.ownerByNode.get(`widget.${def.type}`) === pluginId) this.ownerByNode.delete(`widget.${def.type}`);
      if (entry) {
        const idx = entry.contributions.widgets.indexOf(def);
        if (idx >= 0) entry.contributions.widgets.splice(idx, 1);
      }
    };
  }

  trackView(pluginId: string, view: ViewContribution): Disposable {
    const entry = this.entries.get(pluginId);
    entry?.contributions.views.push(view);
    this.ownerByView.set(view.id, pluginId);
    return () => {
      if (this.ownerByView.get(view.id) === pluginId) this.ownerByView.delete(view.id);
      if (entry) {
        const idx = entry.contributions.views.indexOf(view);
        if (idx >= 0) entry.contributions.views.splice(idx, 1);
      }
    };
  }

  trackTheme(pluginId: string, theme: ThemeManifest): Disposable {
    const entry = this.entries.get(pluginId);
    entry?.contributions.themes.push(theme);
    this.ownerByTheme.set(theme.id, pluginId);
    return () => {
      if (this.ownerByTheme.get(theme.id) === pluginId) this.ownerByTheme.delete(theme.id);
      if (entry) {
        const idx = entry.contributions.themes.indexOf(theme);
        if (idx >= 0) entry.contributions.themes.splice(idx, 1);
      }
    };
  }

  trackShell(pluginId: string, shell: ShellDefinition): Disposable {
    const entry = this.entries.get(pluginId);
    entry?.contributions.shells.push(shell);
    this.ownerByShell.set(shell.id, pluginId);
    return () => {
      if (this.ownerByShell.get(shell.id) === pluginId) this.ownerByShell.delete(shell.id);
      if (entry) {
        const idx = entry.contributions.shells.indexOf(shell);
        if (idx >= 0) entry.contributions.shells.splice(idx, 1);
      }
    };
  }

  trackSlot(pluginId: string, contrib: SlotContribution): Disposable {
    const entry = this.entries.get(pluginId);
    entry?.contributions.slots.push(contrib);
    return () => {
      if (entry) {
        const idx = entry.contributions.slots.indexOf(contrib);
        if (idx >= 0) entry.contributions.slots.splice(idx, 1);
      }
    };
  }

  inspect(pluginId: string): PluginIntrospection | undefined {
    const entry = this.entries.get(pluginId);
    if (!entry) return undefined;
    return {
      pluginId,
      nodes: [...entry.contributions.nodes],
      widgets: [...entry.contributions.widgets],
      views: [...entry.contributions.views],
      themes: [...entry.contributions.themes],
      shells: [...entry.contributions.shells],
      slots: [...entry.contributions.slots],
      capabilities: evaluateCapabilities(entry.module.manifest.capabilities),
    };
  }

  findOwnerPluginId(kind: 'node' | 'widget' | 'view' | 'theme' | 'shell', idOrType: string): string | undefined {
    if (kind === 'node') return this.ownerByNode.get(idOrType);
    if (kind === 'widget') return this.ownerByWidget.get(idOrType);
    if (kind === 'view') return this.ownerByView.get(idOrType);
    if (kind === 'theme') return this.ownerByTheme.get(idOrType);
    return this.ownerByShell.get(idOrType);
  }

  get plugins(): ReadonlySignal<readonly InstalledPluginRecord[]> {
    return this._plugins;
  }

  private publish(): void {
    this._plugins.set(
      [...this.entries.values()].map((e) => ({
        manifest: e.module.manifest,
        source: e.source,
        sourceRef: e.sourceRef,
        enabled: e.enabled,
        status: e.status,
        error: e.error,
      })),
    );
  }

  private persistExternalPlugins(): void {
    if (typeof localStorage === 'undefined') return;
    const external: PersistedExternalPlugin[] = [];
    for (const entry of this.entries.values()) {
      if (entry.source === 'builtin') continue;
      external.push({
        source: entry.source,
        sourceRef: entry.sourceRef,
        rawCode: entry.rawCode,
      });
    }
    try {
      localStorage.setItem(EXTERNAL_PLUGINS_STORAGE_KEY, JSON.stringify(external));
    } catch { /* ignore quota errors */ }
  }

  async restorePersistedExternalPlugins(): Promise<void> {
    if (typeof localStorage === 'undefined') return;
    try {
      let raw = localStorage.getItem(EXTERNAL_PLUGINS_STORAGE_KEY);
      if (!raw) {
        raw = localStorage.getItem(LEGACY_EXTERNAL_PLUGINS_KEY);
        if (raw) {
          localStorage.setItem(EXTERNAL_PLUGINS_STORAGE_KEY, raw);
          localStorage.removeItem(LEGACY_EXTERNAL_PLUGINS_KEY);
        }
      }
      if (!raw) return;
      const list = JSON.parse(raw) as PersistedExternalPlugin[];
      for (const item of list) {
        try {
          if (item.source === 'url' && item.sourceRef) {
            await this.loadFromUrl(item.sourceRef, false);
          } else if (item.rawCode) {
            await this.loadFromCode(item.rawCode, item.sourceRef, false);
          }
        } catch (err) {
          console.warn('[PluginHost] Failed to restore external plugin:', err);
        }
      }
    } catch { /* ignore */ }
  }

  registerBuiltin(mod: PluginModule): void {
    const id = mod.manifest.id;
    if (this.entries.has(id)) return;
    this.entries.set(id, {
      module: mod,
      source: 'builtin',
      enabled: false,
      status: 'disabled',
      disposables: [],
      contributions: emptyContributions(),
    });
    this.publish();
  }

  async enable(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry || entry.status === 'active') return;

    // 1) Enforce SDK semver compatibility before executing setup()
    if (!isSdkVersionCompatible(entry.module.manifest.sdkVersion, SDK_VERSION)) {
      const err = new KernelError(
        'INCOMPATIBLE_SDK_VERSION',
        `插件 "${pluginId}" 要求 SDK ${entry.module.manifest.sdkVersion}，当前运行时 SDK 为 ${SDK_VERSION}。`,
        { pluginId, required: entry.module.manifest.sdkVersion, current: SDK_VERSION },
      );
      entry.enabled = false;
      entry.status = 'error';
      entry.error = err.message;
      this.publish();
      throw err;
    }

    // 2) Enforce required capabilities before loading
    const missingRequired = evaluateCapabilities(entry.module.manifest.capabilities).filter(
      (c) => c.requirement === 'required' && c.status === 'unsupported',
    );
    if (missingRequired.length > 0) {
      const summary = missingRequired.map((c) => `${c.label} (${c.detail})`).join('；');
      const err = new KernelError(
        'MISSING_REQUIRED_CAPABILITY',
        `插件 "${pluginId}" 缺少必需运行能力：${summary}`,
        { pluginId, missing: missingRequired.map((c) => c.key) },
      );
      entry.enabled = false;
      entry.status = 'error';
      entry.error = err.message;
      this.publish();
      throw err;
    }

    const bucket: Disposable[] = [];
    entry.disposables = bucket;
    entry.error = undefined;
    try {
      const ctx = this.createScopedContext(pluginId, bucket);
      await entry.module.setup(ctx);
      entry.enabled = true;
      entry.status = 'active';
    } catch (err) {
      for (const dispose of bucket.splice(0).reverse()) {
        try { dispose(); } catch { /* ignore */ }
      }
      entry.enabled = false;
      entry.status = 'error';
      entry.error = err instanceof Error ? err.message : String(err);
      this.publish();
      throw err;
    }
    this.publish();
  }

  async disable(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry) return;
    const nodeTypes = entry.contributions.nodes.map((n) => n.type);
    const widgetTypes = entry.contributions.widgets.map((w) => w.type);
    try {
      await this.onPluginDisabling?.({ nodeTypes, widgetTypes });
      await entry.module.dispose?.();
    } finally {
      for (const dispose of entry.disposables.splice(0).reverse()) {
        try { dispose(); } catch { /* ignore */ }
      }
      entry.enabled = false;
      entry.status = 'disabled';
      this.publish();
    }
  }

  private assertNotOverridingBuiltin(id: string): void {
    if (this.entries.get(id)?.source === 'builtin') {
      throw new KernelError(
        'DUPLICATE_REGISTRATION',
        `外部插件不能覆盖内置插件 ID "${id}"，请更换唯一 manifest.id。`,
        { pluginId: id },
      );
    }
  }

  async loadFromUrl(url: string, persist = true): Promise<InstalledPluginRecord> {
    const isInlineUrl = url.startsWith('data:') || url.startsWith('blob:');
    const bustUrl = isInlineUrl
      ? url
      : (url.includes('?') ? `${url}&_wb_t=${Date.now()}` : `${url}?_wb_t=${Date.now()}`);
    const imported = (await import(/* @vite-ignore */ bustUrl)) as Record<string, unknown>;
    const mod = extractPluginModule(imported);
    const id = mod.manifest.id;
    this.assertNotOverridingBuiltin(id);
    if (this.entries.has(id)) {
      await this.disable(id);
    }
    this.entries.set(id, {
      module: mod,
      source: 'url',
      sourceRef: url,
      enabled: false,
      status: 'disabled',
      disposables: [],
      contributions: emptyContributions(),
    });
    await this.enable(id);
    if (persist) this.persistExternalPlugins();
    return this._plugins().find((p) => p.manifest.id === id)!;
  }

  async loadFromCode(code: string, name = 'external-plugin.mjs', persist = true): Promise<InstalledPluginRecord> {
    const transformed = rewriteSdkImports(code);
    const blob = new Blob([transformed], { type: 'text/javascript' });
    const blobUrl = URL.createObjectURL(blob);
    let mod: PluginModule;
    try {
      const imported = (await import(/* @vite-ignore */ blobUrl)) as Record<string, unknown>;
      mod = extractPluginModule(imported);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }

    const id = mod.manifest.id;
    this.assertNotOverridingBuiltin(id);
    if (this.entries.has(id)) {
      await this.disable(id);
    }
    this.entries.set(id, {
      module: mod,
      source: 'file',
      sourceRef: name,
      rawCode: code,
      enabled: false,
      status: 'disabled',
      disposables: [],
      contributions: emptyContributions(),
    });
    await this.enable(id);
    if (persist) this.persistExternalPlugins();
    return this._plugins().find((p) => p.manifest.id === id)!;
  }

  async reload(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry) return;
    if (entry.source === 'url' && entry.sourceRef) {
      await this.loadFromUrl(entry.sourceRef, true);
      return;
    }
    if (entry.rawCode) {
      await this.loadFromCode(entry.rawCode, entry.sourceRef, true);
      return;
    }
    await this.disable(pluginId);
    await this.enable(pluginId);
  }

  async uninstall(pluginId: string): Promise<void> {
    const entry = this.entries.get(pluginId);
    if (!entry) return;
    if (entry.source === 'builtin') {
      await this.disable(pluginId);
      return;
    }
    await this.disable(pluginId);
    this.entries.delete(pluginId);
    this.persistExternalPlugins();
    this.publish();
  }

  async enableAllBuiltins(): Promise<void> {
    for (const [id, entry] of this.entries) {
      if (entry.source === 'builtin' && entry.status !== 'active') {
        await this.enable(id);
      }
    }
  }

  async disposeAll(): Promise<void> {
    for (const id of [...this.entries.keys()].reverse()) {
      await this.disable(id);
    }
  }
}
