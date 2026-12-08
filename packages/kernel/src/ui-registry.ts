import {
  createSignal,
  KernelError,
  type CanvasTab,
  type CommandContribution,
  type Disposable,
  type FloatingRect,
  type FloatingViewState,
  type ReadonlySignal,
  type ShellDefinition,
  type Signal,
  type SlotContribution,
  type ThemeManifest,
  type UiService,
  type ViewContribution,
  type WidgetDefinition,
  type WidgetInstanceState,
} from '@workbench/sdk';
import type { KernelFlowEngine } from './flow-engine.js';

export interface ToastMessage {
  id: number;
  message: string;
  isError: boolean;
}

const VALID_DATA_KINDS = new Set(['bytes', 'channels', 'text', 'json', 'frame', 'event']);
const VALID_RENDER_SURFACES = new Set(['dom', 'canvas2d', 'webgl2', 'webgpu', 'offscreen']);

function assertNonEmptyString(val: unknown, field: string): void {
  if (typeof val !== 'string' || !val.trim()) {
    throw new KernelError('INVALID_CONTRIBUTION', `Contribution field "${field}" must be a non-empty string.`, { field });
  }
}

function assertValidPorts(ports: unknown, owner: string): void {
  if (!Array.isArray(ports)) {
    throw new KernelError('INVALID_CONTRIBUTION', `${owner}: "ports" must be an array.`, { owner });
  }
  const seen = new Set<string>();
  for (const p of ports) {
    if (!p || typeof p !== 'object') {
      throw new KernelError('INVALID_CONTRIBUTION', `${owner}: invalid port entry.`, { owner });
    }
    const spec = p as Record<string, unknown>;
    assertNonEmptyString(spec.id, `${owner}.ports[].id`);
    if (seen.has(spec.id as string)) {
      throw new KernelError('INVALID_CONTRIBUTION', `${owner}: duplicate port id "${String(spec.id)}".`, { owner });
    }
    seen.add(spec.id as string);
    if (spec.direction !== 'in' && spec.direction !== 'out') {
      throw new KernelError('INVALID_CONTRIBUTION', `${owner}: port "${String(spec.id)}" has invalid direction.`, { owner });
    }
    if (!Array.isArray(spec.kinds) || spec.kinds.length === 0 || !spec.kinds.every((k) => VALID_DATA_KINDS.has(String(k)))) {
      throw new KernelError('INVALID_CONTRIBUTION', `${owner}: port "${String(spec.id)}" has invalid kinds.`, { owner });
    }
  }
}

export class KernelUiRegistry implements UiService {
  private readonly shellMap = new Map<string, ShellDefinition>();
  private readonly viewMap = new Map<string, ViewContribution>();
  private readonly widgetDefMap = new Map<string, WidgetDefinition<any>>();
  private readonly themeMap = new Map<string, ThemeManifest>();
  private readonly commandMap = new Map<string, CommandContribution>();
  private readonly slotSignals = new Map<string, Signal<readonly SlotContribution[]>>();
  private readonly slotLists = new Map<string, SlotContribution[]>();
  private readonly i18nStore = new Map<string, Map<string, string | ((...args: any[]) => string)>>();

  private readonly _shells = createSignal<readonly ShellDefinition[]>([]);
  private readonly _activeShellId = createSignal<string>('wb.shell.workbench');
  private readonly _views = createSignal<readonly ViewContribution[]>([]);
  private readonly _activeViewId = createSignal<string>('view.workspace');
  private readonly _floatingViews = createSignal<readonly FloatingViewState[]>([]);
  private readonly _tabs = createSignal<readonly CanvasTab[]>([{ id: 'tab_main', title: '综合工作台' }]);
  private readonly _activeTabId = createSignal<string>('tab_main');
  private readonly _drawerOpen = createSignal<boolean>(true);
  private readonly _widgetDefinitions = createSignal<readonly WidgetDefinition[]>([]);
  private readonly _widgets = createSignal<readonly WidgetInstanceState[]>([]);
  private readonly _themes = createSignal<readonly ThemeManifest[]>([]);
  private readonly _commands = createSignal<readonly CommandContribution[]>([]);
  private readonly _activeThemeId = createSignal<string>('wb.theme.glass');
  private readonly _colorScheme = createSignal<'system' | 'light' | 'dark'>('system');
  private readonly _language = createSignal<string>('zh-CN');
  private readonly _availableLanguages = createSignal<readonly string[]>(['zh-CN', 'en-US']);
  private readonly _activeDocPluginId = createSignal<string | null>(null);
  private readonly _activeNodeConfigId = createSignal<string | null>(null);
  private readonly _activeNodeRoutingId = createSignal<string | null>(null);
  private readonly _toast = createSignal<ToastMessage | null>(null);

