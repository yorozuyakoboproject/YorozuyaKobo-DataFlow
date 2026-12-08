import { createMemo, createSignal, For, onMount, Show } from 'solid-js';
import {
  DEFAULT_PLUGIN_REGISTRY_URL,
  definePlugin,
  type LocalizedText,
  type RegistryPluginEntry,
  type ViewMountProps,
  type WorkspaceSnapshot,
} from '@workbench/sdk';
import { mountSolid, useI18n, useSdkSignal } from '@workbench/ui-solid';

const REGISTRY_URL_STORAGE_KEY = 'wb:plugin-registry-url';

function pickLocalized(value: string | LocalizedText, isEn: boolean): string {
  if (typeof value === 'string') return value;
  if (isEn) return value.en || value['zh-CN'] || '';
  return value['zh-CN'] || value.en || '';
}

export const PLUGINS_VIEW_ID = 'view.plugins';

const SAMPLE_EXTERNAL_PLUGIN_CODE = `import { definePlugin } from '@workbench/sdk';

export default definePlugin({
  manifest: {
    id: 'ext.demo.numeric-gauge',
    name: '外部演示插件：数字仪表卡',
    version: '1.0.0',
    description: '运行时动态加载的零构建原生 JS 第三方插件示例（不依赖 SolidJS）。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    contributes: { widgets: ['ext-numeric-gauge'] },
    docs: {
      summary: '用不到 40 行纯原生 JavaScript 编写的第三方动态插件，演示外部插件如何无需构建工具直接接入数据流并自带完整说明书。',
      usage: '### 使用方式\\n1. 该插件已自动注册「外部插件 · 数字仪表卡」控件并连入当前多通道数据流。\\n2. 启动虚拟信号源或连接硬件解析流后，卡片会按通道实时刷新最新浮点数值。\\n3. 你可以随时在「插件与工程」视图点击 **停用 / 重载 / 卸载** 验证无泄漏热插拔。',
      examples: [{
        title: '外部单文件插件最小导出结构',
        description: '外部 .mjs 只需默认导出 definePlugin({ manifest, setup }) 即可被工作台识别。',
        snippet: "import { definePlugin } from '@workbench/sdk'; export default definePlugin({ manifest: {...}, setup(ctx) {...} });"
      }],
      notes: ['本插件完全不依赖 SolidJS，通过框架无关的 mount(container, props) 契约挂载并继承所有 --wb-* 皮肤变量。']
    }
  },
  setup(ctx) {
    ctx.registerWidget({
      type: 'ext-numeric-gauge',
      title: '外部插件 · 数字仪表卡',
      renderSurface: 'dom',
      ports: [{ id: 'in', label: '通道输入', description: '接收多通道列式块并提取各通道最新值', direction: 'in', kinds: ['channels'] }],
      defaultConfig: {},
      defaultSize: { colSpan: 4, rowSpan: 1 },
      mount(container, props) {
        container.innerHTML = '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:10px;padding:6px"></div>';
        const grid = container.firstElementChild;
        const unsub = props.onPacket('in', (pkt) => {
          const blk = pkt.payload;
          if (!blk || !blk.columns || !blk.sampleCount) return;
          const last = blk.sampleCount - 1;
          grid.innerHTML = blk.channelIds.map((id, i) => {
            const val = blk.columns[i][last];
            return '<div style="padding:10px;border-radius:10px;border:1px solid var(--wb-border);background:var(--wb-surface-subtle)"><small style="color:var(--wb-muted);display:block">' + id + '</small><strong style="font-size:20px;font-family:var(--wb-font-mono);color:var(--wb-accent)">' + (Number.isFinite(val) ? val.toFixed(3) : '--') + '</strong></div>';
          }).join('');
        });
        return () => unsub();
      }
    });
  }
});`;

