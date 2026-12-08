import { describe, expect, it } from 'vitest';
import {
  isSdkVersionCompatible,
  validateAndMigrateWorkspaceSnapshot,
  WorkbenchKernel,
} from '@workbench/kernel';
import { definePlugin, KernelError, type DataPacket } from '@workbench/sdk';
import {
  codecStreamsPlugin,
  CUSTOM_FRAME_PRESETS,
  CsvTextStreamParser,
  CustomBinaryFrameParser,
  encodeCustomFrame,
  type CustomFrameConfig,
} from '@workbench/plugin-codec-streams';
import {
  toolLoopbackPlugin,
  toggleTransportLoopback,
} from '@workbench/plugin-tool-loopback';
import { transportMockPlugin } from '@workbench/plugin-transport-mock';
import {
  formatSerialFrameSummary,
  operatePort,
  SERIAL_TX_MAX_QUEUE_BYTES,
  transportSerialPlugin,
  type SerialInputSignals,
  type SerialOpenOptions,
  type SerialOutputSignals,
  type SerialPortLike,
} from '@workbench/plugin-transport-serial';
import {
  computeAllFlowEdgeRoutes,
  computeAllNodePortLayouts,
  computeAutoLayoutPositions,
  computeFitTransform,
  computeFlowEdgeRoute,
  zoomAroundPoint,
} from '../packages/plugins/shell-workbench/src/flow-viewport.js';