  private widgetSeq = 0;
  private tabSeq = 1;
  private toastSeq = 0;
  private floatZSeq = 4000;
  private lastPrimaryViewId = 'view.workspace';
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private themeStyleEl: HTMLStyleElement | null = null;
  private syncingWidgetConfig = false;

  constructor(private readonly flow: KernelFlowEngine) {
    // Keep WidgetInstanceState strictly synchronized when a widget node is removed or reconfigured via FlowService
    this.flow.onNodeRemoved((nodeId) => {
      const current = this._widgets();
      if (current.some((w) => w.nodeId === nodeId)) {
        this._widgets.set(current.filter((w) => w.nodeId !== nodeId));
      }
      if (this._activeNodeConfigId() === nodeId) this._activeNodeConfigId.set(null);
      if (this._activeNodeRoutingId() === nodeId) this._activeNodeRoutingId.set(null);
    });

    this.flow.onNodeConfigUpdated((nodeId, nextConfig) => {
      if (this.syncingWidgetConfig) return;
      const current = this._widgets();
      if (!current.some((w) => w.nodeId === nodeId)) return;
      this._widgets.set(
        current.map((w) => (w.nodeId === nodeId ? { ...w, config: { ...nextConfig } } : w)),
      );
    });
  }

  get shells(): ReadonlySignal<readonly ShellDefinition[]> { return this._shells; }
  get activeShellId(): ReadonlySignal<string> { return this._activeShellId; }
  get views(): ReadonlySignal<readonly ViewContribution[]> { return this._views; }
  get activeViewId(): ReadonlySignal<string> { return this._activeViewId; }
  get floatingViews(): ReadonlySignal<readonly FloatingViewState[]> { return this._floatingViews; }
  get tabs(): ReadonlySignal<readonly CanvasTab[]> { return this._tabs; }
  get activeTabId(): ReadonlySignal<string> { return this._activeTabId; }
  get drawerOpen(): ReadonlySignal<boolean> { return this._drawerOpen; }
  get widgets(): ReadonlySignal<readonly WidgetInstanceState[]> { return this._widgets; }
  get widgetDefinitions(): ReadonlySignal<readonly WidgetDefinition[]> { return this._widgetDefinitions; }
  get themes(): ReadonlySignal<readonly ThemeManifest[]> { return this._themes; }
  get commands(): ReadonlySignal<readonly CommandContribution[]> { return this._commands; }
  get activeThemeId(): ReadonlySignal<string> { return this._activeThemeId; }
  get colorScheme(): ReadonlySignal<'system' | 'light' | 'dark'> { return this._colorScheme; }
  get language(): ReadonlySignal<string> { return this._language; }
  get availableLanguages(): ReadonlySignal<readonly string[]> { return this._availableLanguages; }
  get activeDocPluginId(): ReadonlySignal<string | null> { return this._activeDocPluginId; }
  get activeNodeConfigId(): ReadonlySignal<string | null> { return this._activeNodeConfigId; }
  get activeNodeRoutingId(): ReadonlySignal<string | null> { return this._activeNodeRoutingId; }
  get toast(): ReadonlySignal<ToastMessage | null> { return this._toast; }

  registerShell(def: ShellDefinition): Disposable {
    if (!def || typeof def !== 'object') {
      throw new KernelError('INVALID_CONTRIBUTION', 'Shell definition must be an object.');
    }
    assertNonEmptyString(def.id, 'shell.id');
    assertNonEmptyString(def.title, 'shell.title');
    if (!Array.isArray(def.declaredSlots) || typeof def.mount !== 'function') {
      throw new KernelError('INVALID_CONTRIBUTION', `Shell "${def.id}" must provide declaredSlots[] and mount().`, { id: def.id });
    }
    if (this.shellMap.has(def.id)) {
      throw new KernelError('DUPLICATE_REGISTRATION', `Shell "${def.id}" is already registered.`, { id: def.id });
    }
    this.shellMap.set(def.id, def);
    this._shells.set([...this.shellMap.values()]);
    if (!this.shellMap.has(this._activeShellId())) {
      this._activeShellId.set(def.id);
    }
    return () => {
      if (this.shellMap.get(def.id) === def) {
        this.shellMap.delete(def.id);
        this._shells.set([...this.shellMap.values()]);
      }
    };
  }

  getActiveShell(): ShellDefinition | undefined {
    return this.shellMap.get(this._activeShellId()) ?? this.shellMap.values().next().value;
  }

