import type { PluginModule } from './types.js';

export * from './types.js';
export * from './signals.js';
export * from './ring-buffer.js';
export * from './utils.js';

export const SDK_VERSION = '1.0.0';
export const DEFAULT_PLUGIN_REGISTRY_URL =
  'https://cdn.jsdelivr.net/gh/yorozuyakoboproject/plugins@dist/dataflow/registry.json';

export function definePlugin(plugin: PluginModule): PluginModule {
  return plugin;
}
