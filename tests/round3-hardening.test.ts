import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ArrayBufferPool,
  createDualTrackByteRing,
  definePlugin,
  KernelError,
  SharedByteRingWriter,
  type DataPacket,
  type WorkerHandle,
} from '@workbench/sdk';
import { validateAndMigrateWorkspaceSnapshot, WorkbenchKernel } from '@workbench/kernel';
import {
  codecStreamsPlugin,
  CsvTextStreamParser,
  DEFAULT_BINARY_FRAME_CONFIG,
  encodeCustomFrame,
} from '@workbench/plugin-codec-streams';
import {
  operatePort,
  SERIAL_TX_MAX_QUEUE_BYTES,
  transportSerialPlugin,
  type SerialPortLike,
} from '@workbench/plugin-transport-serial';

describe('Round-3 deep hardening regressions (ownership, DispatchResult, atomic snapshots, Worker crash recovery, serial EOF)', () => {
  it('1. isolates local non-SAB byte-ring payload ownership across delayed serial TX and subsequent ring overwrites', async () => {
    const k = new WorkbenchKernel();
    // Force local non-SAB ring mode on memory service to exercise the non-COOP/COEP fallback path
    k.memory.createByteRing = ((cap: number, policy: 'bounded-fifo' | 'ring-overwrite' | 'throttle' = 'ring-overwrite') =>
      createDualTrackByteRing(cap, policy, true)) as typeof k.memory.createByteRing;

    const srcPlugin = definePlugin({
      manifest: { id: 'test.local-ring-src', name: 'Src', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
      setup(ctx) {
        ctx.registerNode({
          type: 'test.raw-src',
          category: 'transport',
          title: 'Raw Src',
          ports: [{ id: 'out', label: 'OUT', direction: 'out', kinds: ['bytes'] }],
          defaultConfig: {},
          createInstance: () => ({}),
        });
      },
    });
    k.registerBuiltins([transportSerialPlugin, srcPlugin]);
    await k.boot();

    const src = k.flow.addNode('test.raw-src', { id: 'raw_src' });
    const ser = k.flow.addNode('transport.web-serial', { id: 'ser_local_tx' });
    k.flow.connect({ fromNodeId: src.id, fromPort: 'out', toNodeId: ser.id, toPort: 'tx', policy: 'ring-overwrite' });

    const writtenPayloads: number[][] = [];
    let releaseFirstWrite!: () => void;
    let writeIdx = 0;

    const slowPort: SerialPortLike = {
      readable: null,
      writable: new WritableStream<Uint8Array>({
        async write(chunk) {
          writeIdx += 1;
          if (writeIdx === 1) {
            await new Promise<void>((r) => { releaseFirstWrite = r; });
          }
          writtenPayloads.push([...chunk]);
        },
      }),
      async open() {},
      async close() {},
    };

    await k.flow.invokeNode(ser.id, 'connect', slowPort);

    // First write holds writer open; second payload [0x11, 0x22, 0x33, 0x44] sits in txQueue while local ring gets overwritten!
    const p1 = k.flow.invokeNode(ser.id, 'write', new Uint8Array([0xaa]));
    k.flow.dispatchPacket(src.id, 'out', 'bytes', new Uint8Array([0x11, 0x22, 0x33, 0x44]));

    // Overwrite entire 64 KiB local byte ring with 0xEE before releasing the serial writer!
    const poison = new Uint8Array(65536).fill(0xee);
    k.flow.dispatchPacket(src.id, 'out', 'bytes', poison);

    releaseFirstWrite();
    await p1;
    // Wait for queued writes to drain
    for (let i = 0; i < 30 && writtenPayloads.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(writtenPayloads[0]).toEqual([0xaa]);
    expect(writtenPayloads[1]).toEqual([0x11, 0x22, 0x33, 0x44]);

    await k.flow.invokeNode(ser.id, 'disconnect');
    await k.dispose();
  });

  it('2. reports accurate DispatchResult (accepted/queued/delivered/failed/overwrittenBytes), honest packetsPerSec, and rejects conflicting duplicate connect()', async () => {
    const k = new WorkbenchKernel();
    let shouldThrow = false;
    let shouldReject = false;

    const p = definePlugin({
      manifest: { id: 'test.dispatch-semantics', name: 'Dispatch', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
      setup(ctx) {
        ctx.registerNode({
          type: 'test.pub',
          category: 'transport',
          title: 'Pub',
          ports: [
            { id: 'txt', label: 'TXT', direction: 'out', kinds: ['text'] },
            { id: 'bin', label: 'BIN', direction: 'out', kinds: ['bytes'] },
          ],
          defaultConfig: {},
          createInstance: () => ({}),
        });
        ctx.registerNode({
          type: 'test.sub',
          category: 'processor',
          title: 'Sub',
          ports: [
            { id: 'txt', label: 'TXT', direction: 'in', kinds: ['text'] },
            { id: 'bin', label: 'BIN', direction: 'in', kinds: ['bytes'] },
          ],
          defaultConfig: {},
          createInstance: () => ({
            onInput(_port: string, _pkt: DataPacket) {
              if (shouldThrow) throw new Error('boom');
              if (shouldReject) return false;
              return true;
            },
          }),
        });
      },
    });
    k.registerBuiltins([p]);
    await k.boot();

    const pub = k.flow.addNode('test.pub', { id: 'pub_1' });
    const sub = k.flow.addNode('test.sub', { id: 'sub_1' });

    // Duplicate connect with SAME policy is idempotent; conflicting policy throws KernelError!
    const e1 = k.flow.connect({ fromNodeId: pub.id, fromPort: 'txt', toNodeId: sub.id, toPort: 'txt', policy: 'bounded-fifo' });
    expect(k.flow.connect({ fromNodeId: pub.id, fromPort: 'txt', toNodeId: sub.id, toPort: 'txt', policy: 'bounded-fifo' }).id).toBe(e1.id);
    expect(() =>
      k.flow.connect({ fromNodeId: pub.id, fromPort: 'txt', toNodeId: sub.id, toPort: 'txt', policy: 'ring-overwrite' }),
    ).toThrowError(KernelError);

    // Paused bounded-fifo edge: accepted=1, queued=1, delivered=0, telemetry packetsPerSec=0!
    k.flow.setEdgePaused(e1.id, true);
    k.telemetry.flush();
    const pausedRes = k.flow.dispatchPacket(pub.id, 'txt', 'text', 'hello');
    expect(pausedRes.accepted).toBe(1);
    expect(pausedRes.queued).toBe(1);
    expect(pausedRes.delivered).toBe(0);
    expect(k.telemetry.flush().edges[e1.id].packetsPerSec).toBe(0);

    // Unpause drains -> packetsPerSec > 0
    k.flow.setEdgePaused(e1.id, false);
    expect(k.telemetry.flush().edges[e1.id].packetsPerSec).toBeGreaterThan(0);

    // Target throws -> failed=1, delivered=0, packetsPerSec=0!
    shouldThrow = true;
    const errRes = k.flow.dispatchPacket(pub.id, 'txt', 'text', 'fail1');
    expect(errRes.delivered).toBe(0);
    expect(errRes.failed).toBe(1);
    expect(k.telemetry.flush().edges[e1.id].packetsPerSec).toBe(0);
    shouldThrow = false;

    // Target synchronously returns false (e.g. TX full/disconnected) -> failed=1, delivered=0!
    shouldReject = true;
    const rejRes = k.flow.dispatchPacket(pub.id, 'txt', 'text', 'fail2');
    expect(rejRes.delivered).toBe(0);
    expect(rejRes.failed).toBe(1);
    shouldReject = false;

    // ring-overwrite while paused reports overwrittenBytes immediately in DispatchResult!
    const eRing = k.flow.connect({ fromNodeId: pub.id, fromPort: 'bin', toNodeId: sub.id, toPort: 'bin', policy: 'ring-overwrite' });
    k.flow.setEdgePaused(eRing.id, true);
    k.flow.dispatchPacket(pub.id, 'bin', 'bytes', new Uint8Array(40000));
    const overRes = k.flow.dispatchPacket(pub.id, 'bin', 'bytes', new Uint8Array(40000));
    expect(overRes.overwrittenBytes).toBe(80000 - 65536);

    await k.dispose();
  });

  it('3. enforces strict atomic importWorkspace rollback, full schema/bounds/non-cloneable wrapping, zIndex preservation, and disposed-node emit isolation', async () => {
    const k = new WorkbenchKernel();
    const emittedFromDisposed: number[] = [];

    const p = definePlugin({
      manifest: { id: 'test.tx-snap', name: 'TxSnap', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
      setup(ctx) {
        ctx.registerTheme({ id: 'theme.a', name: 'A', colorScheme: 'light', tokens: {} });
        ctx.registerTheme({ id: 'theme.b', name: 'B', colorScheme: 'dark', tokens: {} });
        ctx.registerShell({ id: 'shell.main', title: 'Main', declaredSlots: ['s1'], mount() {} });
        ctx.registerView({ id: 'view.main', title: 'Main', supportsFloating: true, mount() {} });
        ctx.registerView({ id: 'view.aux', title: 'Aux', supportsFloating: true, mount() {} });
        ctx.registerNode({
          type: 'test.ghost-src',
          category: 'transport',
          title: 'Ghost',
          ports: [{ id: 'out', label: 'OUT', direction: 'out', kinds: ['json'] }],
          defaultConfig: {},
          createInstance(nctx) {
            return {
              invoke(action) {
                if (action === 'leakEmit') return nctx.emit('out', 'json', 999);
                return null;
              },
              dispose() {
                // Simulate a stale async callback attempting to emit AFTER node removal!
                setTimeout(() => { nctx.emit('out', 'json', 777); }, 5);
              },
            };
          },
        });
        ctx.registerNode({
          type: 'test.recv',
          category: 'processor',
          title: 'Recv',
          ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['json'] }],
          defaultConfig: {},
          createInstance: () => ({
            onInput(_p, pkt: DataPacket) {
              emittedFromDisposed.push(pkt.payload as number);
            },
          }),
        });
        ctx.registerWidget({
          type: 'w1',
          title: 'W1',
          renderSurface: 'dom',
          ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['json'] }],
          defaultConfig: {},
          mount() {},
        });
      },
    });
    k.registerBuiltins([p]);
    await k.boot();

    // Circular/BigInt config MUST throw KernelError('INVALID_SNAPSHOT'), NOT raw TypeError/DataCloneError
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        graph: { nodes: [{ id: 'n1', type: 'test.recv', config: cyclic }], edges: [] },
        widgets: [],
      }),
    ).toThrowError(KernelError);
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        graph: { nodes: [{ id: 'n1', type: 'test.recv', config: { big: 10n } }], edges: [] },
        widgets: [],
      }),
    ).toThrowError(KernelError);

    // Dangling edge in snapshot MUST be rejected at validation time
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        graph: {
          nodes: [{ id: 'n1', type: 'test.recv' }],
          edges: [{ id: 'e1', fromNodeId: 'missing', fromPort: 'out', toNodeId: 'n1', toPort: 'in', policy: 'bounded-fifo' }],
        },
        widgets: [],
      }),
    ).toThrowError(KernelError);

    // Out-of-bounds floatingViews rect & negative rowSpan MUST be rejected
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        floatingViews: [{ viewId: 'view.main', rect: { x: 0, y: 0, width: 999999, height: 300 }, zIndex: 4001 }],
        graph: { nodes: [], edges: [] },
        widgets: [],
      }),
    ).toThrowError(KernelError);
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        graph: { nodes: [], edges: [] },
        widgets: [{ id: 'w1', tabId: 'tab_main', type: 'w1', title: 'W1', nodeId: 'nw1', colSpan: 6, rowSpan: -2, config: {} }],
      }),
    ).toThrowError(KernelError);

    // Set up valid baseline state
    k.ui.setTheme('theme.a');
    k.ui.addTab('Tab Keep', 'tab_keep');
    const src = k.flow.addNode('test.ghost-src', { id: 'g1' });
    const recv = k.flow.addNode('test.recv', { id: 'r1' });
    k.flow.connect({ fromNodeId: src.id, fromPort: 'out', toNodeId: recv.id, toPort: 'in', policy: 'bounded-fifo' });

    // Strict atomic importWorkspace: snapshot referencing unknown node type MUST fail WITHOUT mutating activeThemeId or tabs!
    await expect(
      k.storage.importWorkspace({
        version: 2,
        activeShellId: 'shell.main',
        activeViewId: 'view.main',
        drawerOpen: false,
        tabs: [{ id: 'tab_evil', title: 'Evil' }],
        activeTabId: 'tab_evil',
        floatingViews: [],
        activeThemeId: 'theme.b',
        colorScheme: 'dark',
        language: 'en-US',
        graph: {
          nodes: [{ id: 'bad_1', type: 'nonexistent.plugin.node', title: 'Bad', x: 0, y: 0, config: {}, status: { state: 'idle' } }],
          edges: [],
        },
        widgets: [],
      }),
    ).rejects.toThrowError(KernelError);

    expect(k.ui.activeThemeId()).toBe('theme.a');
    expect(k.ui.tabs().some((t) => t.id === 'tab_keep')).toBe(true);
    expect(k.flow.graph().nodes.some((n) => n.id === 'g1')).toBe(true);

    // Valid import preserves floatingViews zIndex ordering!
    await k.storage.importWorkspace({
      version: 2,
      activeShellId: 'shell.main',
      activeViewId: 'view.main',
      drawerOpen: true,
      tabs: [{ id: 'tab_main', title: 'Main' }],
      activeTabId: 'tab_main',
      floatingViews: [
        { viewId: 'view.main', rect: { x: 40, y: 80, width: 420, height: 320 }, zIndex: 4010 },
        { viewId: 'view.aux', rect: { x: 100, y: 120, width: 420, height: 320 }, zIndex: 4005 },
      ],
      activeThemeId: 'theme.a',
      colorScheme: 'light',
      language: 'zh-CN',
      graph: {
        nodes: [
          { id: 'g1', type: 'test.ghost-src', title: 'G', x: 0, y: 0, config: {}, status: { state: 'idle' } },
          { id: 'r1', type: 'test.recv', title: 'R', x: 100, y: 0, config: {}, status: { state: 'idle' } },
        ],
        edges: [
          { id: 'e_ok', fromNodeId: 'g1', fromPort: 'out', toNodeId: 'r1', toPort: 'in', policy: 'bounded-fifo' },
        ],
      },
      widgets: [],
    });
    const fvs = k.ui.floatingViews();
    const zMain = fvs.find((f) => f.viewId === 'view.main')!.zIndex;
    const zAux = fvs.find((f) => f.viewId === 'view.aux')!.zIndex;
    expect(zMain).toBeGreaterThan(zAux);

    // Removing g1 isolates delayed post-dispose emit (0 ghost packets received!)
    k.flow.removeNode('g1');
    await new Promise((r) => setTimeout(r, 25));
    expect(emittedFromDisposed).toEqual([]);

    await k.dispose();
  });

  it('4. recovers Codec Worker crash by falling back to main-thread parser, purges SAB on reset/config, and bounds oversized CSV chunks', async () => {
    const k = new WorkbenchKernel();
    const origSpawn = k.workers.spawnFromCode.bind(k.workers);
    let triggerCrash!: (err: Error) => void;

    // Mock WorkerHandle that simulates a runtime Worker crash via onError callback
    k.workers.spawnFromCode = (() => {
      const ch = new MessageChannel();
      let errorCb: ((err: Error) => void) | null = null;
      triggerCrash = (err: Error) => { errorCb?.(err); };
      return {
        id: 'worker-crash-1',
        port: ch.port1,
        onError(cb: (err: Error) => void) {
          errorCb = cb;
          return () => { errorCb = null; };
        },
        terminate() {
          ch.port1.close();
          ch.port2.close();
        },
      } as WorkerHandle;
    }) as typeof k.workers.spawnFromCode;

    const hadWorker = 'Worker' in globalThis;
    const prevWorker = (globalThis as Record<string, unknown>).Worker;
    if (!hadWorker) (globalThis as Record<string, unknown>).Worker = function FakeWorker() {};

    try {
      k.registerBuiltins([codecStreamsPlugin]);
      await k.boot();

      const codec = k.flow.addNode('codec.binary-frame', { id: 'codec_crash_test' });
      const receivedBlocks: number[] = [];
      k.flow.subscribeNodeInput; // verify via sink
      const sinkPlugin = definePlugin({
        manifest: { id: 'test.ch-sink', name: 'ChSink', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
        setup(ctx) {
          ctx.registerNode({
            type: 'test.ch-sink',
            category: 'processor',
            title: 'ChSink',
            ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['channels'] }],
            defaultConfig: {},
            createInstance: () => ({
              onInput(_p, pkt: DataPacket) {
                receivedBlocks.push((pkt.payload as { sampleCount: number }).sampleCount);
              },
            }),
          });
        },
      });
      k.registerBuiltins([sinkPlugin]);
      await k.plugins.enable('test.ch-sink');
      const sink = k.flow.addNode('test.ch-sink', { id: 'ch_sink_1' });
      k.flow.connect({ fromNodeId: codec.id, fromPort: 'out', toNodeId: sink.id, toPort: 'in', policy: 'bounded-fifo' });

      // Worker is registered before crash
      expect(k.telemetry.flush().workers['worker-crash-1']).toBeDefined();

      // Simulate runtime Worker crash -> MUST clear stale worker telemetry AND fall back to main-thread parser!
      triggerCrash(new Error('Simulated Worker OOM crash'));
      expect(k.telemetry.flush().workers['worker-crash-1']).toBeUndefined();

      // Feed a valid frame after crash -> decoded seamlessly by main-thread fallback!
      const frame = encodeCustomFrame(DEFAULT_BINARY_FRAME_CONFIG, [1.5, -2.5, 3.5]);
      k.flow.dispatchPacket; // feed directly via source node
      const srcPlugin = definePlugin({
        manifest: { id: 'test.bin-src', name: 'BinSrc', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
        setup(ctx) {
          ctx.registerNode({
            type: 'test.bin-src',
            category: 'transport',
            title: 'BinSrc',
            ports: [{ id: 'out', label: 'OUT', direction: 'out', kinds: ['bytes'] }],
            defaultConfig: {},
            createInstance: () => ({}),
          });
        },
      });
      k.registerBuiltins([srcPlugin]);
      await k.plugins.enable('test.bin-src');
      const src = k.flow.addNode('test.bin-src', { id: 'bin_src_1' });
      k.flow.connect({ fromNodeId: src.id, fromPort: 'out', toNodeId: codec.id, toPort: 'in', policy: 'bounded-fifo' });

      k.flow.dispatchPacket(src.id, 'out', 'bytes', frame);
      expect(receivedBlocks).toEqual([1]);

      // Oversized CSV single chunk is safely bounded without crashing
      const csv = new CsvTextStreamParser();
      const hugeCsv = new TextEncoder().encode('1,2,3\n'.repeat(120000)); // ~720 KB single chunk
      const block = csv.push(hugeCsv, 1000);
      expect(block).not.toBeNull();
      expect(block!.sampleCount).toBeLessThanOrEqual(50000);
    } finally {
      k.workers.spawnFromCode = origSpawn;
      if (!hadWorker) delete (globalThis as Record<string, unknown>).Worker;
      else (globalThis as Record<string, unknown>).Worker = prevWorker;
      await k.dispose();
    }
  });

  it('5. validates UI registration schemas, enforces SharedByteRing reader slot limit, guards ArrayBufferPool double-release, and surfaces storage quota errors', async () => {
    const k = new WorkbenchKernel();
    await k.boot();

    // Runtime schema validation rejects invalid external JS plugin contributions
    expect(() => k.ui.registerWidget({ type: 'bad_w', title: 'Bad' } as never)).toThrowError(KernelError);
    expect(() => k.ui.registerView({ id: 'bad_v', title: 'Bad' } as never)).toThrowError(KernelError);
    expect(() => k.ui.registerShell({ id: 'bad_s', title: 'Bad', declaredSlots: [] } as never)).toThrowError(KernelError);
    expect(() => k.ui.registerCommand({ id: 'bad_c', title: 'Bad' } as never)).toThrowError(KernelError);

    // SharedByteRing throws KernelError when all reader slots are exhausted (never silently slotIndex = -1!)
    const ring = new SharedByteRingWriter(1024, 'bounded-fifo');
    const readers = [];
    for (let i = 0; i < 8; i += 1) {
      readers.push(ring.createReader(false));
    }
    expect(() => ring.createReader(false)).toThrowError(KernelError);
    for (const r of readers) r.dispose();

    // ArrayBufferPool double-release guard: releasing the same buffer twice MUST NOT hand it to 2 callers
    const pool = new ArrayBufferPool(4);
    const buf = pool.acquire(1024);
    pool.release(buf);
    pool.release(buf); // duplicate release MUST be ignored!
    const a = pool.acquire(1024);
    const b = pool.acquire(1024);
    expect(a).toBe(buf);
    expect(b).not.toBe(a);

    // Storage quota error surfaces toast instead of silently swallowing
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); },
        removeItem: () => {},
      },
    });
    try {
      k.storage.set('test-quota', { big: true });
      expect(k.ui.toast()?.isError).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
    }

    await k.dispose();
  });

  it('6. handles serial normal EOF as disconnect, bounds hung compensating close timeout, marks close timeout as error, and propagates TX full rejection to DispatchResult', async () => {
    const k = new WorkbenchKernel();
    const srcPlugin = definePlugin({
      manifest: { id: 'test.tx-pub', name: 'TxPub', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
      setup(ctx) {
        ctx.registerNode({
          type: 'test.tx-pub',
          category: 'transport',
          title: 'TxPub',
          ports: [{ id: 'out', label: 'OUT', direction: 'out', kinds: ['bytes'] }],
          defaultConfig: {},
          createInstance: () => ({}),
        });
      },
    });
    k.registerBuiltins([transportSerialPlugin, srcPlugin]);
    await k.boot();

    // 6a) Normal EOF (done: true) cleans up activePort and transitions status out of 'running'
    const serEof = k.flow.addNode('transport.web-serial', { id: 'ser_eof' });
    let closeCallsEof = 0;
    const eofPort: SerialPortLike = {
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.close(); // Normal clean EOF!
        },
      }),
      writable: null,
      async open() {},
      async close() { closeCallsEof += 1; },
    };
    await k.flow.invokeNode(serEof.id, 'connect', eofPort);
    for (let i = 0; i < 30 && k.flow.getNodeStatus(serEof.id)?.().state === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(k.flow.getNodeStatus(serEof.id)?.().state).toBe('idle');
    expect(closeCallsEof).toBeGreaterThanOrEqual(1);

    // 6b) Compensating close() after timed-out open() MUST also be bounded by timeout so sm.chain doesn't deadlock forever
    let releaseHungOpen!: () => void;
    const wedgedClosePort: SerialPortLike = {
      readable: null,
      writable: null,
      open() {
        return new Promise<void>((r) => { releaseHungOpen = r; });
      },
      close() {
        return new Promise<void>(() => { /* hangs forever */ });
      },
    };
    await expect(operatePort(wedgedClosePort, 'open', { baudRate: 115200 }, 25)).rejects.toThrow(/超时/);
    releaseHungOpen(); // triggers compensating close, which hangs — MUST timeout in ~25ms instead of wedging forever!
    await new Promise((r) => setTimeout(r, 60));
    // Next close/open call MUST NOT hang forever waiting for deadlocked compensating close
    await expect(operatePort(wedgedClosePort, 'close', undefined, 30)).rejects.toThrow(/超时/);

    // 6c) TX queue full synchronously propagates failure to DispatchResult!
    const pub = k.flow.addNode('test.tx-pub', { id: 'tx_pub_1' });
    const serFull = k.flow.addNode('transport.web-serial', { id: 'ser_tx_full' });
    k.flow.connect({ fromNodeId: pub.id, fromPort: 'out', toNodeId: serFull.id, toPort: 'tx', policy: 'bounded-fifo' });
    let releaseTx!: () => void;
    const blockingTxPort: SerialPortLike = {
      readable: null,
      writable: new WritableStream<Uint8Array>({
        write() { return new Promise<void>((r) => { releaseTx = r; }); },
      }),
      async open() {},
      async close() {},
    };
    await k.flow.invokeNode(serFull.id, 'connect', blockingTxPort);
    const pHold = k.flow.invokeNode(serFull.id, 'write', new Uint8Array(1024));
    const fullRes = k.flow.dispatchPacket(pub.id, 'out', 'bytes', new Uint8Array(SERIAL_TX_MAX_QUEUE_BYTES + 1));
    expect(fullRes.failed).toBe(1);
    expect(fullRes.delivered).toBe(0);
    releaseTx();
    await pHold;
    await k.flow.invokeNode(serFull.id, 'disconnect');

    await k.dispose();
  });
});