  registerWidget<TConfig = Record<string, unknown>>(def: WidgetDefinition<TConfig>): Disposable {
    if (!def || typeof def !== 'object') {
      throw new KernelError('INVALID_CONTRIBUTION', 'Widget definition must be an object.');
    }
    assertNonEmptyString(def.type, 'widget.type');
    assertNonEmptyString(def.title, 'widget.title');
    if (typeof def.mount !== 'function') {
      throw new KernelError('INVALID_CONTRIBUTION', `Widget "${def.type}" must provide a mount() function.`, { type: def.type });
    }
    if (!VALID_RENDER_SURFACES.has(def.renderSurface)) {
      throw new KernelError('INVALID_CONTRIBUTION', `Widget "${def.type}" has invalid renderSurface "${String(def.renderSurface)}".`, { type: def.type });
    }
    assertValidPorts(def.ports, `widget:${def.type}`);
    if (def.defaultConfig !== undefined) {
      try {
        structuredClone(def.defaultConfig);
      } catch (err) {
        throw new KernelError(
          'INVALID_CONTRIBUTION',
          `Widget "${def.type}" defaultConfig must be structured-cloneable: ${err instanceof Error ? err.message : String(err)}`,
          { type: def.type },
        );
      }
    }
    if (def.defaultSize) {
      const { colSpan, rowSpan, heightPx } = def.defaultSize;
      if (
        typeof colSpan !== 'number' || !Number.isFinite(colSpan) || colSpan < 1 || colSpan > 12 ||
        typeof rowSpan !== 'number' || !Number.isFinite(rowSpan) || rowSpan < 1 || rowSpan > 12 ||
        (heightPx !== undefined && (typeof heightPx !== 'number' || !Number.isFinite(heightPx) || heightPx < 100 || heightPx > 2400))
      ) {
        throw new KernelError('INVALID_CONTRIBUTION', `Widget "${def.type}" has invalid defaultSize bounds.`, { type: def.type });
      }
    }
    if (this.widgetDefMap.has(def.type)) {
      throw new KernelError('DUPLICATE_REGISTRATION', `Widget type "${def.type}" is already registered.`, { type: def.type });
    }
    const stored = def as WidgetDefinition<any>;
    // Automatically mirror every widget as a Flow Node so widgets participate in multi-directional dataflows.
    const unregNode = this.flow.registerNodeDefinition({
      type: `widget.${def.type}`,
      category: 'widget',
      title: def.title,
      description: def.description,
      icon: def.icon,
      preferredRuntime: 'main',
      ports: def.ports,
      defaultConfig: def.defaultConfig as Record<string, unknown>,
      createInstance: () => ({}),
    });

    this.widgetDefMap.set(def.type, stored);
    this._widgetDefinitions.set([...this.widgetDefMap.values()]);

    return () => {
      unregNode();
      if (this.widgetDefMap.get(def.type) === stored) {
        this.widgetDefMap.delete(def.type);
        this._widgetDefinitions.set([...this.widgetDefMap.values()]);
      }
    };
  }

  getWidgetDefinition(type: string): WidgetDefinition<any> | undefined {
    return this.widgetDefMap.get(type);
  }

  registerSlot(contribution: SlotContribution): Disposable {
    if (!contribution || typeof contribution !== 'object') {
      throw new KernelError('INVALID_CONTRIBUTION', 'Slot contribution must be an object.');
    }
    assertNonEmptyString(contribution.id, 'slot.id');
    assertNonEmptyString(contribution.slot, 'slot.slot');
    if (typeof contribution.mount !== 'function') {
      throw new KernelError('INVALID_CONTRIBUTION', `Slot contribution "${contribution.id}" must provide mount().`, { id: contribution.id });
    }
    const activeShell = this.getActiveShell();
    if (activeShell && activeShell.declaredSlots.length > 0 && !activeShell.declaredSlots.includes(contribution.slot)) {
      console.warn(
        `[UiRegistry] Slot "${contribution.slot}" (id="${contribution.id}") is not declared by active shell "${activeShell.id}".`,
      );
    }
    let list = this.slotLists.get(contribution.slot);
    if (!list) {
      list = [];
      this.slotLists.set(contribution.slot, list);
    }
    if (list.some((item) => item.id === contribution.id)) {
      throw new KernelError(
        'DUPLICATE_REGISTRATION',
        `Slot contribution "${contribution.id}" is already registered in "${contribution.slot}".`,
        { id: contribution.id, slot: contribution.slot },
      );
    }
    list.push(contribution);
    list.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    this.ensureSlotSignal(contribution.slot).set([...list]);

    return () => {
      const current = this.slotLists.get(contribution.slot);
      if (!current) return;
      const idx = current.indexOf(contribution);
      if (idx >= 0) {
        current.splice(idx, 1);
        this.ensureSlotSignal(contribution.slot).set([...current]);
      }
    };
  }

  private ensureSlotSignal(slotName: string): Signal<readonly SlotContribution[]> {
    let sig = this.slotSignals.get(slotName);
    if (!sig) {
      sig = createSignal<readonly SlotContribution[]>(this.slotLists.get(slotName) ?? []);
      this.slotSignals.set(slotName, sig);
    }
    return sig;
  }

