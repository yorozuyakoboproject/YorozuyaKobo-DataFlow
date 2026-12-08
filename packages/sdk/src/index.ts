import type { PluginModule } from './types.js';

export * from './types.js';
export * from './signals.js';
export * from './ring-buffer.js';
export * from './utils.js';

export const SDK_VERSION = '1.0.0';

export function definePlugin(plugin: PluginModule): PluginModule {
  return plugin;
}
