import { defineConfig, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';
import path from 'node:path';

const root = path.resolve(__dirname, '../..');

function crossOriginIsolationHeaders(): Plugin {
  const applyHeaders = (res: { setHeader: (k: string, v: string) => void }) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
  };
  return {
    name: 'cross-origin-isolation-headers',
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        applyHeaders(res);
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((_req, res, next) => {
        applyHeaders(res);
        next();
      });
    },
  };
}

export default defineConfig({
  base: process.env.VITE_BASE || './',
  plugins: [solid(), crossOriginIsolationHeaders()],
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
  optimizeDeps: {
    exclude: [
      '@workbench/sdk',
      '@workbench/kernel',
      '@workbench/ui-solid',
      '@workbench/plugin-theme-glass',
      '@workbench/plugin-transport-serial',
      '@workbench/plugin-transport-mock',
      '@workbench/plugin-tool-loopback',
      '@workbench/plugin-codec-streams',
      '@workbench/plugin-widget-terminal',
      '@workbench/plugin-widget-scope',
      '@workbench/plugin-widget-controls',
      '@workbench/plugin-manager-perf',
      '@workbench/plugin-manager-plugins',
      '@workbench/plugin-shell-workbench',
    ],
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    outDir: path.resolve(root, 'dist'),
    emptyOutDir: true,
  },
});