  getSlots(slotName: string): ReadonlySignal<readonly SlotContribution[]> {
    return this.ensureSlotSignal(slotName);
  }

  registerTheme(theme: ThemeManifest): Disposable {
    if (this.themeMap.has(theme.id)) {
      throw new KernelError('DUPLICATE_REGISTRATION', `Theme "${theme.id}" is already registered.`, { id: theme.id });
    }
    this.themeMap.set(theme.id, theme);
    this._themes.set([...this.themeMap.values()]);
    if (this._activeThemeId() === theme.id || this.themeMap.size === 1) {
      this._activeThemeId.set(theme.id);
      this.applyActiveTheme();
    }
    return () => {
      if (this.themeMap.get(theme.id) === theme) {
        this.themeMap.delete(theme.id);
        this._themes.set([...this.themeMap.values()]);
        if (this._activeThemeId() === theme.id) {
          const next = this.themeMap.values().next().value;
          if (next) this.setTheme(next.id);
        }
      }
    };
  }

  registerCommand(command: CommandContribution): Disposable {
    if (!command || typeof command !== 'object') {
      throw new KernelError('INVALID_CONTRIBUTION', 'Command contribution must be an object.');
    }
    assertNonEmptyString(command.id, 'command.id');
    assertNonEmptyString(command.title, 'command.title');
    if (typeof command.run !== 'function') {
      throw new KernelError('INVALID_CONTRIBUTION', `Command "${command.id}" must provide a run() function.`, { id: command.id });
    }
    if (this.commandMap.has(command.id)) {
      throw new KernelError('DUPLICATE_REGISTRATION', `Command "${command.id}" is already registered.`, { id: command.id });
    }
    this.commandMap.set(command.id, command);
    this._commands.set([...this.commandMap.values()]);
    return () => {
      if (this.commandMap.get(command.id) === command) {
        this.commandMap.delete(command.id);
        this._commands.set([...this.commandMap.values()]);
      }
    };
  }

  async executeCommand(commandId: string, args?: unknown): Promise<void> {
    const cmd = this.commandMap.get(commandId);
    if (!cmd) throw new Error(`Unknown command: ${commandId}`);
    await cmd.run(args);
  }

  private publishAvailableLanguages(): void {
    const ordered: string[] = ['zh-CN', 'en-US'];
    for (const [lang, dict] of this.i18nStore) {
      if (dict.size > 0 && !ordered.includes(lang)) {
        ordered.push(lang);
      }
    }
    this._availableLanguages.set(ordered);
  }

  registerI18n(lang: string, messages: Record<string, string | ((...args: any[]) => string)>): Disposable {
    let dict = this.i18nStore.get(lang);
    if (!dict) {
      dict = new Map();
      this.i18nStore.set(lang, dict);
    }
    const entries = Object.entries(messages);
    for (const [k, v] of entries) dict.set(k, v);
    this.publishAvailableLanguages();
    return () => {
      for (const [k, v] of entries) {
        if (dict?.get(k) === v) dict.delete(k);
      }
      if (dict && dict.size === 0) {
        this.i18nStore.delete(lang);
      }
      this.publishAvailableLanguages();
    };
  }

  t(key: string, ...args: unknown[]): string {
    const lang = this._language();
    const entry = this.i18nStore.get(lang)?.get(key) ?? this.i18nStore.get('zh-CN')?.get(key);
    if (typeof entry === 'function') return entry(...args);
    return entry ?? key;
  }

  registerView(view: ViewContribution): Disposable {
    if (!view || typeof view !== 'object') {
      throw new KernelError('INVALID_CONTRIBUTION', 'View contribution must be an object.');
    }
    assertNonEmptyString(view.id, 'view.id');
    assertNonEmptyString(view.title, 'view.title');
    if (typeof view.mount !== 'function') {
      throw new KernelError('INVALID_CONTRIBUTION', `View "${view.id}" must provide a mount() function.`, { id: view.id });
    }
    if (this.viewMap.has(view.id)) {
      throw new KernelError('DUPLICATE_REGISTRATION', `View "${view.id}" is already registered.`, { id: view.id });
    }
    this.viewMap.set(view.id, view);
    this.publishViews();
    return () => {
      if (this.viewMap.get(view.id) === view) {
        this.viewMap.delete(view.id);
        this.closeFloatingView(view.id);
        this.publishViews();
        if (this._activeViewId() === view.id) {
          const first = this._views()[0];
          if (first) this._activeViewId.set(first.id);
        }
      }
    };
  }