describe('WorkbenchKernel multi-directional dataflow & dynamic plugin host', () => {
  it('routes fan-out, bidirectional flows, and blocks unintended cycles while allowing explicit loopback', async () => {
    const kernel = new WorkbenchKernel();
    const receivedA: number[] = [];
    const receivedB: number[] = [];

    const echoPlugin = definePlugin({
      manifest: {
        id: 'test.echo',
        name: 'Echo Test Plugin',
        version: '1.0.0',
        sdkVersion: '^1.0.0',
        runtime: 'main',
      },
      setup(ctx) {
        ctx.registerNode({
          type: 'test.relay',
          category: 'processor',
          title: 'Relay',
          ports: [
            { id: 'in', label: 'In', direction: 'in', kinds: ['json'] },
            { id: 'out', label: 'Out', direction: 'out', kinds: ['json'] },
          ],
          defaultConfig: {},
          createInstance: (nctx) => ({
            onInput(_port, pkt: DataPacket) {
              const v = pkt.payload as number;
              if (nctx.nodeId === 'nodeA') receivedA.push(v);
              if (nctx.nodeId === 'nodeB') receivedB.push(v);
              nctx.emit('out', 'json', v + 1, undefined, pkt);
            },
          }),
        });
      },
    });

    kernel.registerBuiltins([echoPlugin]);
    await kernel.boot();

    kernel.flow.addNode('test.relay', { id: 'nodeA' });
    kernel.flow.addNode('test.relay', { id: 'nodeB' });

    // Create a bidirectional loop: nodeA -> nodeB -> nodeA
    kernel.flow.connect({ fromNodeId: 'nodeA', fromPort: 'out', toNodeId: 'nodeB', toPort: 'in', policy: 'bounded-fifo' });
    kernel.flow.connect({ fromNodeId: 'nodeB', fromPort: 'out', toNodeId: 'nodeA', toPort: 'in', policy: 'bounded-fifo' });

    kernel.flow.dispatchPacket('nodeA', 'out', 'json', 10);

    // nodeB receives 10 and forwards 11, but cycle guard prevents nodeA from infinitely looping
    expect(receivedB).toEqual([10]);
    expect(receivedA).toEqual([]);

    const snap = kernel.telemetry.flush();
    const dropSum = Object.values(snap.edges).reduce((acc, e) => acc + e.droppedCount, 0);
    expect(dropSum).toBe(1);

    await kernel.dispose();
  });

  it('supports implicit bindInput, multi-tab canvas, and explicit FlowGraph sync', async () => {
    const kernel = new WorkbenchKernel();
    kernel.registerBuiltins([codecStreamsPlugin, toolLoopbackPlugin]);
    await kernel.boot();

    const jf = kernel.flow.addNode('codec.binary-frame', { id: 'ff' });
    const fw = kernel.flow.addNode('codec.csv-text', { id: 'csv' });
    const lb = kernel.flow.addNode('tool.loopback', { id: 'lb' });

    kernel.flow.bindInput(jf.id, 'in', lb.id, 'tx', { managedBy: 'test-bind' });
    expect(kernel.flow.graph().edges).toHaveLength(1);

    // Rebinding replaces previous managed edge cleanly
    kernel.flow.bindInput(fw.id, 'in', lb.id, 'tx', { managedBy: 'test-bind' });
    expect(kernel.flow.graph().edges).toHaveLength(1);
    expect(kernel.flow.graph().edges[0].toNodeId).toBe(fw.id);

    // Multi-tab workspace management
    const t2 = kernel.ui.addTab('自定义页签');
    kernel.ui.setActiveTab(t2.id);
    expect(kernel.ui.activeTabId()).toBe(t2.id);
    kernel.ui.removeTab(t2.id);
    expect(kernel.ui.tabs()).toHaveLength(1);

    await kernel.dispose();
  });

  it('cleans up all registered extensions when a plugin is disabled', async () => {
    const kernel = new WorkbenchKernel();
    kernel.registerBuiltins([codecStreamsPlugin]);
    await kernel.boot();

    expect(kernel.flow.nodeDefinitions().some((d) => d.type === 'codec.binary-frame')).toBe(true);
    await kernel.plugins.disable('wb.plugin.codec-streams');
    expect(kernel.flow.nodeDefinitions().some((d) => d.type === 'codec.binary-frame')).toBe(false);

    await kernel.dispose();
  });

  it('never remounts the active shell when telemetry snapshots or graph states update', async () => {
    const kernel = new WorkbenchKernel();
    let mountCount = 0;

    kernel.registerBuiltins([
      definePlugin({
        manifest: {
          id: 'test.shell',
          name: 'Test Shell',
          version: '1.0.0',
          sdkVersion: '^1.0.0',
          runtime: 'main',
        },
        setup(ctx) {
          ctx.registerShell({
            id: 'test.shell.main',
            title: 'Test Shell',
            declaredSlots: [],
            mount(_el, props) {
              mountCount += 1;
              // Deliberately read telemetry & graph signals synchronously during shell.mount()
              props.ctx.telemetry.snapshot();
              props.ctx.flow.graph();
              props.ctx.ui.widgets();
            },
          });
        },
      }),
      codecStreamsPlugin,
    ]);

    await kernel.boot();
    const fakeRoot = {
      replaceChildren() {},
      textContent: '',
    } as unknown as HTMLElement;

    kernel.mount(fakeRoot);
    expect(mountCount).toBe(1);

    // Flush telemetry repeatedly and mutate flow graph; shell must NEVER remount!
    for (let i = 0; i < 10; i += 1) {
      kernel.telemetry.flush();
    }
    kernel.flow.addNode('codec.binary-frame', { id: 'ff1' });
    kernel.flow.updateNodePosition('ff1', 200, 150);
    expect(mountCount).toBe(1);

    await kernel.dispose();
  });

  it('auto-numbers duplicate widgets, syncs renames to topology, reorders tabs/widgets, resizes, persists, and resets', async () => {
    const storageMap = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v); },
        removeItem: (k: string) => { storageMap.delete(k); },
      },
    });

    try {
      const demoWidgetPlugin = definePlugin({
        manifest: {
          id: 'test.widgets',
          name: 'Test Widgets',
          version: '1.0.0',
          sdkVersion: '^1.0.0',
          runtime: 'main',
        },
        setup(ctx) {
          ctx.registerWidget({
            type: 'terminal',
            title: '数据日志 & 发送终端',
            renderSurface: 'dom',
            ports: [{ id: 'rx', label: 'RX', direction: 'in', kinds: ['bytes'] }],
            defaultConfig: {},
            mount() {},
          });
        },
      });

      const makeKernel = async () => {
        const k = new WorkbenchKernel();
        k.registerBuiltins([demoWidgetPlugin, codecStreamsPlugin]);
        await k.boot();
        k.setDefaultWorkspaceFactory(() => {
          const t2 = k.ui.addTab('串口终端', 'tab_serial');
          k.ui.addWidget('terminal', { id: 'w1', tabId: 'tab_main', nodeId: 'n1' });
          k.ui.addWidget('terminal', { id: 'w2', tabId: t2.id, nodeId: 'n2' });
        });
        return k;
      };

      const kernel1 = await makeKernel();
      const boot1 = await kernel1.initWorkspace();
      expect(boot1.restored).toBe(false);

      // Duplicate widgets automatically get distinct #1 / #2 titles
      expect(kernel1.ui.widgets().map((w) => w.title)).toEqual([
        '数据日志 & 发送终端 #1',
        '数据日志 & 发送终端 #2',
      ]);

      // Rename tab & reorder tabs
      kernel1.ui.renameTab('tab_serial', '电机调试');
      kernel1.ui.reorderTab('tab_serial', 'tab_main');
      expect(kernel1.ui.tabs().map((t) => t.title)).toEqual(['电机调试', '综合工作台']);

      // Rename widget -> syncs to topology node title; resize colSpan + heightPx; move tab; reorder widgets
      kernel1.ui.updateWidget('w1', { title: '主控日志', colSpan: 8, heightPx: 480, tabId: 'tab_serial' });
      expect(kernel1.flow.graph().nodes.find((n) => n.id === 'n1')?.title).toBe('主控日志');
      kernel1.ui.reorderWidget('w2', 'w1');
      expect(kernel1.ui.widgets().map((w) => w.id)).toEqual(['w2', 'w1']);

      // Persist immediately & verify fresh kernel restores everything cleanly
      kernel1.storage.saveAutoWorkspace();
      await kernel1.dispose();

      const kernel2 = await makeKernel();
      const boot2 = await kernel2.initWorkspace();
      expect(boot2.restored).toBe(true);
      expect(kernel2.ui.tabs().map((t) => t.title)).toEqual(['电机调试', '综合工作台']);
      expect(kernel2.ui.widgets().map((w) => w.id)).toEqual(['w2', 'w1']);
      const restoredW1 = kernel2.ui.widgets().find((w) => w.id === 'w1')!;
      expect(restoredW1.title).toBe('主控日志');
      expect(restoredW1.colSpan).toBe(8);
      expect(restoredW1.heightPx).toBe(480);
      expect(restoredW1.tabId).toBe('tab_serial');

      // Reset to defaults restores clean factory workspace
      await kernel2.storage.resetWorkspace();
      expect(kernel2.ui.tabs().map((t) => t.title)).toEqual(['综合工作台', '串口终端']);
      expect(kernel2.ui.widgets().map((w) => w.title)).toEqual([
        '数据日志 & 发送终端 #1',
        '数据日志 & 发送终端 #2',
      ]);

      await kernel2.dispose();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
    }
  });

  it('isolates per-source managed protocol codecs, cleans up orphan auto codecs, and supports external codec discovery', async () => {
    const kernel = new WorkbenchKernel();

    const mockSrcAndScopePlugin = definePlugin({
      manifest: {
        id: 'test.io',
        name: 'Test IO & External Codec',
        version: '1.0.0',
        sdkVersion: '^1.0.0',
        runtime: 'main',
      },
      setup(ctx) {
        ctx.registerNode({
          type: 'transport.fake-a',
          category: 'transport',
          title: '串口 A',
          ports: [{ id: 'rx', label: 'RX', direction: 'out', kinds: ['bytes'] }],
          defaultConfig: {},
          createInstance: () => ({}),
        });
        ctx.registerNode({
          type: 'transport.fake-b',
          category: 'transport',
          title: '虚拟源 B',
          ports: [{ id: 'rx', label: 'RX', direction: 'out', kinds: ['bytes'] }],
          defaultConfig: {},
          createInstance: () => ({}),
        });
        ctx.registerNode({
          type: 'codec.external-demo',
          category: 'codec',
          title: '外部自定义协议解析器',
          ports: [
            { id: 'in', label: '字节入', direction: 'in', kinds: ['bytes'] },
            { id: 'out', label: '通道出', direction: 'out', kinds: ['channels'] },
          ],
          defaultConfig: {},
          createInstance: () => ({}),
        });
        ctx.registerWidget({
          type: 'scope',
          title: '示波器',
          renderSurface: 'canvas2d',
          ports: [{ id: 'in', label: '通道入', direction: 'in', kinds: ['channels'] }],
          defaultConfig: {},
          mount() {},
        });
      },
    });

    kernel.registerBuiltins([codecStreamsPlugin, mockSrcAndScopePlugin]);
    await kernel.boot();

    const srcA = kernel.flow.addNode('transport.fake-a', { id: 'srcA', x: 20, y: 40 });
    const srcB = kernel.flow.addNode('transport.fake-b', { id: 'srcB', x: 20, y: 200 });
    const w1 = kernel.ui.addWidget('scope', { id: 's1', nodeId: 'scope1' });
    const w2 = kernel.ui.addWidget('scope', { id: 's2', nodeId: 'scope2' });

    // Also add a manual codec node that must NEVER be auto-deleted by orphan cleanup
    const manualCodec = kernel.flow.addNode('codec.binary-frame', { id: 'manual_codec' });

    // Bind scope1 -> srcA (binary-frame) and scope2 -> srcB (binary-frame)
    const pipeA = kernel.flow.bindBytesToChannels(w1.nodeId, 'in', srcA.id, 'rx', 'codec.binary-frame');
    const pipeB = kernel.flow.bindBytesToChannels(w2.nodeId, 'in', srcB.id, 'rx', 'codec.binary-frame');

    // Different byte sources MUST get separate codec instances so streams never mix
    expect(pipeA.codecNodeId).not.toBe(pipeB.codecNodeId);
    expect(kernel.flow.graph().nodes.find((n) => n.id === pipeA.codecNodeId)?.autoCreated).toBe(true);
    expect(kernel.flow.graph().nodes.find((n) => n.id === pipeB.codecNodeId)?.autoCreated).toBe(true);

    // Switch scope1 to external third-party protocol plugin -> old auto codec for srcA is garbage collected
    const pipeExt = kernel.flow.bindBytesToChannels(w1.nodeId, 'in', srcA.id, 'rx', 'codec.external-demo');
    expect(kernel.flow.graph().nodes.some((n) => n.id === pipeA.codecNodeId)).toBe(false);
    expect(kernel.flow.graph().nodes.some((n) => n.id === pipeExt.codecNodeId)).toBe(true);
    // Manual node with no outgoing edges must remain untouched!
    expect(kernel.flow.graph().nodes.some((n) => n.id === manualCodec.id)).toBe(true);

    // Disconnecting scope1 via replaceInput(..., null) clears edge and cleans up orphaned auto codec
    kernel.flow.replaceInput(w1.nodeId, 'in', null);
    expect(kernel.flow.graph().edges.filter((e) => e.toNodeId === w1.nodeId)).toHaveLength(0);
    expect(kernel.flow.graph().nodes.some((n) => n.id === pipeExt.codecNodeId)).toBe(false);
    // scope2's pipeline on srcB stays intact
    expect(kernel.flow.graph().nodes.some((n) => n.id === pipeB.codecNodeId)).toBe(true);

    await kernel.dispose();
  });

  it('decodes custom binary frames across split chunks, noise, scaling, Sum8, CRC16-CCITT, and BE tail frames', () => {
    // 1) IMU preset: AA 55 + 3x i16 (scale 0.01) + Sum8
    const imuCfg = CUSTOM_FRAME_PRESETS.find((p) => p.id === 'mcu-imu-i16')!.config;
    const f1 = encodeCustomFrame(imuCfg, [12.34, -56.78, 90.12]);
    const f2 = encodeCustomFrame(imuCfg, [-1.5, 2.25, 3.75]);
    const corrupted = new Uint8Array(f1);
    corrupted[corrupted.length - 1] ^= 0xff; // break Sum8

    // Combine leading junk + corrupted frame + valid f1 + valid f2, then split mid-frame
    const stream = new Uint8Array(3 + corrupted.length + f1.length + f2.length);
    stream.set([0xde, 0xad, 0xaa], 0);
    stream.set(corrupted, 3);
    stream.set(f1, 3 + corrupted.length);
    stream.set(f2, 3 + corrupted.length + f1.length);

    const parser = new CustomBinaryFrameParser();
    const cut = 3 + corrupted.length + 5; // split right in the middle of f1
    const firstPart = parser.push(stream.subarray(0, cut), imuCfg, 100);
    expect(firstPart).toBeNull();
    expect(parser.badFrames).toBeGreaterThanOrEqual(1);

    const secondPart = parser.push(stream.subarray(cut), imuCfg, 200);
    expect(secondPart).not.toBeNull();
    expect(secondPart!.sampleCount).toBe(2);
    expect(secondPart!.channelIds).toEqual(['pitch', 'roll', 'yaw']);
    expect(secondPart!.columns[0][0]).toBeCloseTo(12.34, 2);
    expect(secondPart!.columns[1][0]).toBeCloseTo(-56.78, 2);
    expect(secondPart!.columns[2][0]).toBeCloseTo(90.12, 2);
    expect(secondPart!.columns[0][1]).toBeCloseTo(-1.5, 2);

    // 2) ADC preset: 5A A5 + 4x u16 (scale 0.001) + CRC16-CCITT (including header)
    const adcCfg = CUSTOM_FRAME_PRESETS.find((p) => p.id === 'mcu-adc-crc16')!.config;
    const adcFrame = encodeCustomFrame(adcCfg, [3.3, 1.65, 0.5, 2.48]);
    const adcParser = new CustomBinaryFrameParser();
    const adcBlock = adcParser.push(adcFrame, adcCfg, 300);
    expect(adcBlock).not.toBeNull();
    expect(adcBlock!.channelIds).toEqual(['adc0', 'adc1', 'adc2', 'adc3']);
    expect(adcBlock!.columns[0][0]).toBeCloseTo(3.3, 3);
    expect(adcBlock!.columns[1][0]).toBeCloseTo(1.65, 3);

    // 3) Big-endian float32 + tail 0D 0A + offset
    const beCfg: CustomFrameConfig = {
      headerHex: 'BB 66',
      tailHex: '0D 0A',
      endian: 'be',
      checksum: 'xor8',
      checksumIncludesHeader: false,
      fields: [
        { name: 'temp', type: 'f32', scale: 1, offset: -273.15 },
      ],
    };
    const beFrame = encodeCustomFrame(beCfg, [26.85]);
    const beParser = new CustomBinaryFrameParser();
    const beBlock = beParser.push(beFrame, beCfg, 400);
    expect(beBlock).not.toBeNull();
    expect(beBlock!.columns[0][0]).toBeCloseTo(26.85, 2);

    // 4) Configurable CSV parser with whitespace delimiter & prefix filter
    const csvParser = new CsvTextStreamParser();
    const csvBytes = new TextEncoder().encode('other:9 9\nimu: 1.5  -2.5  3.0\n');
    const csvBlock = csvParser.push(csvBytes, 500, { delimiter: 'whitespace', prefixFilter: 'imu' });
    expect(csvBlock).not.toBeNull();
    expect(csvBlock!.sampleCount).toBe(1);
    expect(csvBlock!.columns[0][0]).toBeCloseTo(1.5, 3);
    expect(csvBlock!.columns[1][0]).toBeCloseTo(-2.5, 3);
    expect(csvBlock!.columns[2][0]).toBeCloseTo(3.0, 3);
  });

  it('embeds tool-loopback via contextual transport.card.tools slot into both Serial and third-party BLE transports on demand', async () => {
    const kernel = new WorkbenchKernel();

    // Brand-new third-party BLE transport plugin that knows NOTHING about tool-loopback
    const thirdPartyBlePlugin = definePlugin({
      manifest: {
        id: 'ext.transport.ble',
        name: 'BLE 透传插件',
        version: '1.0.0',
        sdkVersion: '^1.0.0',
        runtime: 'main',
      },
      setup(ctx) {
        ctx.registerNode({
          type: 'transport.ble-demo',
          category: 'transport',
          title: 'BLE 蓝牙串口',
          ports: [
            { id: 'rx', label: 'RX', direction: 'out', kinds: ['bytes'] },
            { id: 'tx', label: 'TX', direction: 'in', kinds: ['bytes'] },
          ],
          defaultConfig: {},
          createInstance: (nctx) => ({
            // Simulate hardware loopback echo on BLE TX -> RX
            onInput(portId, pkt) {
              if (portId === 'tx' && pkt.kind === 'bytes') {
                nctx.emit('rx', 'bytes', pkt.payload, undefined, pkt);
              }
            },
          }),
        });
      },
    });

    kernel.registerBuiltins([
      transportSerialPlugin,
      transportMockPlugin,
      toolLoopbackPlugin,
      thirdPartyBlePlugin,
    ]);
    await kernel.boot();

    const serialNode = kernel.flow.addNode('transport.web-serial', { id: 'serial_1' });
    const mockNode = kernel.flow.addNode('transport.mock', { id: 'mock_1' });
    const bleNode = kernel.flow.addNode('transport.ble-demo', { id: 'ble_1' });

    const defs = kernel.flow.nodeDefinitions();
    const serialDef = defs.find((d) => d.type === serialNode.type)!;
    const mockDef = defs.find((d) => d.type === mockNode.type)!;
    const bleDef = defs.find((d) => d.type === bleNode.type)!;

    const toolSlots = kernel.ui.getSlots('transport.card.tools')();
    expect(toolSlots).toHaveLength(1);
    const loopbackSlot = toolSlots[0];

    // Capability predicate matches Serial AND third-party BLE, but NOT Mock signal generator
    expect(loopbackSlot.when?.({ nodeId: serialNode.id, node: serialNode, definition: serialDef })).toBe(true);
    expect(loopbackSlot.when?.({ nodeId: bleNode.id, node: bleNode, definition: bleDef })).toBe(true);
    expect(loopbackSlot.when?.({ nodeId: mockNode.id, node: mockNode, definition: mockDef })).toBe(false);

    // No loopback node exists in topology by default
    expect(kernel.flow.graph().nodes.some((n) => n.type === 'tool.loopback')).toBe(false);

    // Starting loopback on third-party BLE dynamically attaches an autoCreated loopback node + 2 edges
    const pluginCtx = kernel.createPluginContext('test.driver', []);
    const started = await toggleTransportLoopback(pluginCtx, bleNode.id);
    expect(started).toBe(true);
    const lbNode = kernel.flow.graph().nodes.find((n) => n.type === 'tool.loopback');
    expect(lbNode).toBeDefined();
    expect(lbNode!.autoCreated).toBe(true);
    expect(kernel.flow.graph().edges).toHaveLength(2);

    // Wait briefly for at least 1 loopback echo cycle through BLE and confirm 0 errors
    await new Promise((r) => setTimeout(r, 35));
    const stats = (await kernel.flow.invokeNode(lbNode!.id, 'getStats')) as {
      sent: number;
      received: number;
      errors: number;
    };
    expect(stats.sent).toBeGreaterThan(0);
    expect(stats.received).toBeGreaterThan(0);
    expect(stats.errors).toBe(0);

    // Stopping loopback cleanly removes the autoCreated node and its edges
    const stillRunning = await toggleTransportLoopback(pluginCtx, bleNode.id);
    expect(stillRunning).toBe(false);
    expect(kernel.flow.graph().nodes.some((n) => n.type === 'tool.loopback')).toBe(false);
    expect(kernel.flow.graph().edges).toHaveLength(0);

    await kernel.dispose();
  });

  it('never collides with restored edge or node IDs after snapshot restore', async () => {
    const k1 = new WorkbenchKernel();
    k1.registerBuiltins([transportSerialPlugin, transportMockPlugin, toolLoopbackPlugin, codecStreamsPlugin]);
    await k1.boot();

    const s1 = k1.flow.addNode('transport.web-serial', { id: 'serial_main' });
    const m1 = k1.flow.addNode('transport.mock', { id: 'mock_main' });
    const c1 = k1.flow.addNode('codec.binary-frame', { id: 'codec_1' });
    k1.flow.connect({ fromNodeId: m1.id, fromPort: 'rx', toNodeId: c1.id, toPort: 'in', policy: 'ring-overwrite' });
    const snap = k1.flow.exportSnapshot();
    const originalEdgeId = snap.edges[0].id;
    await k1.dispose();

    // Fresh kernel (seq = 0) restores snapshot, then starts & stops loopback on serial_main
    const k2 = new WorkbenchKernel();
    k2.registerBuiltins([transportSerialPlugin, transportMockPlugin, toolLoopbackPlugin, codecStreamsPlugin]);
    await k2.boot();
    await k2.flow.restoreSnapshot(snap);

    const ctx2 = k2.createPluginContext('test.reload', []);
    await toggleTransportLoopback(ctx2, s1.id);
    // Original edge MUST remain intact and NOT be overwritten by edge_1 / edge_2!
    expect(k2.flow.graph().edges.some((e) => e.id === originalEdgeId && e.fromNodeId === m1.id && e.toNodeId === c1.id)).toBe(true);
    expect(k2.flow.graph().edges).toHaveLength(3);

    await toggleTransportLoopback(ctx2, s1.id);
    expect(k2.flow.graph().edges).toHaveLength(1);
    expect(k2.flow.graph().edges[0].id).toBe(originalEdgeId);

    await k2.dispose();
  });

  it('supports parallel multi-source attachBytesToChannels fan-in without clobbering existing inputs and manages node routing modal state', async () => {
    const k = new WorkbenchKernel();
    const gaugePlugin = definePlugin({
      manifest: {
        id: 'ext.widget.gauge',
        name: 'External Gauge',
        version: '1.0.0',
        sdkVersion: '^1.0.0',
        runtime: 'main',
      },
      setup(ctx) {
        ctx.registerWidget({
          type: 'gauge',
          title: '数字表盘',
          renderSurface: 'dom',
          ports: [{ id: 'in', label: '通道输入', direction: 'in', kinds: ['channels'] }],
          defaultConfig: {},
          mount() {},
        });
      },
    });

    k.registerBuiltins([transportSerialPlugin, transportMockPlugin, codecStreamsPlugin, gaugePlugin]);
    await k.boot();

    const s = k.flow.addNode('transport.web-serial', { id: 'serial_a' });
    const m = k.flow.addNode('transport.mock', { id: 'mock_a' });
    const gWidget = k.ui.addWidget('gauge', { id: 'w_gauge', nodeId: 'node_gauge' });

    // Attach TWO byte sources in parallel to the same channels widget via isolated codecs
    const p1 = k.flow.attachBytesToChannels(gWidget.nodeId, 'in', s.id, 'rx', 'codec.binary-frame');
    const p2 = k.flow.attachBytesToChannels(gWidget.nodeId, 'in', m.id, 'rx', 'codec.csv-text');
    expect(p1.codecNodeId).not.toBe(p2.codecNodeId);
    expect(k.flow.graph().edges.filter((e) => e.toNodeId === gWidget.nodeId)).toHaveLength(2);

    // Detach one -> only its autoCreated codec is cleaned up, the second stays connected
    k.flow.disconnect(p1.outEdge.id);
    k.flow.cleanupOrphanAutoNodes();
    expect(k.flow.graph().nodes.some((n) => n.id === p1.codecNodeId)).toBe(false);
    expect(k.flow.graph().nodes.some((n) => n.id === p2.codecNodeId)).toBe(true);
    expect(k.flow.graph().edges.filter((e) => e.toNodeId === gWidget.nodeId)).toHaveLength(1);

    // Routing drawer state is mutually exclusive with docs/config drawers
    k.ui.openNodeRouting(gWidget.nodeId);
    expect(k.ui.activeNodeRoutingId()).toBe(gWidget.nodeId);
    k.ui.openNodeConfig(p2.codecNodeId);
    expect(k.ui.activeNodeRoutingId()).toBeNull();
    expect(k.ui.activeNodeConfigId()).toBe(p2.codecNodeId);

    await k.dispose();
  });

  it('configures Web Serial frame parameters (dataBits/parity/stopBits/flowControl), reopen, and hardware control signals', async () => {
    expect(formatSerialFrameSummary({ dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' })).toBe('8N1');
    expect(formatSerialFrameSummary({ dataBits: 7, parity: 'even', stopBits: 2, flowControl: 'none' })).toBe('7E2');
    expect(formatSerialFrameSummary({ dataBits: 8, parity: 'odd', stopBits: 1, flowControl: 'hardware' })).toBe('8O1 · HW');

    const k = new WorkbenchKernel();
    k.registerBuiltins([transportSerialPlugin]);
    await k.boot();

    const s = k.flow.addNode('transport.web-serial', { id: 'serial_sig' });

    const openedWith: SerialOpenOptions[] = [];
    const signalsSent: SerialOutputSignals[] = [];
    let closedCount = 0;
    const mockInputSignals: SerialInputSignals = {
      clearToSend: true,
      dataSetReady: true,
      dataCarrierDetect: false,
      ringIndicator: true,
    };

    const fakePort: SerialPortLike = {
      readable: null,
      writable: null,
      async open(opts) {
        openedWith.push({ ...opts });
      },
      async close() {
        closedCount += 1;
      },
      async setSignals(sig) {
        signalsSent.push({ ...sig });
      },
      async getSignals() {
        return mockInputSignals;
      },
      getInfo() {
        return { usbVendorId: 0x1a86, usbProductId: 0x7523 };
      },
    };

    // Preset DTR before opening -> saved in config, returns false since disconnected
    const presetRes = await k.flow.invokeNode(s.id, 'setSignals', { dataTerminalReady: true });
    expect(presetRes).toBe(false);
    expect(k.flow.graph().nodes.find((n) => n.id === s.id)?.config).toMatchObject({ dtr: true });

    // Update frame params & connect -> open() receives full options and applies preset signals
    k.flow.updateNodeConfig(s.id, {
      baudRate: 921600,
      dataBits: 7,
      parity: 'even',
      stopBits: 2,
      flowControl: 'hardware',
    });
    await k.flow.invokeNode(s.id, 'connect', fakePort);
    expect(openedWith).toHaveLength(1);
    expect(openedWith[0]).toMatchObject({
      baudRate: 921600,
      dataBits: 7,
      parity: 'even',
      stopBits: 2,
      flowControl: 'hardware',
    });
    expect(signalsSent).toEqual([{ dataTerminalReady: true, requestToSend: false, break: false }]);
    expect(k.flow.getNodeStatus(s.id)?.().label).toContain('7E2 · HW');

    // Live setSignals & getSignals while connected
    const liveRes = await k.flow.invokeNode(s.id, 'setSignals', { requestToSend: true, break: true });
    expect(liveRes).toBe(true);
    expect(signalsSent[signalsSent.length - 1]).toEqual({ requestToSend: true, break: true });
    expect(await k.flow.invokeNode(s.id, 'getSignals')).toEqual(mockInputSignals);

    // Update frame params while connected and call reopen -> closes and re-opens with new params
    k.flow.updateNodeConfig(s.id, { dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' });
    await k.flow.invokeNode(s.id, 'reopen');
    expect(closedCount).toBe(1);
    expect(openedWith).toHaveLength(2);
    expect(openedWith[1]).toMatchObject({ dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none' });
    expect(k.flow.getNodeStatus(s.id)?.().label).toContain('8N1');

    await k.dispose();
  });

  it('computes accurate topology Fit viewport framing, cursor-anchored zoom, and non-overlapping auto-layout', () => {
    // 1) Fit scales down wide graph to fit inside 660x540 viewport with margins and centers it
    const boxes = [
      { x: 24, y: 36, width: 240, height: 150 },
      { x: 360, y: 120, width: 240, height: 160 },
      { x: 760, y: 40, width: 240, height: 180 },
      { x: 760, y: 320, width: 240, height: 180 },
    ];
    const fit = computeFitTransform(boxes, { width: 660, height: 540 }, { padding: 40, maxFitZoom: 1 });
    expect(fit.zoom).toBeGreaterThanOrEqual(0.35);
    expect(fit.zoom).toBeLessThan(1);
    for (const b of boxes) {
      const left = fit.panX + b.x * fit.zoom;
      const right = fit.panX + (b.x + b.width) * fit.zoom;
      const top = fit.panY + b.y * fit.zoom;
      const bottom = fit.panY + (b.y + b.height) * fit.zoom;
      expect(left).toBeGreaterThanOrEqual(38);
      expect(right).toBeLessThanOrEqual(622);
      expect(top).toBeGreaterThanOrEqual(38);
      expect(bottom).toBeLessThanOrEqual(502);
    }

    // 2) Cursor-anchored zoom keeps world point under pointer stationary
    const focal = { x: 280, y: 190 };
    const beforeWorldX = (focal.x - fit.panX) / fit.zoom;
    const beforeWorldY = (focal.y - fit.panY) / fit.zoom;
    const zoomed = zoomAroundPoint(fit, 1.25, focal);
    expect(zoomed.zoom).toBe(1.25);
    expect(zoomed.panX + beforeWorldX * zoomed.zoom).toBeCloseTo(focal.x, 0);
    expect(zoomed.panY + beforeWorldY * zoomed.zoom).toBeCloseTo(focal.y, 0);

    // 3) Auto-layout arranges transport -> codec -> widget columns with zero overlap and barycenter order
    const nodes = [
      { id: 't1', type: 'transport.a', title: 'T1', x: 500, y: 40, config: {}, status: { state: 'idle' as const } },
      { id: 't2', type: 'transport.b', title: 'T2', x: 500, y: 260, config: {}, status: { state: 'idle' as const } },
      { id: 'c1', type: 'codec.a', title: 'C1', x: 10, y: 400, config: {}, status: { state: 'idle' as const } },
      { id: 'w1', type: 'widget.a', title: 'W1', x: 20, y: 300, config: {}, status: { state: 'idle' as const } },
      { id: 'w2', type: 'widget.b', title: 'W2', x: 20, y: 10, config: {}, status: { state: 'idle' as const } },
    ];
    const edges = [
      { id: 'e1', fromNodeId: 't1', fromPort: 'rx', toNodeId: 'w1', toPort: 'in', policy: 'ring-overwrite' as const },
      { id: 'e2', fromNodeId: 't2', fromPort: 'rx', toNodeId: 'c1', toPort: 'in', policy: 'ring-overwrite' as const },
      { id: 'e3', fromNodeId: 'c1', fromPort: 'out', toNodeId: 'w2', toPort: 'in', policy: 'ring-overwrite' as const },
    ];
    const catOf = (n: { type: string }) =>
      n.type.startsWith('transport') ? ('transport' as const)
        : n.type.startsWith('codec') ? ('codec' as const)
          : ('widget' as const);
    const pos = computeAutoLayoutPositions(nodes, edges, catOf, () => 150);
    expect(pos.get('t1')!.x).toBeLessThan(pos.get('c1')!.x);
    expect(pos.get('c1')!.x).toBeLessThan(pos.get('w1')!.x);
    // w1 connects to t1 (top) while w2 connects to c1 (middle/bottom), so w1 is placed above w2
    expect(pos.get('w1')!.y).toBeLessThan(pos.get('w2')!.y);
    expect(pos.get('w2')!.y - pos.get('w1')!.y).toBeGreaterThanOrEqual(150);

    // 4) Option B adaptive facing ports: bidirectional pair faces each other and forms symmetric double-track arcs
    const duplexNodes = [
      { id: 'serial', type: 'transport.serial', title: 'Serial', x: 32, y: 32, config: {}, status: { state: 'idle' as const } },
      { id: 'term', type: 'widget.term', title: 'Term', x: 520, y: 32, config: {}, status: { state: 'idle' as const } },
    ];
    const duplexEdges = [
      { id: 'fwd', fromNodeId: 'serial', fromPort: 'rx', toNodeId: 'term', toPort: 'in', policy: 'ring-overwrite' as const },
      { id: 'rev', fromNodeId: 'term', fromPort: 'tx', toNodeId: 'serial', toPort: 'tx', policy: 'ring-overwrite' as const },
    ];
    const portLayouts = computeAllNodePortLayouts(duplexNodes, duplexEdges, (n) =>
      n.id === 'serial'
        ? [
            { id: 'tx', label: 'TX', direction: 'in', kinds: ['bytes'] },
            { id: 'rx', label: 'RX', direction: 'out', kinds: ['bytes'] },
          ]
        : [
            { id: 'in', label: 'IN', direction: 'in', kinds: ['bytes'] },
            { id: 'tx', label: 'OUT', direction: 'out', kinds: ['bytes'] },
          ],
    );
    // Both ports on left node face right; both ports on right node face left!
    expect(portLayouts.get('serial')!.byId.get('rx')!.side).toBe('right');
    expect(portLayouts.get('serial')!.byId.get('tx')!.side).toBe('right');
    expect(portLayouts.get('term')!.byId.get('in')!.side).toBe('left');
    expect(portLayouts.get('term')!.byId.get('tx')!.side).toBe('left');

    const boxLeft = { id: 'serial', x: 32, y: 32, width: 240, height: 110 };
    const boxRight = { id: 'term', x: 520, y: 32, width: 240, height: 140 };
    const pairMap = new Map([
      [boxLeft.id, boxLeft],
      [boxRight.id, boxRight],
    ]);
    const pairRoutes = computeAllFlowEdgeRoutes(duplexEdges, (nid, pid) => {
      const b = pairMap.get(nid)!;
      const entry = portLayouts.get(nid)!.byId.get(pid)!;
      return {
        x: entry.side === 'left' ? b.x : b.x + b.width,
        y: b.y + 49 + entry.index * 24,
        side: entry.side,
      };
    });
    const fwd = pairRoutes.get('fwd')!;
    const rev = pairRoutes.get('rev')!;
    expect(fwd.isReverse).toBe(false);
    expect(rev.isReverse).toBe(true);
    // Zero wrap-around past card backs: both stay strictly inside [boxLeft.right, boxRight.left]!
    expect(rev.bounds.minX).toBeGreaterThanOrEqual(boxLeft.x + boxLeft.width);
    expect(rev.bounds.maxX).toBeLessThanOrEqual(boxRight.x);
    // Ports on different rows (24px apart) stay cleanly parallel with ZERO bowing (single cubic segment each)!
    expect(fwd.midY).toBe(81);
    expect(rev.midY).toBe(105);
    expect(fwd.d.match(/ C /g)).toHaveLength(1);
    expect(rev.d.match(/ C /g)).toHaveLength(1);
    expect(rev.d).not.toContain(' L ');

    // 5) Even across a wide span, facing edges stay a pure single-segment Bezier with zero detour bowing
    const directSpan = computeFlowEdgeRoute({
      x1: 272,
      y1: 81,
      x2: 720,
      y2: 81,
      fromSide: 'right',
      toSide: 'left',
    });
    expect(directSpan.midY).toBe(81);
    expect(directSpan.d.match(/ C /g)).toHaveLength(1);
  });

  it('decouples runtime status from graph autosave, validates edges/snapshots/SDK/capabilities, and cleans up disabled plugin instances', async () => {
    const k = new WorkbenchKernel();
    const demoPlugin = definePlugin({
      manifest: {
        id: 'test.p0.contracts',
        name: 'P0 Contracts',
        version: '1.0.0',
        sdkVersion: '^1.0.0',
        runtime: 'main',
      },
      setup(ctx) {
        ctx.registerNode({
          type: 'test.bytes-src',
          category: 'transport',
          title: 'Bytes Src',
          ports: [{ id: 'rx', label: 'RX', direction: 'out', kinds: ['bytes'] }],
          defaultConfig: {},
          createInstance: (nctx) => ({
            invoke(action) {
              if (action === 'tickStatus') {
                nctx.setStatus({ state: 'running', label: `tick-${Date.now()}` });
                return true;
              }
              return null;
            },
          }),
        });
        ctx.registerNode({
          type: 'test.text-sink',
          category: 'processor',
          title: 'Text Sink',
          ports: [
            { id: 'in', label: 'IN', direction: 'in', kinds: ['text'] },
            { id: 'out', label: 'OUT', direction: 'out', kinds: ['text'] },
          ],
          defaultConfig: {},
          createInstance: () => ({}),
        });
        ctx.registerWidget({
          type: 'p0-card',
          title: 'P0 Card',
          renderSurface: 'dom',
          ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['channels'] }],
          defaultConfig: { gain: 1 },
          mount() {},
        });
      },
    });

    k.registerBuiltins([codecStreamsPlugin, demoPlugin]);
    await k.boot();

    const src = k.flow.addNode('test.bytes-src', { id: 'p0_src' });
    const sink = k.flow.addNode('test.text-sink', { id: 'p0_sink' });
    const widget = k.ui.addWidget('p0-card', { id: 'p0_w1', nodeId: 'p0_wn1' });

    // 1) Runtime status updates MUST NOT trigger graph rebuilds or leak into exported snapshots
    let graphEmitCount = 0;
    const unsubGraph = k.flow.graph.subscribe(() => { graphEmitCount += 1; });
    await k.flow.invokeNode(src.id, 'tickStatus');
    await k.flow.invokeNode(src.id, 'tickStatus');
    expect(graphEmitCount).toBe(0);
    expect(k.flow.getNodeStatus(src.id)?.().state).toBe('running');
    expect(k.flow.exportSnapshot().nodes.find((n) => n.id === src.id)?.status.state).toBe('idle');
    unsubGraph();

    // 2) Strict kernel edge validation throws typed KernelError
    expect(() => k.flow.connect({ fromNodeId: 'missing', fromPort: 'rx', toNodeId: sink.id, toPort: 'in', policy: 'bounded-fifo' }))
      .toThrowError(KernelError);
    try {
      k.flow.connect({ fromNodeId: src.id, fromPort: 'rx', toNodeId: sink.id, toPort: 'in', policy: 'bounded-fifo' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(KernelError);
      expect((err as KernelError).code).toBe('INCOMPATIBLE_PORT_KIND');
    }
    try {
      k.flow.connect({ fromNodeId: sink.id, fromPort: 'in', toNodeId: sink.id, toPort: 'in', policy: 'bounded-fifo' });
      expect.unreachable();
    } catch (err) {
      expect((err as KernelError).code).toBe('INVALID_PORT_DIRECTION');
    }
    try {
      k.flow.connect({ fromNodeId: sink.id, fromPort: 'out', toNodeId: sink.id, toPort: 'in', policy: 'bounded-fifo' });
      expect.unreachable();
    } catch (err) {
      expect((err as KernelError).code).toBe('SELF_CONNECTION');
    }

    // 3) Widget <-> FlowNode unified config & removal + auto-codec orphan cleanup
    const pipe = k.flow.bindBytesToChannels(widget.nodeId, 'in', src.id, 'rx', 'codec.binary-frame');
    k.flow.updateNodeConfig(widget.nodeId, { gain: 3.5 });
    expect(k.ui.widgets().find((w) => w.id === widget.id)?.config.gain).toBe(3.5);
    // Removing the flow node removes the widget AND cleans up the orphaned autoCreated codec!
    k.flow.removeNode(widget.nodeId);
    expect(k.ui.widgets().some((w) => w.id === widget.id)).toBe(false);
    expect(k.flow.graph().nodes.some((n) => n.id === pipe.codecNodeId)).toBe(false);

    // 4) Duplicate registration throws KernelError('DUPLICATE_REGISTRATION')
    expect(() =>
      k.flow.registerNodeDefinition({
        type: 'test.bytes-src',
        category: 'transport',
        title: 'Dup',
        ports: [],
        defaultConfig: {},
        createInstance: () => ({}),
      }),
    ).toThrowError(KernelError);

    // 5) Plugin disable cleans up live node & widget instances
    k.ui.addWidget('p0-card', { id: 'p0_w2', nodeId: 'p0_wn2' });
    await k.plugins.disable('test.p0.contracts');
    expect(k.ui.widgets().some((w) => w.id === 'p0_w2')).toBe(false);
    expect(k.flow.graph().nodes.some((n) => n.id === src.id)).toBe(false);

    // 6) SDK semver & required capability enforcement
    expect(isSdkVersionCompatible('^1.0.0', '1.2.3')).toBe(true);
    expect(isSdkVersionCompatible('^2.0.0', '1.0.0')).toBe(false);
    k.registerBuiltins([
      definePlugin({
        manifest: {
          id: 'test.bad-sdk',
          name: 'Bad SDK',
          version: '1.0.0',
          sdkVersion: '^2.0.0',
          runtime: 'main',
        },
        setup() {},
      }),
      definePlugin({
        manifest: {
          id: 'test.req-webgpu',
          name: 'Req WebGPU',
          version: '1.0.0',
          sdkVersion: '^1.0.0',
          runtime: 'main',
          capabilities: { webgpu: 'required' },
        },
        setup() {},
      }),
    ]);
    await expect(k.plugins.enable('test.bad-sdk')).rejects.toMatchObject({ code: 'INCOMPATIBLE_SDK_VERSION' });
    await expect(k.plugins.enable('test.req-webgpu')).rejects.toMatchObject({ code: 'MISSING_REQUIRED_CAPABILITY' });

    // 7) Snapshot schema validation & v1 -> v2 migration
    expect(() => validateAndMigrateWorkspaceSnapshot({ version: 99, graph: { nodes: [], edges: [] } }))
      .toThrowError(KernelError);
    const migrated = validateAndMigrateWorkspaceSnapshot({
      version: 1,
      graph: { nodes: [{ id: 'n1', type: 'test.a' }], edges: [] },
      widgets: [],
    });
    expect(migrated.version).toBe(2);
    expect(migrated.tabs).toHaveLength(1);
    expect(migrated.drawerOpen).toBe(true);

    // 8) Honest telemetry: 0 frames => 0 FPS, deleted nodes purged, worker metrics tracked
    k.telemetry.recordWorkerMetric('worker-1', { busyRatio: 0.42, eventLoopLagMs: 1.5, activeNodes: 1 });
    const snap1 = k.telemetry.flush();
    expect(snap1.mainThread.fps).toBe(0);
    expect(snap1.nodes[src.id]).toBeUndefined();
    expect(snap1.workers['worker-1']).toEqual({ busyRatio: 0.42, eventLoopLagMs: 1.5, activeNodes: 1 });
    k.telemetry.removeWorker('worker-1');
    expect(k.telemetry.flush().workers['worker-1']).toBeUndefined();

    await k.dispose();
  });

  it('enforces real FlowEdge policies (bounded-fifo vs ring-overwrite drops), serial TX queue bounds, and monotonic batch timestamps', async () => {
    const k = new WorkbenchKernel();
    const receivedFifo: string[] = [];
    const receivedRingBytes: number[] = [];

    k.registerBuiltins([
      transportSerialPlugin,
      definePlugin({
        manifest: {
          id: 'test.policies',
          name: 'Policy Test',
          version: '1.0.0',
          sdkVersion: '^1.0.0',
          runtime: 'main',
        },
        setup(ctx) {
          ctx.registerNode({
            type: 'test.src',
            category: 'transport',
            title: 'Src',
            ports: [
              { id: 'txt', label: 'TXT', direction: 'out', kinds: ['text'] },
              { id: 'raw', label: 'RAW', direction: 'out', kinds: ['bytes'] },
            ],
            defaultConfig: {},
            createInstance: () => ({}),
          });
          ctx.registerNode({
            type: 'test.dst',
            category: 'processor',
            title: 'Dst',
            ports: [
              { id: 'txt', label: 'TXT', direction: 'in', kinds: ['text'] },
              { id: 'raw', label: 'RAW', direction: 'in', kinds: ['bytes'] },
            ],
            defaultConfig: {},
            createInstance: () => ({
              onInput(portId, pkt) {
                if (portId === 'txt' && typeof pkt.payload === 'string') receivedFifo.push(pkt.payload);
                if (portId === 'raw' && pkt.payload instanceof Uint8Array) receivedRingBytes.push(pkt.payload.byteLength);
              },
            }),
          });
        },
      }),
    ]);
    await k.boot();

    const s = k.flow.addNode('test.src', { id: 'pol_src' });
    const d = k.flow.addNode('test.dst', { id: 'pol_dst' });

    // 1) Bounded-FIFO buffers while paused and delivers every item in exact order on resume
    const eFifo = k.flow.connect({ fromNodeId: s.id, fromPort: 'txt', toNodeId: d.id, toPort: 'txt', policy: 'bounded-fifo' });
    k.flow.setEdgePaused(eFifo.id, true);
    k.flow.dispatchPacket(s.id, 'txt', 'text', 'm1');
    k.flow.dispatchPacket(s.id, 'txt', 'text', 'm2');
    k.flow.dispatchPacket(s.id, 'txt', 'text', 'm3');
    expect(receivedFifo).toEqual([]);
    expect(k.flow.getEdgeFillRatio(eFifo.id)).toBeGreaterThan(0);
    k.flow.setEdgePaused(eFifo.id, false);
    expect(receivedFifo).toEqual(['m1', 'm2', 'm3']);
    expect(k.flow.getEdgeFillRatio(eFifo.id)).toBe(0);

    // 2) ring-overwrite byte edge writes into real ByteRing, reports real fillRatio & droppedBytes on overrun
    const eRing = k.flow.connect({ fromNodeId: s.id, fromPort: 'raw', toNodeId: d.id, toPort: 'raw', policy: 'ring-overwrite' });
    k.flow.setEdgePaused(eRing.id, true);
    k.flow.dispatchPacket(s.id, 'raw', 'bytes', new Uint8Array(40000));
    k.flow.dispatchPacket(s.id, 'raw', 'bytes', new Uint8Array(40000)); // exceeds 65536 capacity -> overwrites oldest
    expect(k.flow.getEdgeFillRatio(eRing.id)).toBe(1);
    k.flow.setEdgePaused(eRing.id, false);
    const edgeMetric = k.telemetry.flush().edges[eRing.id];
    expect(edgeMetric.droppedBytes).toBe(80000 - 65536);
    expect(receivedRingBytes.reduce((a, b) => a + b, 0)).toBe(65536);

    // 3) Serial TX bounded queue rejects overflow instead of growing unboundedly
    const ser = k.flow.addNode('transport.web-serial', { id: 'ser_tx_cap' });
    let releaseFirstWrite!: () => void;
    const blockingPort: SerialPortLike = {
      readable: null,
      writable: new WritableStream<Uint8Array>({
        write() {
          return new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
        },
      }),
      async open() {},
      async close() {},
    };
    await k.flow.invokeNode(ser.id, 'connect', blockingPort);
    const p1 = k.flow.invokeNode(ser.id, 'write', new Uint8Array(1024));
    await expect(k.flow.invokeNode(ser.id, 'write', new Uint8Array(SERIAL_TX_MAX_QUEUE_BYTES + 1)))
      .rejects.toThrow(/发送队列已满/);
    releaseFirstWrite();
    await p1;
    await k.flow.invokeNode(ser.id, 'disconnect');

    // 4) Batched frames get strictly monotonic interpolated timestamps (not identical timestamps)
    const imuCfg = CUSTOM_FRAME_PRESETS.find((p) => p.id === 'mcu-imu-i16')!.config;
    const fA = encodeCustomFrame(imuCfg, [1, 2, 3]);
    const fB = encodeCustomFrame(imuCfg, [4, 5, 6]);
    const fC = encodeCustomFrame(imuCfg, [7, 8, 9]);
    const batch = new Uint8Array(fA.length * 3);
    batch.set(fA, 0);
    batch.set(fB, fA.length);
    batch.set(fC, fA.length * 2);
    const binParser = new CustomBinaryFrameParser();
    const block = binParser.push(batch, imuCfg, 1000);
    expect(block!.timestamps[0]).toBeLessThan(block!.timestamps[1]);
    expect(block!.timestamps[1]).toBeLessThan(block!.timestamps[2]);
    expect(block!.timestamps[2]).toBeCloseTo(1000, 4);

    // 5) operatePort allows safe retry after an expired timeout (verify non-hung open works after failure)
    let openAttempts = 0;
    const flakyPort: SerialPortLike = {
      readable: null,
      writable: null,
      async open() {
        openAttempts += 1;
        if (openAttempts === 1) throw new Error('busy');
      },
      async close() {},
    };
    await expect(operatePort(flakyPort, 'open', { baudRate: 115200 })).rejects.toThrow('busy');
    await expect(operatePort(flakyPort, 'open', { baudRate: 115200 })).resolves.toBeUndefined();

    await k.dispose();
  });

  it('wires all 7 default workspace edges cleanly on initWorkspace, importWorkspace, and resetWorkspace', async () => {
    const k = new WorkbenchKernel();
    const uiWidgetsStub = definePlugin({
      manifest: {
        id: 'test.default-widgets',
        name: 'Default Widgets Stub',
        version: '1.0.0',
        sdkVersion: '^1.0.0',
        runtime: 'main',
      },
      setup(ctx) {
        ctx.registerWidget({
          type: 'scope',
          title: '实时多通道示波器',
          renderSurface: 'canvas2d',
          ports: [{ id: 'in', label: '多通道波形输入', direction: 'in', kinds: ['channels'] }],
          defaultConfig: {},
          mount() {},
        });
        ctx.registerWidget({
          type: 'controls',
          title: '双向参数控制面板',
          renderSurface: 'dom',
          ports: [
            { id: 'out', label: '控制事件输出', direction: 'out', kinds: ['event'] },
            { id: 'bytes', label: '指令字节输出', direction: 'out', kinds: ['bytes'] },
          ],
          defaultConfig: {},
          mount() {},
        });
        ctx.registerWidget({
          type: 'terminal',
          title: '数据日志 & 发送终端',
          renderSurface: 'dom',
          ports: [
            { id: 'rx', label: '接收日志输入', direction: 'in', kinds: ['bytes', 'text', 'json'], allowLoopback: true },
            { id: 'tx', label: '发送字节输出', direction: 'out', kinds: ['bytes'] },
          ],
          defaultConfig: {},
          mount() {},
        });
      },
    });

    k.registerBuiltins([
      transportSerialPlugin,
      transportMockPlugin,
      toolLoopbackPlugin,
      codecStreamsPlugin,
      uiWidgetsStub,
    ]);
    await k.boot();

    const buildFactory = () => {
      const mainTab = k.ui.tabs()[0];
      const serialTab = k.ui.addTab('串口终端', 'tab_serial');
      const serialNode = k.flow.addNode('transport.web-serial', { id: 'serial_main', title: 'Web Serial 串口' });
      const mockNode = k.flow.addNode('transport.mock', { id: 'mock_main', title: '虚拟高速信号源' });
      const scopeWidget = k.ui.addWidget('scope', { id: 'w_scope', tabId: mainTab.id, nodeId: 'node_scope' });
      const controlsWidget = k.ui.addWidget('controls', { id: 'w_controls', tabId: mainTab.id, nodeId: 'node_controls' });
      const terminalWidget = k.ui.addWidget('terminal', { id: 'w_terminal', tabId: mainTab.id, nodeId: 'node_terminal' });
      const serialTerminal = k.ui.addWidget('terminal', { id: 'w_serial_terminal', tabId: serialTab.id, nodeId: 'node_serial_terminal' });

      k.flow.bindBytesToChannels(scopeWidget.nodeId, 'in', mockNode.id, 'rx', 'codec.binary-frame', {
        policy: 'ring-overwrite',
        managedBy: `scope-in:${scopeWidget.nodeId}`,
      });
      k.flow.replaceInput(terminalWidget.nodeId, 'rx', { nodeId: mockNode.id, portId: 'ack' }, {
        policy: 'bounded-fifo',
        managedBy: `term-rx:${terminalWidget.nodeId}`,
      });
      k.flow.replaceOutput(terminalWidget.nodeId, 'tx', { nodeId: mockNode.id, portId: 'control' }, {
        policy: 'bounded-fifo',
        managedBy: `term-tx:${terminalWidget.nodeId}`,
      });
      k.flow.replaceOutput(controlsWidget.nodeId, 'out', { nodeId: mockNode.id, portId: 'control' }, {
        policy: 'bounded-fifo',
        managedBy: `ctrl-out:${controlsWidget.nodeId}`,
      });
      k.flow.replaceInput(serialTerminal.nodeId, 'rx', { nodeId: serialNode.id, portId: 'rx' }, {
        policy: 'ring-overwrite',
        managedBy: `term-rx:${serialTerminal.nodeId}`,
      });
      k.flow.replaceOutput(serialTerminal.nodeId, 'tx', { nodeId: serialNode.id, portId: 'tx' }, {
        policy: 'bounded-fifo',
        managedBy: `term-tx:${serialTerminal.nodeId}`,
      });
    };

    k.setDefaultWorkspaceFactory(buildFactory);
    await k.initWorkspace();

    const assertAllSevenEdges = () => {
      const edges = k.flow.graph().edges;
      expect(edges).toHaveLength(7);
      expect(edges.some((e) => e.fromNodeId === 'mock_main' && e.fromPort === 'rx' && e.toPort === 'in')).toBe(true);
      expect(edges.some((e) => e.fromPort === 'out' && e.toNodeId === 'node_scope' && e.toPort === 'in')).toBe(true);
      expect(edges.some((e) => e.fromNodeId === 'mock_main' && e.fromPort === 'ack' && e.toNodeId === 'node_terminal' && e.toPort === 'rx')).toBe(true);
      expect(edges.some((e) => e.fromNodeId === 'node_terminal' && e.fromPort === 'tx' && e.toNodeId === 'mock_main' && e.toPort === 'control')).toBe(true);
      expect(edges.some((e) => e.fromNodeId === 'node_controls' && e.fromPort === 'out' && e.toNodeId === 'mock_main' && e.toPort === 'control')).toBe(true);
      expect(edges.some((e) => e.fromNodeId === 'serial_main' && e.fromPort === 'rx' && e.toNodeId === 'node_serial_terminal' && e.toPort === 'rx')).toBe(true);
      expect(edges.some((e) => e.fromNodeId === 'node_serial_terminal' && e.fromPort === 'tx' && e.toNodeId === 'serial_main' && e.toPort === 'tx')).toBe(true);
    };

    assertAllSevenEdges();

    // Roundtrip export -> import
    const exported = k.storage.exportWorkspace();
    await k.storage.importWorkspace(exported);
    assertAllSevenEdges();

    // Reset workspace
    await k.storage.resetWorkspace();
    assertAllSevenEdges();

    await k.dispose();
  });
});