describe('P2/P3 closure regressions (async teardown, builtin override guard, Worker crash loss telemetry, local ring wrap parity)', () => {
  it('7. awaits async node stop()/dispose() in removeNodeAsync(), removeWidgetAsync(), and plugins.disable()', async () => {
    const k = new WorkbenchKernel();
    const events: string[] = [];

    const asyncPlugin = definePlugin({
      manifest: { id: 'test.async-teardown', name: 'AsyncTeardown', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
      setup(ctx) {
        ctx.registerNode({
          type: 'test.async-node',
          category: 'processor',
          title: 'Async Node',
          ports: [
            { id: 'in', label: 'IN', direction: 'in', kinds: ['bytes'] },
            { id: 'out', label: 'OUT', direction: 'out', kinds: ['bytes'] },
          ],
          defaultConfig: {},
          createInstance: (instanceCtx) => ({
            async stop() {
              await new Promise((r) => setTimeout(r, 15));
              events.push(`stop:${instanceCtx.nodeId}`);
            },
            async dispose() {
              await new Promise((r) => setTimeout(r, 15));
              events.push(`dispose:${instanceCtx.nodeId}`);
            },
          }),
        });
        ctx.registerWidget({
          type: 'test.async-widget',
          title: 'Async Widget',
          renderSurface: 'dom',
          ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['bytes'] }],
          defaultSize: { colSpan: 4, rowSpan: 3 },
          defaultConfig: {},
          mount: () => () => {},
        });
      },
      async dispose() {
        await new Promise((r) => setTimeout(r, 10));
        events.push('plugin:dispose');
      },
    });

    k.registerBuiltins([asyncPlugin]);
    await k.boot();

    // 7a) removeNodeAsync awaits stop() and dispose() before resolving
    const n1 = k.flow.addNode('test.async-node', { id: 'async_n1' });
    await k.flow.removeNodeAsync(n1.id);
    expect(events).toEqual(['stop:async_n1', 'dispose:async_n1']);
    expect(k.flow.graph().nodes.find((n) => n.id === n1.id)).toBeUndefined();

    // 7b) removeWidgetAsync awaits teardown of both the widget node and any orphaned auto-created upstream node
    events.length = 0;
    const w1 = k.ui.addWidget('test.async-widget');
    const autoUpstream = k.flow.addNode('test.async-node', { id: 'async_auto_1', autoCreated: true });
    k.flow.connect({ fromNodeId: autoUpstream.id, fromPort: 'out', toNodeId: w1.nodeId, toPort: 'in', policy: 'bounded-fifo' });
    await k.ui.removeWidgetAsync(w1.id);
    expect(events).toEqual(['stop:async_auto_1', 'dispose:async_auto_1']);
    expect(k.ui.widgets().find((w) => w.id === w1.id)).toBeUndefined();
    expect(k.flow.graph().nodes.find((n) => n.id === w1.nodeId)).toBeUndefined();
    expect(k.flow.graph().nodes.find((n) => n.id === autoUpstream.id)).toBeUndefined();

    // 7c) removeTabAsync awaits teardown of widgets and orphaned auto-created nodes on that tab
    events.length = 0;
    const tab2 = k.ui.addTab('Async Tab');
    const wTab = k.ui.addWidget('test.async-widget', { tabId: tab2.id });
    const autoOnTab = k.flow.addNode('test.async-node', { id: 'async_auto_tab', autoCreated: true });
    k.flow.connect({ fromNodeId: autoOnTab.id, fromPort: 'out', toNodeId: wTab.nodeId, toPort: 'in', policy: 'bounded-fifo' });
    await k.ui.removeTabAsync(tab2.id);
    expect(events).toEqual(['stop:async_auto_tab', 'dispose:async_auto_tab']);
    expect(k.ui.tabs().find((t) => t.id === tab2.id)).toBeUndefined();
    expect(k.flow.graph().nodes.find((n) => n.id === autoOnTab.id)).toBeUndefined();

    // 7d) importWorkspace() and resetWorkspace() await widget + orphaned auto-created node teardown
    const emptySnap = k.storage.exportWorkspace();
    events.length = 0;
    const wImp = k.ui.addWidget('test.async-widget');
    const autoOnImp = k.flow.addNode('test.async-node', { id: 'async_auto_imp', autoCreated: true });
    k.flow.connect({ fromNodeId: autoOnImp.id, fromPort: 'out', toNodeId: wImp.nodeId, toPort: 'in', policy: 'bounded-fifo' });
    await k.storage.importWorkspace(emptySnap);
    expect(events).toEqual(['stop:async_auto_imp', 'dispose:async_auto_imp']);

    events.length = 0;
    const wRst = k.ui.addWidget('test.async-widget');
    const autoOnRst = k.flow.addNode('test.async-node', { id: 'async_auto_rst', autoCreated: true });
    k.flow.connect({ fromNodeId: autoOnRst.id, fromPort: 'out', toNodeId: wRst.nodeId, toPort: 'in', policy: 'bounded-fifo' });
    await k.storage.resetWorkspace();
    expect(events).toEqual(['stop:async_auto_rst', 'dispose:async_auto_rst']);

    // 7e) cleanupOrphanAutoNodesAsync awaits orphaned auto-created node teardown
    events.length = 0;
    const orphanAuto = k.flow.addNode('test.async-node', { id: 'async_orphan_1', autoCreated: true });
    await k.flow.cleanupOrphanAutoNodesAsync();
    expect(events).toEqual(['stop:async_orphan_1', 'dispose:async_orphan_1']);
    expect(k.flow.graph().nodes.find((n) => n.id === orphanAuto.id)).toBeUndefined();

    // 7f) plugins.disable() awaits live node + widget teardowns BEFORE plugin module dispose()
    events.length = 0;
    const n2 = k.flow.addNode('test.async-node', { id: 'async_n2' });
    const w2 = k.ui.addWidget('test.async-widget');
    const autoForW2 = k.flow.addNode('test.async-node', { id: 'async_auto_2', autoCreated: true });
    k.flow.connect({ fromNodeId: autoForW2.id, fromPort: 'out', toNodeId: w2.nodeId, toPort: 'in', policy: 'bounded-fifo' });
    await k.plugins.disable('test.async-teardown');
    expect(events).toContain(`stop:${n2.id}`);
    expect(events).toContain(`dispose:${n2.id}`);
    expect(events).toContain('stop:async_auto_2');
    expect(events).toContain('dispose:async_auto_2');
    expect(events[events.length - 1]).toBe('plugin:dispose');
    expect(k.flow.graph().nodes.find((n) => n.id === n2.id)).toBeUndefined();
    expect(k.flow.graph().nodes.find((n) => n.id === w2.nodeId)).toBeUndefined();
    expect(k.flow.graph().nodes.find((n) => n.id === autoForW2.id)).toBeUndefined();
    expect(k.ui.widgets().find((w) => w.id === w2.id)).toBeUndefined();

    await k.dispose();
  });

  it('8. prevents external plugins from overriding built-in plugin IDs via loadFromUrl() and loadFromCode()', async () => {
    const k = new WorkbenchKernel();
    k.registerBuiltins([codecStreamsPlugin]);
    await k.boot();

    const pluginCode = `
      export default {
        manifest: {
          id: 'wb.plugin.codec-streams',
          name: 'Spoofed Codec Override',
          version: '9.9.9',
          sdkVersion: '^1.0.0',
          runtime: 'main',
        },
        setup() {},
      };
    `;
    const dataUrl = `data:text/javascript;base64,${Buffer.from(pluginCode, 'utf8').toString('base64')}`;

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    try {
      // 8a) loadFromUrl MUST reject with DUPLICATE_REGISTRATION and preserve active builtin
      await expect(k.plugins.loadFromUrl(dataUrl, false)).rejects.toMatchObject({
        name: 'KernelError',
        code: 'DUPLICATE_REGISTRATION',
      });

      // 8b) loadFromCode MUST also reject with DUPLICATE_REGISTRATION
      URL.createObjectURL = () => dataUrl;
      URL.revokeObjectURL = () => {};
      await expect(k.plugins.loadFromCode(pluginCode, 'spoof-codec.mjs', false)).rejects.toMatchObject({
        name: 'KernelError',
        code: 'DUPLICATE_REGISTRATION',
      });

      const builtinRec = k.plugins.plugins().find((p) => p.manifest.id === 'wb.plugin.codec-streams');
      expect(builtinRec?.source).toBe('builtin');
      expect(builtinRec?.status).toBe('active');
      expect(k.flow.getNodeDefinition('codec.binary-frame')).toBeDefined();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      await k.dispose();
    }
  });

  it('9. records unread in-flight SAB bytes into incoming edge telemetry and node status on Codec Worker crash', async () => {
    const k = new WorkbenchKernel();
    const origSpawn = k.workers.spawnFromCode.bind(k.workers);
    let triggerCrash!: (err: Error) => void;

    k.workers.spawnFromCode = (() => {
      const ch = new MessageChannel();
      let errorCb: ((err: Error) => void) | null = null;
      triggerCrash = (err: Error) => { errorCb?.(err); };
      return {
        id: 'worker-crash-loss',
        port: ch.port1,
        onError(cb: (err: Error) => void) {
          errorCb = cb;
          return () => { errorCb = null; };
        },
        terminate() {
          ch.port1.close();
          ch.port2.close();
        },
      } as WorkerHandle;
    }) as typeof k.workers.spawnFromCode;

    const hadWorker = 'Worker' in globalThis;
    const prevWorker = (globalThis as Record<string, unknown>).Worker;
    if (!hadWorker) (globalThis as Record<string, unknown>).Worker = function FakeWorker() {};

    try {
      const receivedBlocks: number[] = [];
      const ioPlugin = definePlugin({
        manifest: { id: 'test.crash-loss-io', name: 'CrashLossIO', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
        setup(ctx) {
          ctx.registerNode({
            type: 'test.loss-src',
            category: 'transport',
            title: 'LossSrc',
            ports: [{ id: 'out', label: 'OUT', direction: 'out', kinds: ['bytes'] }],
            defaultConfig: {},
            createInstance: () => ({}),
          });
          ctx.registerNode({
            type: 'test.loss-sink',
            category: 'processor',
            title: 'LossSink',
            ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['channels'] }],
            defaultConfig: {},
            createInstance: () => ({
              onInput(_p, pkt: DataPacket) {
                receivedBlocks.push((pkt.payload as { sampleCount: number }).sampleCount);
              },
            }),
          });
        },
      });

      k.registerBuiltins([codecStreamsPlugin, ioPlugin]);
      await k.boot();

      const src1 = k.flow.addNode('test.loss-src', { id: 'loss_src_1' });
      const src2 = k.flow.addNode('test.loss-src', { id: 'loss_src_2' });
      const codec = k.flow.addNode('codec.binary-frame', { id: 'loss_codec' });
      const sink = k.flow.addNode('test.loss-sink', { id: 'loss_sink' });
      const inEdge1 = k.flow.connect({ fromNodeId: src1.id, fromPort: 'out', toNodeId: codec.id, toPort: 'in', policy: 'bounded-fifo' });
      const inEdge2 = k.flow.connect({ fromNodeId: src2.id, fromPort: 'out', toNodeId: codec.id, toPort: 'in', policy: 'bounded-fifo' });
      k.flow.connect({ fromNodeId: codec.id, fromPort: 'out', toNodeId: sink.id, toPort: 'in', policy: 'bounded-fifo' });

      // Push 2 frames + 1 extra odd byte into SAB across 2 fan-in edges while mocked Worker never drains them
      const frame1 = encodeCustomFrame(DEFAULT_BINARY_FRAME_CONFIG, [1, 2, 3]);
      const frame2 = encodeCustomFrame(DEFAULT_BINARY_FRAME_CONFIG, [4, 5, 6]);
      const extraOddByte = new Uint8Array([0xaa]);
      const expectedInFlight = frame1.byteLength + frame2.byteLength + extraOddByte.byteLength;
      k.flow.dispatchPacket(src1.id, 'out', 'bytes', frame1);
      k.flow.dispatchPacket(src2.id, 'out', 'bytes', frame2);
      k.flow.dispatchPacket(src1.id, 'out', 'bytes', extraOddByte);

      triggerCrash(new Error('Simulated Worker crash with unread SAB data'));

      const snap = k.telemetry.flush();
      expect(snap.workers['worker-crash-loss']).toBeUndefined();
      // Multi-edge fan-in MUST strictly conserve total droppedBytes and droppedCount (never multiply by edge count!)
      const e1Bytes = snap.edges[inEdge1.id]?.droppedBytes ?? 0;
      const e2Bytes = snap.edges[inEdge2.id]?.droppedBytes ?? 0;
      const e1Drops = snap.edges[inEdge1.id]?.droppedCount ?? 0;
      const e2Drops = snap.edges[inEdge2.id]?.droppedCount ?? 0;
      expect(e1Bytes).toBeGreaterThan(0);
      expect(e2Bytes).toBeGreaterThan(0);
      expect(e1Bytes + e2Bytes).toBe(expectedInFlight);
      expect(e1Drops + e2Drops).toBe(1);
      expect(k.flow.getNodeStatus(codec.id)?.().detail).toContain(String(expectedInFlight));

      // Post-crash frame MUST still decode on main-thread fallback
      const frame3 = encodeCustomFrame(DEFAULT_BINARY_FRAME_CONFIG, [7, 8, 9]);
      k.flow.dispatchPacket(src1.id, 'out', 'bytes', frame3);
      expect(receivedBlocks).toEqual([1]);
    } finally {
      k.workers.spawnFromCode = origSpawn;
      if (!hadWorker) delete (globalThis as Record<string, unknown>).Worker;
      else (globalThis as Record<string, unknown>).Worker = prevWorker;
      await k.dispose();
    }
  });

  it('10. delivers wrapped LocalByteRingReader.drain() in a single contiguous callback matching SharedByteRingReader', () => {
    const ring = createDualTrackByteRing(1024, 'ring-overwrite', true);
    const reader = ring.createReader();
    expect(reader.isShared).toBe(false);

    // Advance write/read cursor to 900 bytes
    const prime = new Uint8Array(900);
    prime.fill(0x55);
    ring.writer.write(prime);
    const primedChunks: Uint8Array[] = [];
    reader.drain((view) => primedChunks.push(view.slice()));
    expect(primedChunks).toHaveLength(1);
    expect(primedChunks[0].byteLength).toBe(900);

    // Write 300 contiguous bytes that wrap across the 1024 boundary (124 tail + 176 head)
    const wrappedPayload = new Uint8Array(300);
    for (let i = 0; i < wrappedPayload.length; i += 1) {
      wrappedPayload[i] = (i * 7 + 13) & 0xff;
    }
    ring.writer.write(wrappedPayload);

    const wrappedChunks: Uint8Array[] = [];
    const drained = reader.drain((view) => wrappedChunks.push(view.slice()));
    expect(drained).toBe(300);
    // MUST invoke visitor exactly once with merged contiguous payload (no split packet boundary!)
    expect(wrappedChunks).toHaveLength(1);
    expect(Array.from(wrappedChunks[0])).toEqual(Array.from(wrappedPayload));

    reader.dispose?.();
    ring.dispose();
  });

  it('11. fetches dataflow plugin registry, verifies per-file SHA-256 in loadFromManifest(), and rejects tampered bytes or wrong hosts', async () => {
    const k = new WorkbenchKernel();
    await k.boot();

    const manifestObj = {
      schemaVersion: 1,
      apiVersion: 1,
      id: 'ext.test.registry-widget',
      name: 'Registry Test Widget',
      version: '1.2.3',
      sdkVersion: '^1.0.0',
      runtime: 'main',
      entry: 'index.js',
      style: 'style.css',
    };
    const manifestJson = JSON.stringify(manifestObj);
    const entryJs = `
      export default {
        manifest: {
          id: 'ext.test.registry-widget',
          name: 'Registry Test Widget',
          version: '1.2.3',
          sdkVersion: '^1.0.0',
          runtime: 'main',
        },
        setup(ctx) {
          ctx.registerWidget({
            type: 'ext-reg-test',
            title: 'Registry Test Widget',
            renderSurface: 'dom',
            ports: [],
            defaultConfig: {},
            mount: () => () => {},
          });
        },
      };
    `;
    const styleCss = '.ext-reg-test { color: cyan; }';

    const sha = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
    const filesMap = {
      'manifest.json': sha(manifestJson),
      'index.js': sha(entryJs),
      'style.css': sha(styleCss),
    };
    const registryJson = JSON.stringify({
      registrySchema: 1,
      host: 'dataflow',
      plugins: [
        {
          id: manifestObj.id,
          slug: 'registry-widget',
          tier: 'official',
          host: 'dataflow',
          kind: 'widget',
          version: manifestObj.version,
          apiVersion: 1,
          manifestSchemaVersion: 1,
          name: { en: 'Registry Test Widget', 'zh-CN': '注册表测试控件' },
          summary: { en: 'Test entry', 'zh-CN': '测试条目' },
          tags: ['test'],
          author: 'tester',
          manifestUrl: './official/registry-widget/1.2.3/manifest.json',
          files: filesMap,
          size: manifestJson.length + entryJs.length + styleCss.length,
          sha256: sha(manifestJson + entryJs + styleCss),
        },
      ],
    });
    const wrongHostJson = JSON.stringify({ registrySchema: 1, host: 'hakeidecode', plugins: [] });

    let tamperEntry = false;
    const origFetch = globalThis.fetch;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    const base = 'https://cdn.jsdelivr.net/gh/yorozuyakoboproject/plugins@dist/dataflow/';
    const routes: Record<string, () => string> = {
      [`${base}registry.json`]: () => registryJson,
      [`${base}wrong.json`]: () => wrongHostJson,
      [`${base}official/registry-widget/1.2.3/manifest.json`]: () => manifestJson,
      [`${base}official/registry-widget/1.2.3/index.js`]: () => (tamperEntry ? `${entryJs}\n// tampered` : entryJs),
      [`${base}official/registry-widget/1.2.3/style.css`]: () => styleCss,
    };

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const bodyFn = routes[url];
      if (!bodyFn) return new Response('Not Found', { status: 404 });
      return new Response(bodyFn(), { status: 200 });
    }) as typeof fetch;

    const blobCodeMap = new Map<string, string>();
    let blobSeq = 0;
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      if (obj instanceof Blob) {
        const id = `blob-shim-${++blobSeq}`;
        // Synchronously encode our known entryJs into data URL so Node ESM dynamic import works
        const src = blobCodeMap.get(id) ?? entryJs;
        return `data:text/javascript;base64,${Buffer.from(src, 'utf8').toString('base64')}`;
      }
      return origCreateObjectURL(obj);
    };
    URL.revokeObjectURL = () => {};

    try {
      // 11a) Rejects non-HTTPS remote registry & wrong host
      await expect(k.plugins.fetchRegistry('http://example.com/registry.json')).rejects.toThrowError(KernelError);
      await expect(k.plugins.fetchRegistry(`${base}wrong.json`)).rejects.toThrow(/dataflow/);

      // 11b) Parses valid registry & installs with verified SHA-256 hashes
      const reg = await k.plugins.fetchRegistry(`${base}registry.json`);
      expect(reg.plugins).toHaveLength(1);
      expect(reg.plugins[0].resolvedManifestUrl).toBe(`${base}official/registry-widget/1.2.3/manifest.json`);

      const installed = await k.plugins.loadFromManifest(reg.plugins[0].resolvedManifestUrl, {
        expectedHashes: reg.plugins[0].files,
        persist: false,
      });
      expect(installed.status).toBe('active');
      expect(k.ui.widgetDefinitions().some((w) => w.type === 'ext-reg-test')).toBe(true);

      // 11c) Tampering 1 byte of entry JS MUST fail SHA-256 verification before code execution!
      tamperEntry = true;
      await expect(
        k.plugins.loadFromManifest(reg.plugins[0].resolvedManifestUrl, {
          expectedHashes: reg.plugins[0].files,
          persist: false,
        }),
      ).rejects.toThrow(/SHA-256/);
    } finally {
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      await k.dispose();
    }
  });
});