  private publishViews(): void {
    const sorted = [...this.viewMap.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    this._views.set(sorted);
  }

  setActiveShell(shellId: string): void {
    if (this.shellMap.has(shellId)) {
      this._activeShellId.set(shellId);
    }
  }

  setActiveView(viewId: string): void {
    if (!this.viewMap.has(viewId)) return;
    const prev = this._activeViewId();
    if (prev !== viewId && (prev === 'view.workspace' || prev === 'view.flow')) {
      this.lastPrimaryViewId = prev;
    }
    this._activeViewId.set(viewId);
  }

  openFloatingView(viewId: string, rectOverride?: Partial<FloatingRect>): void {
    const def = this.viewMap.get(viewId);
    if (!def?.supportsFloating) return;
    const existing = this._floatingViews().find((f) => f.viewId === viewId);
    if (existing) {
      this.focusFloatingView(viewId);
      if (rectOverride) this.updateFloatingViewRect(viewId, rectOverride);
      // If user popped out while viewing this view full-screen, return cleanly to previous primary view
      if (this._activeViewId() === viewId && this.viewMap.has(this.lastPrimaryViewId)) {
        this._activeViewId.set(this.lastPrimaryViewId);
      }
      return;
    }

    const base = def.defaultFloatRect ?? { x: 80, y: 88, width: 580, height: 420 };
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const width = Math.min(rectOverride?.width ?? base.width, Math.max(340, vw - 32));
    const height = Math.min(rectOverride?.height ?? base.height, Math.max(260, vh - 80));
    const defaultX = Math.max(16, vw - width - 28);
    const defaultY = Math.max(68, base.y);
    const rect: FloatingRect = {
      x: Math.max(8, Math.min(vw - 120, Math.round(rectOverride?.x ?? defaultX))),
      y: Math.max(8, Math.min(vh - 80, Math.round(rectOverride?.y ?? defaultY))),
      width: Math.round(width),
      height: Math.round(height),
    };

    this._floatingViews.set([...this._floatingViews(), { viewId, rect, zIndex: ++this.floatZSeq }]);
    if (this._activeViewId() === viewId && this.viewMap.has(this.lastPrimaryViewId)) {
      this._activeViewId.set(this.lastPrimaryViewId);
    }
  }

  closeFloatingView(viewId: string): void {
    const list = this._floatingViews();
    if (!list.some((f) => f.viewId === viewId)) return;
    this._floatingViews.set(list.filter((f) => f.viewId !== viewId));
  }

  toggleFloatingView(viewId: string): void {
    if (this._floatingViews().some((f) => f.viewId === viewId)) {
      this.closeFloatingView(viewId);
    } else {
      this.openFloatingView(viewId);
    }
  }

  focusFloatingView(viewId: string): void {
    const nextZ = ++this.floatZSeq;
    this._floatingViews.set(
      this._floatingViews().map((f) => (f.viewId === viewId ? { ...f, zIndex: nextZ } : f)),
    );
  }

  updateFloatingViewRect(viewId: string, patch: Partial<FloatingRect>): void {
    this._floatingViews.set(
      this._floatingViews().map((f) => {
        if (f.viewId !== viewId) return f;
        return {
          ...f,
          rect: {
            x: patch.x !== undefined ? Math.round(patch.x) : f.rect.x,
            y: patch.y !== undefined ? Math.round(patch.y) : f.rect.y,
            width: patch.width !== undefined ? Math.max(320, Math.round(patch.width)) : f.rect.width,
            height: patch.height !== undefined ? Math.max(220, Math.round(patch.height)) : f.rect.height,
          },
        };
      }),
    );
  }

  restoreFloatingViews(list: FloatingViewState[]): void {
    let maxZ = this.floatZSeq;
    const valid = list
      .filter((item) => this.viewMap.get(item.viewId)?.supportsFloating)
      .map((item) => {
        const z = typeof item.zIndex === 'number' && Number.isFinite(item.zIndex)
          ? Math.max(1, Math.min(100000, Math.round(item.zIndex)))
          : ++maxZ;
        if (z > maxZ) maxZ = z;
        return {
          viewId: item.viewId,
          rect: {
            x: Math.round(item.rect.x),
            y: Math.round(item.rect.y),
            width: Math.max(240, Math.min(4096, Math.round(item.rect.width))),
            height: Math.max(180, Math.min(4096, Math.round(item.rect.height))),
          },
          zIndex: z,
        };
      });
    this.floatZSeq = maxZ;
    this._floatingViews.set(valid);
  }

  setDrawerOpen(open: boolean): void {
    this._drawerOpen.set(open);
  }

  addTab(title?: string, id?: string): CanvasTab {
    const existing = id ? this._tabs().find((t) => t.id === id) : undefined;
    if (existing) return existing;
    const existingIds = new Set(this._tabs().map((t) => t.id));
    let nextId = id ?? `tab_${++this.tabSeq}`;
    while (!id && existingIds.has(nextId)) {
      nextId = `tab_${++this.tabSeq}`;
    }
    const m = nextId.match(/_(\d+)$/);
    if (m) {
      const num = Number(m[1]);
      if (Number.isSafeInteger(num) && num > this.tabSeq) this.tabSeq = num;
    }
    const tab: CanvasTab = {
      id: nextId,
      title: title?.trim() || `画布 ${this._tabs().length + 1}`,
    };
    this._tabs.set([...this._tabs(), tab]);
    return tab;
  }

  removeTab(tabId: string): void {
    const list = this._tabs();
    if (list.length <= 1) return;
    if (!list.some((t) => t.id === tabId)) return;

    const toRemove = this._widgets().filter((w) => w.tabId === tabId);
    for (const w of toRemove) {
      this.flow.removeNode(w.nodeId);
    }
    this._widgets.set(this._widgets().filter((w) => w.tabId !== tabId));

    const remaining = list.filter((t) => t.id !== tabId);
    this._tabs.set(remaining);
    if (this._activeTabId() === tabId) {
      this._activeTabId.set(remaining[0].id);
    }
  }

  async removeTabAsync(tabId: string): Promise<void> {
    const list = this._tabs();
    if (list.length <= 1) return;
    if (!list.some((t) => t.id === tabId)) return;

    const toRemove = this._widgets().filter((w) => w.tabId === tabId);
    this._widgets.set(this._widgets().filter((w) => w.tabId !== tabId));

    const remaining = list.filter((t) => t.id !== tabId);
    this._tabs.set(remaining);
    if (this._activeTabId() === tabId) {
      this._activeTabId.set(remaining[0].id);
    }

    if (toRemove.length > 0) {
      await Promise.allSettled(toRemove.map((w) => this.flow.removeNodeAsync(w.nodeId)));
    }
  }

  renameTab(tabId: string, title: string): void {
    const clean = title.trim();
    if (!clean) return;
    this._tabs.set(this._tabs().map((t) => (t.id === tabId ? { ...t, title: clean } : t)));
  }

  reorderTab(fromTabId: string, toTabId: string): void {
    if (fromTabId === toTabId) return;
    const list = [...this._tabs()];
    const fromIdx = list.findIndex((t) => t.id === fromTabId);
    const toIdx = list.findIndex((t) => t.id === toTabId);
    if (fromIdx < 0 || toIdx < 0) return;
    const [moved] = list.splice(fromIdx, 1);
    list.splice(toIdx, 0, moved);
    this._tabs.set(list);
  }

  setActiveTab(tabId: string): void {
    if (this._tabs().some((t) => t.id === tabId)) {
      this._activeTabId.set(tabId);
    }
  }

  restoreTabs(tabs: CanvasTab[], activeTabId?: string): void {
    const valid = tabs.length > 0 ? tabs : [{ id: 'tab_main', title: '综合工作台' }];
    for (const t of valid) {
      const m = t.id.match(/_(\d+)$/);
      if (m) {
        const num = Number(m[1]);
        if (Number.isSafeInteger(num) && num > this.tabSeq) this.tabSeq = num;
      }
    }
    this._tabs.set(valid.map((t) => ({ id: t.id, title: t.title })));
    const nextActive = activeTabId && valid.some((t) => t.id === activeTabId) ? activeTabId : valid[0].id;
    this._activeTabId.set(nextActive);
  }

  setTheme(themeId: string): void {
    if (!this.themeMap.has(themeId)) return;
    this._activeThemeId.set(themeId);
    this.applyActiveTheme();
  }

  setColorScheme(scheme: 'system' | 'light' | 'dark'): void {
    this._colorScheme.set(scheme);
    try {
      localStorage.setItem('wb:color-scheme', scheme);
      localStorage.removeItem('wb-color-scheme');
    } catch { /* ignore */ }
    this.applyActiveTheme();
  }

  setLanguage(lang: string): void {
    this._language.set(lang);
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang;
      document.title = lang.toLowerCase().startsWith('en')
        ? 'YorozuyaKobo DataFlow · Plugin Dataflow Workbench'
        : 'YorozuyaKobo DataFlow · 全插件化数据流工作台';
    }
    try {
      localStorage.setItem('wb:language', lang);
      localStorage.removeItem('wb-language');
    } catch { /* ignore */ }
  }

