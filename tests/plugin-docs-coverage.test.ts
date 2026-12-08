import { describe, expect, it } from 'vitest';
import { localizeKnownText } from '@workbench/sdk';
import { WorkbenchKernel } from '@workbench/kernel';
import { themeGlassPlugin } from '@workbench/plugin-theme-glass';
import { transportSerialPlugin } from '@workbench/plugin-transport-serial';
import { transportMockPlugin } from '@workbench/plugin-transport-mock';
import { toolLoopbackPlugin } from '@workbench/plugin-tool-loopback';
import { codecStreamsPlugin } from '@workbench/plugin-codec-streams';
import { widgetTerminalPlugin } from '@workbench/plugin-widget-terminal';
import { widgetScopePlugin } from '@workbench/plugin-widget-scope';
import { widgetControlsPlugin } from '@workbench/plugin-widget-controls';
import { managerPerfPlugin } from '@workbench/plugin-manager-perf';
import { managerPluginsPlugin } from '@workbench/plugin-manager-plugins';
import { shellWorkbenchPlugin } from '@workbench/plugin-shell-workbench';

const ALL_BUILTIN_PLUGINS = [
  themeGlassPlugin,
  transportSerialPlugin,
  transportMockPlugin,
  toolLoopbackPlugin,
  codecStreamsPlugin,
  widgetTerminalPlugin,
  widgetScopePlugin,
  widgetControlsPlugin,
  managerPerfPlugin,
  managerPluginsPlugin,
  shellWorkbenchPlugin,
];