function PluginManagerView(props: ViewMountProps) {
  const plugins = useSdkSignal(props.ctx.plugins.plugins);
  const { tx, tOr, isEn } = useI18n(props.ctx);
  const pluginIds = createMemo(
    () => plugins().map((p) => p.manifest.id),
    [],
    { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
  );
  const getPlugin = (id: string) => plugins().find((p) => p.manifest.id === id);
  const [urlInput, setUrlInput] = createSignal('');
  const [loading, setLoading] = createSignal(false);
  const [registryUrl, setRegistryUrl] = createSignal(
    props.ctx.storage.get<string>(REGISTRY_URL_STORAGE_KEY, DEFAULT_PLUGIN_REGISTRY_URL) || DEFAULT_PLUGIN_REGISTRY_URL,
  );
  const [registryPlugins, setRegistryPlugins] = createSignal<readonly RegistryPluginEntry[]>([]);
  const [registryLoading, setRegistryLoading] = createSignal(false);
  const [registryError, setRegistryError] = createSignal<string | null>(null);
  const [installingId, setInstallingId] = createSignal<string | null>(null);
  let fileInputRef: HTMLInputElement | undefined;
  let workspaceInputRef: HTMLInputElement | undefined;

  const refreshRegistry = async (customUrl?: string) => {
    const target = (customUrl ?? registryUrl()).trim() || DEFAULT_PLUGIN_REGISTRY_URL;
    setRegistryLoading(true);
    setRegistryError(null);
    try {
      const doc = await props.ctx.plugins.fetchRegistry(target);
      setRegistryPlugins(doc.plugins);
      props.ctx.storage.set(REGISTRY_URL_STORAGE_KEY, doc.sourceUrl);
      setRegistryUrl(doc.sourceUrl);
    } catch (err) {
      setRegistryError(err instanceof Error ? err.message : String(err));
    } finally {
      setRegistryLoading(false);
    }
  };

  onMount(() => {
    void refreshRegistry();
  });

  const handleInstallFromRegistry = async (entry: RegistryPluginEntry) => {
    setInstallingId(entry.id);
    try {
      const rec = await props.ctx.plugins.loadFromManifest(entry.resolvedManifestUrl, {
        expectedHashes: entry.files,
      });
      const displayName = pickLocalized(entry.name, isEn());
      props.ctx.ui.showToast(
        tx(
          `已完成 SHA-256 校验并安装插件「${displayName}」(${rec.manifest.version})`,
          `SHA-256 verified and installed "${displayName}" (v${rec.manifest.version})`,
        ),
      );
    } catch (err) {
      props.ctx.ui.showToast(
        tx(`安装失败：${err instanceof Error ? err.message : String(err)}`, `Install failed: ${err instanceof Error ? err.message : String(err)}`),
        true,
      );
    } finally {
      setInstallingId(null);
    }
  };

  const handleLoadUrl = async (e: Event) => {
    e.preventDefault();
    const url = urlInput().trim();
    if (!url) return;
    setLoading(true);
    try {
      const rec = await props.ctx.plugins.loadFromUrl(url);
      props.ctx.ui.showToast(tx(`已动态加载插件：${rec.manifest.name}`, `Loaded plugin: ${rec.manifest.name}`));
      setUrlInput('');
    } catch (err) {
      props.ctx.ui.showToast(
        tx(`加载失败：${err instanceof Error ? err.message : String(err)}`, `Load failed: ${err instanceof Error ? err.message : String(err)}`),
        true,
      );
    } finally {
      setLoading(false);
    }
  };

  const handleFileChange = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    setLoading(true);
    try {
      const code = await file.text();
      const rec = await props.ctx.plugins.loadFromCode(code, file.name);
      props.ctx.ui.showToast(tx(`已从本地文件加载插件：${rec.manifest.name}`, `Loaded file plugin: ${rec.manifest.name}`));
    } catch (err) {
      props.ctx.ui.showToast(
        tx(`文件插件加载失败：${err instanceof Error ? err.message : String(err)}`, `File plugin failed: ${err instanceof Error ? err.message : String(err)}`),
        true,
      );
    } finally {
      input.value = '';
      setLoading(false);
    }
  };

  const handleLoadDemoExternal = async () => {
    setLoading(true);
    try {
      const rec = await props.ctx.plugins.loadFromCode(SAMPLE_EXTERNAL_PLUGIN_CODE, 'demo-numeric-gauge.mjs');
      const existing = props.ctx.ui.widgets().find((w) => w.type === 'ext-numeric-gauge');
      if (!existing) {
        const w = props.ctx.ui.addWidget('ext-numeric-gauge');
        const mockOrCodec = props.ctx.flow.graph().nodes.find((n) => n.type === 'codec.binary-frame' || n.type === 'transport.mock');
        if (mockOrCodec) {
          const outPort = mockOrCodec.type === 'codec.binary-frame' ? 'out' : 'channels';
          props.ctx.flow.bindInput(w.nodeId, 'in', mockOrCodec.id, outPort);
        }
      }
      props.ctx.ui.showToast(
        tx(`已动态注入第三方插件「${rec.manifest.name}」并添加到当前画布页签`, `Injected external demo plugin "${rec.manifest.name}" onto current tab`),
      );
    } catch (err) {
      props.ctx.ui.showToast(
        tx(`注入失败：${err instanceof Error ? err.message : String(err)}`, `Injection failed: ${err instanceof Error ? err.message : String(err)}`),
        true,
      );
    } finally {
      setLoading(false);
    }
  };

  const handleExportWorkspace = () => {
    const snapshot = props.ctx.storage.exportWorkspace();
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `workbench-project-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 500);
    props.ctx.ui.showToast(tx('工作区工程 JSON 已导出', 'Exported workspace project JSON'));
  };

  const handleImportWorkspace = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const snap = JSON.parse(await file.text()) as WorkspaceSnapshot;
      await props.ctx.storage.importWorkspace(snap);
      props.ctx.ui.showToast(tx('工作区工程已恢复', 'Restored workspace project'));
    } catch (err) {
      props.ctx.ui.showToast(
        tx(`导入失败：${err instanceof Error ? err.message : String(err)}`, `Import failed: ${err instanceof Error ? err.message : String(err)}`),
        true,
      );
    } finally {
      input.value = '';
    }
  };

  return (
    <div class="wb-plugin-mgr wb-view-page wb-panel">
      <header class="wb-view-page-header">
        <div>
          <h2>{tx('插件与工程管理', 'Plugins & Project Manager')}</h2>
          <p class="wb-muted">
            {tx(
              '管理全部内置与外部第三方插件、查阅接口说明，或导入/导出完整工作区工程快照。',
              'Manage built-in and external ESM plugins, inspect plugin docs, or import/export full workspace snapshots.',
            )}
          </p>
        </div>
        <div class="wb-view-page-actions">
          <input ref={workspaceInputRef} type="file" accept=".json" hidden onChange={handleImportWorkspace} />
          <button type="button" class="wb-btn-secondary" onClick={handleExportWorkspace}>
            {tx('导出工程 JSON', 'Export Project JSON')}
          </button>
          <button type="button" class="wb-btn-ghost" onClick={() => workspaceInputRef?.click()}>
            {tx('导入工程', 'Import Project')}
          </button>
          <button
            type="button"
            class="wb-btn-ghost"
            onClick={() => props.ctx.ui.openPluginDocs('wb.plugin.manager-plugins')}
          >
            {tx('? 说明', '? Docs')}
          </button>
        </div>
      </header>

      <div class="wb-mgr-actions">
        <form
          class="wb-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            void refreshRegistry();
          }}
        >
          <input
            type="url"
            placeholder={tx('在线插件源 URL (https://.../dataflow/registry.json)', 'Plugin Registry URL (https://.../dataflow/registry.json)')}
            value={registryUrl()}
            onInput={(e) => setRegistryUrl(e.currentTarget.value)}
          />
          <button type="submit" class="wb-btn-secondary" disabled={registryLoading()}>
            {registryLoading() ? tx('拉取中…', 'Loading…') : tx('刷新插件市场', 'Refresh Market')}
          </button>
          <Show when={registryUrl() !== DEFAULT_PLUGIN_REGISTRY_URL}>
            <button
              type="button"
              class="wb-btn-ghost"
              onClick={() => {
                setRegistryUrl(DEFAULT_PLUGIN_REGISTRY_URL);
                void refreshRegistry(DEFAULT_PLUGIN_REGISTRY_URL);
              }}
            >
              {tx('恢复官方源', 'Default Source')}
            </button>
          </Show>
        </form>

        <Show when={registryError()}>
          {(err) => (
            <p class="wb-inline-error">
              {tx(`在线插件市场拉取失败：${err()}`, `Registry fetch failed: ${err()}`)}
            </p>
          )}
        </Show>

        <Show when={registryPlugins().length > 0}>
          <div class="wb-plugin-list">
            <For each={registryPlugins()}>
              {(entry) => {
                const installed = () => getPlugin(entry.id);
                const sameVersion = () => installed()?.manifest.version === entry.version;
                return (
                  <div class="wb-plugin-item">
                    <div class="wb-plugin-meta">
                      <div class="wb-plugin-title-row">
                        <strong>{pickLocalized(entry.name, isEn())}</strong>
                        <span class={`wb-badge ${entry.tier === 'official' ? 'is-ext' : ''}`}>
                          {entry.tier === 'official' ? tx('官方源', 'Official') : tx('社区源', 'Community')}
                        </span>
                        <span class="wb-badge wb-mono">SHA-256</span>
                        <span class="wb-muted wb-mono">v{entry.version}</span>
                      </div>
                      <p class="wb-muted">{pickLocalized(entry.summary, isEn())}</p>
                    </div>
                    <div class="wb-plugin-ops">
                      <button
                        type="button"
                        class="wb-btn-primary"
                        disabled={installingId() === entry.id}
                        onClick={() => void handleInstallFromRegistry(entry)}
                      >
                        {installingId() === entry.id
                          ? tx('校验安装中…', 'Installing…')
                          : sameVersion()
                            ? tx('重新安装', 'Reinstall')
                            : installed()
                              ? tx('更新', 'Update')
                              : tx('安装', 'Install')}
                      </button>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        <form class="wb-url-form" onSubmit={handleLoadUrl}>
          <input
            type="url"
            placeholder={tx('输入外部插件 manifest.json 或 ESM 脚本 URL', 'Enter external manifest.json or ESM plugin URL')}
            value={urlInput()}
            onInput={(e) => setUrlInput(e.currentTarget.value)}
          />
          <button type="submit" class="wb-btn-primary" disabled={loading()}>
            {tx('加载 URL', 'Load URL')}
          </button>
        </form>

        <div class="wb-mgr-btn-row">
          <input ref={fileInputRef} type="file" accept=".js,.mjs" hidden onChange={handleFileChange} />
          <button type="button" class="wb-btn-secondary" disabled={loading()} onClick={() => fileInputRef?.click()}>
            {tx('导入本地 .mjs 插件', 'Import Local .mjs Plugin')}
          </button>
          <button type="button" class="wb-btn-secondary" disabled={loading()} onClick={handleLoadDemoExternal}>
            {tx('一键体验：热加载外部仪表卡插件', 'Demo: Hot-Load External Gauge Plugin')}
          </button>
        </div>
      </div>

      <div class="wb-plugin-list wb-plugin-list-full">
        <For each={pluginIds()}>
          {(id) => (
            <Show when={getPlugin(id)}>
              {(rec) => (
                <div class="wb-plugin-item">
                  <div class="wb-plugin-meta">
                    <div class="wb-plugin-title-row">
                      <strong>{tOr(`pluginName.${rec().manifest.id}`, rec().manifest.name)}</strong>
                      <span class={`wb-badge ${rec().source === 'builtin' ? '' : 'is-ext'}`}>
                        {rec().source === 'builtin'
                          ? tx('内置', 'Built-in')
                          : rec().source === 'url'
                            ? tx('外部 URL', 'External URL')
                            : tx('外部文件', 'External File')}
                      </span>
                      <span class="wb-badge wb-mono">{rec().manifest.runtime}</span>
                      <span class="wb-muted wb-mono">v{rec().manifest.version}</span>
                    </div>
                    <p class="wb-muted">
                      {tOr(`pluginSummary.${rec().manifest.id}`, rec().manifest.description ?? rec().manifest.id)}
                    </p>
                    <Show when={rec().error}>
                      <p class="wb-inline-error">{rec().error}</p>
                    </Show>
                  </div>

                  <div class="wb-plugin-ops">
                    <button
                      type="button"
                      class="wb-btn-ghost"
                      title={tx('查看该插件的详细说明、端口规格与使用示例', 'View plugin documentation, port specs, and examples')}
                      onClick={() => props.ctx.ui.openPluginDocs(rec().manifest.id)}
                    >
                      {tx('说明', 'Docs')}
                    </button>
                    <button
                      type="button"
                      class={`wb-btn-ghost ${rec().status === 'active' ? 'is-active' : ''}`}
                      onClick={() => {
                        if (rec().status === 'active') void props.ctx.plugins.disable(rec().manifest.id);
                        else void props.ctx.plugins.enable(rec().manifest.id);
                      }}
                    >
                      {rec().status === 'active' ? tx('停用', 'Disable') : tx('启用', 'Enable')}
                    </button>
                    <Show when={rec().source !== 'builtin'}>
                      <button
                        type="button"
                        class="wb-btn-ghost"
                        onClick={() => void props.ctx.plugins.reload(rec().manifest.id)}
                      >
                        {tx('重载', 'Reload')}
                      </button>
                      <button
                        type="button"
                        class="wb-btn-ghost is-danger"
                        onClick={() => void props.ctx.plugins.uninstall(rec().manifest.id)}
                      >
                        {tx('卸载', 'Uninstall')}
                      </button>
                    </Show>
                  </div>
                </div>
              )}
            </Show>
          )}
        </For>
      </div>
    </div>
  );
}

export const managerPluginsPlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.manager-plugins',
    name: '插件与工程管理器',
    version: '1.0.0',
    description: '独立顶层视图：提供插件热插拔管理、外部脚本动态加载、说明书查阅与工程快照导入导出。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    contributes: {
      views: [PLUGINS_VIEW_ID],
    },
    docs: {
      summary: '独立于业务画布之外的顶层扩展与工程管理中心：管理内置及外部第三方插件的启停、重载、卸载与说明书查阅，并支持完整工作区 JSON 导入导出。',
      usage: [
        '### 动态加载外部插件的三种方式',
        '1. **导入本地 `.mjs` / `.js` 文件**：自动转为同源 Blob URL 加载并持久化到本地存储，刷新页面自动恢复。',
        '2. **输入远程 HTTPS ESM URL**：支持跨源直接加载与一键热重载（自动附加时间戳破除浏览器模块缓存）。',
        '3. **一键演示**：点击「一键体验：热加载外部仪表卡插件」立即体验完整的第三方插件运行时注入、自动连线与热卸载。',
        '',
        '### 工程持久化',
        '- 点击 **导出工程 JSON** 会保存当前全部多页签画布、悬浮窗坐标、节点位置、连线拓扑、控件配置、皮肤与主题设置；点 **导入工程** 可一键还原整套调试环境。',
      ].join('\n'),
      examples: [
        {
          title: '外部插件引入 SDK 写法',
          description: '宿主会自动将 `@workbench/sdk` 桥接到运行时同源 Shim，外部插件可直接标准 import：',
          snippet: "import { definePlugin, bytesToHex } from '@workbench/sdk';",
        },
      ],
      notes: [
        '本管理中心作为顶层同级视图运行，不再占用业务画布页签，也不会在数据流拓扑图中产生无端口节点。',
        '停用或卸载插件时，微内核会自动清理该插件注册的全部节点、控件、视图、主题、插槽与命令资源。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'view.view.plugins': '插件与工程',
      'pluginName.wb.plugin.manager-plugins': '插件与工程管理器',
      'pluginSummary.wb.plugin.manager-plugins': '独立顶层视图：提供插件热插拔管理、外部脚本动态加载、说明书查阅与工程快照导入导出。',
      'pluginName.ext.demo.numeric-gauge': '外部演示插件：数字仪表卡',
      'pluginSummary.ext.demo.numeric-gauge': '运行时动态加载的零构建原生 JS 第三方插件示例（不依赖 SolidJS）。',
      'widgetDef.ext-numeric-gauge': '外部插件 · 数字仪表卡',
      'text.外部插件': '外部插件',
      'text.数字仪表卡': '数字仪表卡',
    });
    ctx.registerI18n('en-US', {
      'view.view.plugins': 'Plugins & Project',
      'pluginName.wb.plugin.manager-plugins': 'Plugin & Project Manager',
      'pluginSummary.wb.plugin.manager-plugins': 'Top-level extension and project hub for hot-loading external ESM plugins, viewing docs, and importing/exporting snapshots.',
      'pluginName.ext.demo.numeric-gauge': 'External Demo Plugin: Numeric Gauge',
      'pluginSummary.ext.demo.numeric-gauge': 'Zero-build vanilla JS external plugin dynamically hot-loaded at runtime (no SolidJS dependency).',
      'widgetDef.ext-numeric-gauge': 'External Plugin · Numeric Gauge',
      'text.外部插件': 'External Plugin',
      'text.数字仪表卡': 'Numeric Gauge',
    });
    ctx.registerView({
      id: PLUGINS_VIEW_ID,
      title: '插件与工程',
      order: 40,
      badge: () => ctx.plugins.plugins().filter((p) => p.status === 'active').length,
      mount: mountSolid(PluginManagerView),
    });
  },
});

export default managerPluginsPlugin;