  openPluginDocs(pluginId: string): void {
    this._activeNodeConfigId.set(null);
    this._activeNodeRoutingId.set(null);
    this._activeDocPluginId.set(pluginId);
  }

  closePluginDocs(): void {
    this._activeDocPluginId.set(null);
  }

  openNodeConfig(nodeId: string): void {
    this._activeDocPluginId.set(null);
    this._activeNodeRoutingId.set(null);
    this._activeNodeConfigId.set(nodeId);
  }

  closeNodeConfig(): void {
    this._activeNodeConfigId.set(null);
  }

  openNodeRouting(nodeId: string): void {
    this._activeDocPluginId.set(null);
    this._activeNodeConfigId.set(null);
    this._activeNodeRoutingId.set(nodeId);
  }

  closeNodeRouting(): void {
    this._activeNodeRoutingId.set(null);
  }

  applyActiveTheme(): void {
    if (typeof document === 'undefined') return;
    const theme = this.themeMap.get(this._activeThemeId());
    if (!theme) return;

    const scheme = this._colorScheme();
    const prefersDark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    const isDark = scheme === 'dark' || (scheme === 'system' && (theme.colorScheme === 'dark' || (theme.colorScheme === 'system' && prefersDark)));

    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    document.documentElement.dataset.skin = theme.id;

    const tokens = isDark && theme.darkTokens ? { ...theme.tokens, ...theme.darkTokens } : theme.tokens;
    for (const [key, value] of Object.entries(tokens)) {
      document.documentElement.style.setProperty(key, value);
    }

    if (!this.themeStyleEl) {
      this.themeStyleEl = document.createElement('style');
      this.themeStyleEl.id = 'wb-active-theme-style';
      document.head.append(this.themeStyleEl);
    }
    this.themeStyleEl.textContent = theme.stylesheet ?? '';
  }