describe('Plugin documentation coverage & runtime introspection', () => {
  it('enforces complete manifest.docs and port descriptions on all built-in plugins', async () => {
    const kernel = new WorkbenchKernel();
    kernel.registerBuiltins(ALL_BUILTIN_PLUGINS);
    await kernel.boot();

    const records = kernel.plugins.plugins();
    // 11 official built-in plugins + 1 kernel self-bootstrapping telemetry plugin
    expect(records.length).toBe(ALL_BUILTIN_PLUGINS.length + 1);

    for (const rec of records) {
      const docs = rec.manifest.docs;
      expect(docs, `Plugin ${rec.manifest.id} must define manifest.docs`).toBeDefined();
      expect(docs!.summary.trim().length, `${rec.manifest.id} docs.summary`).toBeGreaterThan(8);
      expect(docs!.usage.trim().length, `${rec.manifest.id} docs.usage`).toBeGreaterThan(16);
      expect(docs!.examples?.length ?? 0, `${rec.manifest.id} docs.examples`).toBeGreaterThan(0);

      const spec = kernel.plugins.inspect(rec.manifest.id);
      expect(spec, `Plugin ${rec.manifest.id} must be inspectable`).toBeDefined();

      for (const node of spec!.nodes) {
        for (const port of node.ports) {
          expect(port.description?.trim().length ?? 0, `${node.type}.${port.id} description`).toBeGreaterThan(0);
        }
      }
      for (const widget of spec!.widgets) {
        for (const port of widget.ports) {
          expect(port.description?.trim().length ?? 0, `widget.${widget.type}.${port.id} description`).toBeGreaterThan(0);
        }
      }
    }

    await kernel.dispose();
  });

  it('maps nodes, widgets, themes, and shells back to owning plugins and opens doc drawer state', async () => {
    const kernel = new WorkbenchKernel();
    kernel.registerBuiltins(ALL_BUILTIN_PLUGINS);
    await kernel.boot();

    expect(kernel.plugins.findOwnerPluginId('node', 'transport.web-serial')).toBe('wb.plugin.transport-serial');
    expect(kernel.plugins.findOwnerPluginId('node', 'codec.binary-frame')).toBe('wb.plugin.codec-streams');
    expect(kernel.plugins.findOwnerPluginId('node', 'system.telemetry')).toBe('wb.kernel.telemetry');
    expect(kernel.plugins.findOwnerPluginId('widget', 'scope')).toBe('wb.plugin.widget-scope');
    expect(kernel.plugins.findOwnerPluginId('node', 'widget.scope')).toBe('wb.plugin.widget-scope');
    expect(kernel.plugins.findOwnerPluginId('view', 'view.workspace')).toBe('wb.plugin.shell-workbench');
    expect(kernel.plugins.findOwnerPluginId('view', 'view.flow')).toBe('wb.plugin.shell-workbench');
    expect(kernel.plugins.findOwnerPluginId('view', 'view.perf')).toBe('wb.plugin.manager-perf');
    expect(kernel.plugins.findOwnerPluginId('view', 'view.plugins')).toBe('wb.plugin.manager-plugins');
    expect(kernel.plugins.findOwnerPluginId('theme', 'wb.theme.oscilloscope')).toBe('wb.plugin.theme-glass');
    expect(kernel.plugins.findOwnerPluginId('shell', 'wb.shell.workbench')).toBe('wb.plugin.shell-workbench');

    // Manager plugins are promoted to top-level views, keeping canvas widget list strictly data widgets
    expect(kernel.ui.widgetDefinitions().some((w) => w.type === 'perf-profiler' || w.type === 'plugin-manager')).toBe(false);
    expect(kernel.ui.views().map((v) => v.id)).toEqual(['view.workspace', 'view.flow', 'view.perf', 'view.plugins']);

    // Floating perf view lifecycle
    kernel.ui.openFloatingView('view.perf', { x: 120, y: 140, width: 520, height: 380 });
    expect(kernel.ui.floatingViews()).toHaveLength(1);
    expect(kernel.ui.floatingViews()[0].rect).toEqual({ x: 120, y: 140, width: 520, height: 380 });
    kernel.ui.closeFloatingView('view.perf');
    expect(kernel.ui.floatingViews()).toHaveLength(0);

    const serialSpec = kernel.plugins.inspect('wb.plugin.transport-serial');
    expect(serialSpec?.capabilities.some((c) => c.key === 'webSerial')).toBe(true);
    expect(serialSpec?.nodes).toHaveLength(1);

    kernel.ui.openPluginDocs('wb.plugin.codec-streams');
    expect(kernel.ui.activeDocPluginId()).toBe('wb.plugin.codec-streams');
    kernel.ui.closePluginDocs();
    expect(kernel.ui.activeDocPluginId()).toBeNull();

    // Disabling plugin clears ownership cleanly
    await kernel.plugins.disable('wb.plugin.codec-streams');
    expect(kernel.plugins.findOwnerPluginId('node', 'codec.binary-frame')).toBeUndefined();

    await kernel.dispose();
  });

  it('registers bilingual zh-CN and en-US i18n translations across shell and all built-in plugins', async () => {
    const kernel = new WorkbenchKernel();
    kernel.registerBuiltins(ALL_BUILTIN_PLUGINS);
    await kernel.boot();

    const records = kernel.plugins.plugins();
    const views = kernel.ui.views();
    const themes = kernel.ui.themes();

    // Verify zh-CN defaults
    expect(kernel.ui.language()).toBe('zh-CN');
    expect(kernel.ui.t('view.view.workspace')).toBe('工作区画布');
    expect(kernel.ui.t('view.view.flow')).toBe('多向数据流拓扑');
    expect(kernel.ui.t('view.view.perf')).toBe('性能监视器');
    expect(kernel.ui.t('view.view.plugins')).toBe('插件与工程');
    expect(kernel.ui.t('theme.wb.theme.glass')).toBe('默认主题');
    expect(kernel.ui.t('theme.wb.theme.oscilloscope')).toBe('紧凑主题');

    // Toggle language via registered command (Alt+L) -> en-US
    await kernel.ui.executeCommand('shell.toggleLanguage');
    expect(kernel.ui.language()).toBe('en-US');

    for (const rec of records) {
      const nameKey = `pluginName.${rec.manifest.id}`;
      expect(kernel.ui.t(nameKey), `Missing en-US ${nameKey}`).not.toBe(nameKey);
      expect(kernel.ui.t(nameKey)).not.toBe(rec.manifest.name);
    }
    for (const v of views) {
      const key = `view.${v.id}`;
      expect(kernel.ui.t(key), `Missing en-US ${key}`).not.toBe(key);
    }
    for (const th of themes) {
      const key = `theme.${th.id}`;
      expect(kernel.ui.t(key), `Missing en-US ${key}`).not.toBe(key);
    }

    // Compound & numbered default titles localize cleanly while preserving custom names
    expect(localizeKnownText(kernel.ui, '综合工作台')).toBe('Main Workbench');
    expect(localizeKnownText(kernel.ui, '二进制帧 · 虚拟高速信号源')).toBe('Binary Frame · Virtual Signal Source');
    expect(localizeKnownText(kernel.ui, '自定义帧 · 虚拟高速信号源')).toBe('Binary Frame · Virtual Signal Source');
    expect(localizeKnownText(kernel.ui, '画布 3')).toBe('Canvas 3');
    expect(localizeKnownText(kernel.ui, 'My Custom Motor PID')).toBe('My Custom Motor PID');

    // Dynamic third-party language packs appear automatically in availableLanguages() and clean up on dispose
    expect(kernel.ui.availableLanguages()).toEqual(['zh-CN', 'en-US']);
    const unregJa = kernel.ui.registerI18n('ja-JP', { 'lang.label.ja-JP': '日本語', 'view.view.workspace': 'ワークスペース' });
    expect(kernel.ui.availableLanguages()).toEqual(['zh-CN', 'en-US', 'ja-JP']);
    kernel.ui.setLanguage('ja-JP');
    expect(kernel.ui.t('view.view.workspace')).toBe('ワークスペース');
    unregJa();
    expect(kernel.ui.availableLanguages()).toEqual(['zh-CN', 'en-US']);

    // Toggle back -> zh-CN
    kernel.ui.setLanguage('en-US');
    await kernel.ui.executeCommand('shell.toggleLanguage');
    expect(kernel.ui.language()).toBe('zh-CN');
    expect(localizeKnownText(kernel.ui, 'Canvas 3')).toBe('画布 3');
    expect(localizeKnownText(kernel.ui, 'Main Workbench')).toBe('综合工作台');

    await kernel.dispose();
  });
});
