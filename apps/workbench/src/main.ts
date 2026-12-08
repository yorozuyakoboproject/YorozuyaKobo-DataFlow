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

function buildDefaultWorkspace(kernel: WorkbenchKernel): void {
  const mainTab = kernel.ui.tabs()[0];
  const serialTab = kernel.ui.addTab('串口终端', 'tab_serial');

  const serialNode = kernel.flow.addNode('transport.web-serial', {
    id: 'serial_main',
    title: 'Web Serial 串口',
    x: 24,
    y: 36,
  });
  const mockNode = kernel.flow.addNode('transport.mock', {
    id: 'mock_main',
    title: '虚拟高速信号源',
    x: 24,
    y: 220,
  });

  // Tab 1: 综合工作台 (Balanced proportions: 8/12 Scope + 4/12 Controls on row 1, 12/12 Terminal on row 2)
  const scopeWidget = kernel.ui.addWidget('scope', {
    id: 'w_scope',
    tabId: mainTab.id,
    nodeId: 'node_scope',
    colSpan: 8,
    heightPx: 380,
  });
  kernel.flow.updateNodePosition(scopeWidget.nodeId, 585, 36);

  const controlsWidget = kernel.ui.addWidget('controls', {
    id: 'w_controls',
    tabId: mainTab.id,
    nodeId: 'node_controls',
    colSpan: 4,
    heightPx: 380,
  });
  kernel.flow.updateNodePosition(controlsWidget.nodeId, 585, 360);

  const terminalWidget = kernel.ui.addWidget('terminal', {
    id: 'w_terminal',
    tabId: mainTab.id,
    nodeId: 'node_terminal',
    colSpan: 12,
    heightPx: 360,
  });
  kernel.flow.updateNodePosition(terminalWidget.nodeId, 585, 195);

  // Tab 2: 串口终端 (Full-height focused serial console)
  const serialTerminal = kernel.ui.addWidget('terminal', {
    id: 'w_serial_terminal',
    tabId: serialTab.id,
    nodeId: 'node_serial_terminal',
    colSpan: 12,
    heightPx: 560,
  });
  kernel.flow.updateNodePosition(serialTerminal.nodeId, 585, 515);

  // Clean isolated default topology (100% single source of truth; zero mixed-stream codec corruption):
  // 1) Mock -> dedicated managed BinaryFrame codec (default float-tail fast path) -> Scope #1
  kernel.flow.bindBytesToChannels(
    scopeWidget.nodeId,
    'in',
    mockNode.id,
    'rx',
    'codec.binary-frame',
    { policy: 'ring-overwrite', managedBy: `scope-in:${scopeWidget.nodeId}` },
  );

  // 2) Tab 1 Terminal <-> Mock (ACK echo & text command control)
  kernel.flow.replaceInput(
    terminalWidget.nodeId,
    'rx',
    { nodeId: mockNode.id, portId: 'ack' },
    { policy: 'bounded-fifo', managedBy: `term-rx:${terminalWidget.nodeId}` },
  );
  kernel.flow.replaceOutput(
    terminalWidget.nodeId,
    'tx',
    { nodeId: mockNode.id, portId: 'control' },
    { policy: 'bounded-fifo', managedBy: `term-tx:${terminalWidget.nodeId}` },
  );

  // 3) Tab 1 Controls -> Mock parameter control
  kernel.flow.replaceOutput(
    controlsWidget.nodeId,
    'out',
    { nodeId: mockNode.id, portId: 'control' },
    { policy: 'bounded-fifo', managedBy: `ctrl-out:${controlsWidget.nodeId}` },
  );

  // 4) Tab 2 Dedicated Serial Console <-> Web Serial
  kernel.flow.replaceInput(
    serialTerminal.nodeId,
    'rx',
    { nodeId: serialNode.id, portId: 'rx' },
    { policy: 'ring-overwrite', managedBy: `term-rx:${serialTerminal.nodeId}` },
  );
  kernel.flow.replaceOutput(
    serialTerminal.nodeId,
    'tx',
    { nodeId: serialNode.id, portId: 'tx' },
    { policy: 'bounded-fifo', managedBy: `term-tx:${serialTerminal.nodeId}` },
  );
}

async function bootstrap() {
  const kernel = new WorkbenchKernel();

  kernel.registerBuiltins([
    themeGlassPlugin,
    shellWorkbenchPlugin,
    transportSerialPlugin,
    transportMockPlugin,
    toolLoopbackPlugin,
    codecStreamsPlugin,
    widgetTerminalPlugin,
    widgetScopePlugin,
    widgetControlsPlugin,
    managerPerfPlugin,
    managerPluginsPlugin,
  ]);

  await kernel.boot();
  kernel.setDefaultWorkspaceFactory(() => buildDefaultWorkspace(kernel));
  await kernel.initWorkspace();

  const root = document.getElementById('app-root');
  if (root) {
    kernel.mount(root);
  }

  const toastRoot = document.getElementById('wb-toast-root');
  if (toastRoot) {
    kernel.ui.toast.subscribe((toast) => {
      toastRoot.replaceChildren();
      if (!toast) return;
      const el = document.createElement('div');
      el.className = `wb-toast${toast.isError ? ' is-error' : ''}`;
      el.textContent = toast.message;
      toastRoot.append(el);
    });
  }

  (window as unknown as { __WORKBENCH_KERNEL__?: WorkbenchKernel }).__WORKBENCH_KERNEL__ = kernel;
}

void bootstrap();