  addWidget(
    type: string,
    options?: {
      id?: string;
      tabId?: string;
      nodeId?: string;
      title?: string;
      config?: Record<string, unknown>;
      colSpan?: number;
      rowSpan?: number;
      heightPx?: number;
    },
  ): WidgetInstanceState {
    const def = this.widgetDefMap.get(type);
    if (!def) throw new Error(`Unknown widget type: ${type}`);

    const existingWidgetIds = new Set(this._widgets().map((w) => w.id));
    if (options?.id && existingWidgetIds.has(options.id)) {
      throw new KernelError('DUPLICATE_REGISTRATION', `Widget ID "${options.id}" already exists.`, { widgetId: options.id });
    }
    let id = options?.id ?? `widget_${++this.widgetSeq}`;
    while (!options?.id && existingWidgetIds.has(id)) {
      id = `widget_${++this.widgetSeq}`;
    }
    const idMatch = id.match(/_(\d+)$/);
    if (idMatch) {
      const num = Number(idMatch[1]);
      if (Number.isSafeInteger(num) && num > this.widgetSeq) this.widgetSeq = num;
    }
    const targetNodeId = options?.nodeId ?? `node_${id}`;
    // Guard against widget nodeId colliding with an existing node of a different type or another widget
    if (this._widgets().some((w) => w.nodeId === targetNodeId)) {
      throw new KernelError(
        'CONFLICTING_NODE_ID',
        `Another widget is already bound to nodeId "${targetNodeId}".`,
        { nodeId: targetNodeId },
      );
    }
    const existingGraphNode = this.flow.graph().nodes.find((n) => n.id === targetNodeId);
    if (existingGraphNode && existingGraphNode.type !== `widget.${type}`) {
      throw new KernelError(
        'CONFLICTING_NODE_ID',
        `Cannot bind widget "${id}" (${type}) to existing node "${targetNodeId}" of type "${existingGraphNode.type}".`,
        { widgetId: id, nodeId: targetNodeId, existingType: existingGraphNode.type },
      );
    }

    const targetTabId = options?.tabId && this._tabs().some((t) => t.id === options.tabId)
      ? options.tabId
      : this._activeTabId();

    let resolvedTitle = options?.title?.trim();
    if (!resolvedTitle) {
      // Generate a unique, clearly numbered instance title based on the canonical widget type title
      const existingTitles = new Set(this._widgets().map((w) => w.title));
      let index = this._widgets().filter((w) => w.type === type).length + 1;
      resolvedTitle = `${def.title} #${index}`;
      while (existingTitles.has(resolvedTitle)) {
        index += 1;
        resolvedTitle = `${def.title} #${index}`;
      }
    }

    const node = this.flow.addNode(`widget.${type}`, {
      id: targetNodeId,
      title: resolvedTitle,
      config: options?.config,
    });

    const instance: WidgetInstanceState = {
      id,
      tabId: targetTabId,
      type,
      title: resolvedTitle,
      nodeId: node.id,
      colSpan: Math.max(3, Math.min(12, Math.round(options?.colSpan ?? def.defaultSize?.colSpan ?? 6))),
      rowSpan: Math.max(1, Math.min(12, Math.round(options?.rowSpan ?? def.defaultSize?.rowSpan ?? 1))),
      heightPx: Math.max(200, Math.min(2000, Math.round(options?.heightPx ?? def.defaultSize?.heightPx ?? 380))),
      config: { ...structuredClone(def.defaultConfig), ...(options?.config ?? {}) },
    };
    this._widgets.set([...this._widgets(), instance]);
    return instance;
  }

