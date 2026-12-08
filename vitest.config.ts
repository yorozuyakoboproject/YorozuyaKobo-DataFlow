import { defineConfig } from 'vitest/config';
import path from 'node:path';

const root = __dirname;

export default defineConfig({
  resolve: {
    alias: {
      '@workbench/sdk': path.resolve(root, 'packages/sdk/src/index.ts'),
      '@workbench/kernel': path.resolve(root, 'packages/kernel/src/index.ts'),
      '@workbench/ui-solid': path.resolve(root, 'packages/ui-solid/src/index.tsx'),
      '@workbench/plugin-theme-glass': path.resolve(root, 'packages/plugins/theme-glass/src/index.ts'),
      '@workbench/plugin-transport-serial': path.resolve(root, 'packages/plugins/transport-serial/src/index.ts'),
      '@workbench/plugin-transport-mock': path.resolve(root, 'packages/plugins/transport-mock/src/index.ts'),
      '@workbench/plugin-tool-loopback': path.resolve(root, 'packages/plugins/tool-loopback/src/index.ts'),
      '@workbench/plugin-codec-streams': path.resolve(root, 'packages/plugins/codec-streams/src/index.ts'),
      '@workbench/plugin-widget-terminal': path.resolve(root, 'packages/plugins/widget-terminal/src/index.tsx'),
      '@workbench/plugin-widget-scope': path.resolve(root, 'packages/plugins/widget-scope/src/index.tsx'),
      '@workbench/plugin-widget-controls': path.resolve(root, 'packages/plugins/widget-controls/src/index.tsx'),
      '@workbench/plugin-manager-perf': path.resolve(root, 'packages/plugins/manager-perf/src/index.tsx'),
      '@workbench/plugin-manager-plugins': path.resolve(root, 'packages/plugins/manager-plugins/src/index.tsx'),
      '@workbench/plugin-shell-workbench': path.resolve(root, 'packages/plugins/shell-workbench/src/index.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