  removeWidget(widgetId: string): void {
    const list = this._widgets();
    const target = list.find((w) => w.id === widgetId);
    if (!target) return;
    this._widgets.set(list.filter((w) => w.id !== widgetId));
    this.flow.removeNode(target.nodeId);
  }

  async removeWidgetAsync(widgetId: string): Promise<void> {
    const list = this._widgets();
    const target = list.find((w) => w.id === widgetId);
    if (!target) return;
    this._widgets.set(list.filter((w) => w.id !== widgetId));
    await this.flow.removeNodeAsync(target.nodeId);
  }

  removeWidgetsByType(type: string): void {
    const matching = this._widgets()
      .filter((w) => w.type === type)
      .map((w) => w.id);
    for (const id of matching) {
      this.removeWidget(id);
    }
  }

  async removeWidgetsByTypeAsync(type: string): Promise<void> {
    const matching = this._widgets()
      .filter((w) => w.type === type)
      .map((w) => w.id);
    await Promise.allSettled(matching.map((id) => this.removeWidgetAsync(id)));
  }

  reorderWidget(fromWidgetId: string, toWidgetId: string): void {
    if (fromWidgetId === toWidgetId) return;
    const list = [...this._widgets()];
    const fromIdx = list.findIndex((w) => w.id === fromWidgetId);
    const toIdx = list.findIndex((w) => w.id === toWidgetId);
    if (fromIdx < 0 || toIdx < 0) return;
    const [moved] = list.splice(fromIdx, 1);
    list.splice(toIdx, 0, moved);
    this._widgets.set(list);
  }

  updateWidget(
    widgetId: string,
    patch: Partial<Pick<WidgetInstanceState, 'title' | 'tabId' | 'colSpan' | 'rowSpan' | 'heightPx' | 'config'>>,
  ): void {
    this._widgets.set(
      this._widgets().map((w) => {
        if (w.id !== widgetId) return w;
        const nextTitle = patch.title !== undefined && patch.title.trim() ? patch.title.trim() : w.title;
        if (nextTitle !== w.title) {
          this.flow.renameNode(w.nodeId, nextTitle);
        }
        const nextConfig = patch.config ? { ...w.config, ...patch.config } : w.config;
        if (patch.config) {
          this.syncingWidgetConfig = true;
          try {
            this.flow.updateNodeConfig(w.nodeId, patch.config);
          } finally {
            this.syncingWidgetConfig = false;
          }
        }
        const nextTabId = patch.tabId && this._tabs().some((t) => t.id === patch.tabId) ? patch.tabId : w.tabId;
        const nextColSpan = patch.colSpan !== undefined
          ? Math.max(3, Math.min(12, Math.round(patch.colSpan)))
          : w.colSpan;
        const nextRowSpan = patch.rowSpan !== undefined
          ? Math.max(1, Math.min(12, Math.round(patch.rowSpan)))
          : w.rowSpan;
        const nextHeightPx = patch.heightPx !== undefined
          ? Math.max(200, Math.min(2000, Math.round(patch.heightPx)))
          : w.heightPx;
        return {
          ...w,
          title: nextTitle,
          tabId: nextTabId,
          colSpan: nextColSpan,
          rowSpan: nextRowSpan,
          heightPx: nextHeightPx,
          config: nextConfig,
        };
      }),
    );
  }

  restoreWidgets(widgets: WidgetInstanceState[]): void {
    for (const existing of [...this._widgets()]) {
      this.removeWidget(existing.id);
    }
    for (const w of widgets) {
      if (this.widgetDefMap.has(w.type)) {
        this.addWidget(w.type, {
          id: w.id,
          tabId: w.tabId,
          nodeId: w.nodeId,
          title: w.title,
          config: w.config,
          colSpan: w.colSpan,
          rowSpan: w.rowSpan,
          heightPx: w.heightPx,
        });
      }
    }
  }

  async restoreWidgetsAsync(widgets: WidgetInstanceState[]): Promise<void> {
    await Promise.allSettled([...this._widgets()].map((existing) => this.removeWidgetAsync(existing.id)));
    for (const w of widgets) {
      if (this.widgetDefMap.has(w.type)) {
        this.addWidget(w.type, {
          id: w.id,
          tabId: w.tabId,
          nodeId: w.nodeId,
          title: w.title,
          config: w.config,
          colSpan: w.colSpan,
          rowSpan: w.rowSpan,
          heightPx: w.heightPx,
        });
      }
    }
  }

  showToast(message: string, isError = false): void {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this._toast.set({ id: ++this.toastSeq, message, isError });
    this.toastTimer = setTimeout(() => {
      this._toast.set(null);
    }, 3600);
  }
}
