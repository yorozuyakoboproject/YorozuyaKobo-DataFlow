import { describe, expect, it } from 'vitest';
import { Worker as NodeWorker } from 'node:worker_threads';
import {
  definePlugin,
  KernelError,
  SharedByteRingWriter,
  type DataPacket,
  type WorkerHandle,
} from '@workbench/sdk';
import { validateAndMigrateWorkspaceSnapshot, WorkbenchKernel } from '@workbench/kernel';
import {
  codecStreamsPlugin,
  createCodecWorkerBridge,
  DEFAULT_BINARY_FRAME_CONFIG,
  encodeCustomFrame,
} from '@workbench/plugin-codec-streams';
import {
  operatePort,
  transportSerialPlugin,
  type SerialPortLike,
} from '@workbench/plugin-transport-serial';

describe('Concurrency, ownership, state-machine, and contract hardening regressions', () => {
  it('prevents torn reads across real OS worker_threads under continuous SAB ring-overwrite contention', async () => {
    // 4096-byte SAB ring with 64-byte uniform-fill records: every record has bytes [tag, tag, ..., tag]
    // Under wrap-around contention, if writer overwrites data BEFORE publishing IDX_RESERVE_SEQ,
    // the worker thread can read mixed bytes from two different generations (torn read).
    const writer = new SharedByteRingWriter(4096, 'ring-overwrite');
    const desc = writer.getDescriptor();
    expect(desc.kind).toBe('shared-byte-ring');
    const sab = desc.buffer!;

    const ctrl = new Int32Array(new SharedArrayBuffer(16)); // [0]=stopFlag, [1]=readyFlag

    const readerCode = `
      const { parentPort, workerData } = require('node:worker_threads');
      const sab = workerData.sab;
      const ctrl = new Int32Array(workerData.ctrl);
      const header = new Int32Array(sab, 0, 32);
      const IDX_WRITE_SEQ = 0;
      const IDX_CAPACITY = 1;
      const IDX_RESERVE_SEQ = 4;
      const cap = Atomics.load(header, IDX_CAPACITY) >>> 0;
      const mask = cap - 1;
      const data = new Uint8Array(sab, 128, cap);
      const out = new Uint8Array(cap);

      let readSeq = 0;
      let totalBytes = 0;
      let tornCount = 0;
      let checkedAlignedFrames = 0;
      let droppedBytes = 0;

      Atomics.store(ctrl, 1, 1);

      while (Atomics.load(ctrl, 0) === 0) {
        let got = 0;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const wBefore = Atomics.load(header, IDX_WRITE_SEQ) >>> 0;
          const rBefore = Atomics.load(header, IDX_RESERVE_SEQ) >>> 0;
          const oldestValid = ((rBefore - cap) >>> 0);
          if (((rBefore - readSeq) >>> 0) > cap) {
            droppedBytes += ((rBefore - readSeq) >>> 0) - cap;
            readSeq = oldestValid;
          }
          const signedAvail = (wBefore - readSeq) | 0;
          if (signedAvail <= 0) {
            if (wBefore !== rBefore) continue;
            break;
          }
          const avail = Math.min(signedAvail, cap);
          const startSeq = readSeq;
          const start = startSeq & mask;
          const first = Math.min(avail, cap - start);
          out.set(data.subarray(start, start + first), 0);
          if (avail > first) out.set(data.subarray(0, avail - first), first);
          const rAfter = Atomics.load(header, IDX_RESERVE_SEQ) >>> 0;
          if (((rAfter - startSeq) >>> 0) <= cap) {
            readSeq = (startSeq + avail) >>> 0;
            got = avail;
            break;
          }
          droppedBytes += ((rAfter - startSeq) >>> 0) - cap;
          readSeq = (rAfter - cap) >>> 0;
        }

        if (got > 0) {
          totalBytes += got;
          // Every 64-byte aligned frame starts at global seq % 64 === 0 and must contain 64 identical bytes!
          const endSeq = readSeq;
          const startSeq = (endSeq - got) >>> 0;
          const firstAligned = (startSeq + 63) & ~63;
          for (let seq = firstAligned; seq + 64 <= endSeq; seq += 64) {
            const off = (seq - startSeq) >>> 0;
            const expected = out[off];
            checkedAlignedFrames += 1;
            for (let k = 1; k < 64; k += 1) {
              if (out[off + k] !== expected) {
                tornCount += 1;
                break;
              }
            }
          }
        }
      }

      parentPort.postMessage({ totalBytes, checkedAlignedFrames, tornCount, droppedBytes });
    `;

    const worker = new NodeWorker(readerCode, {
      eval: true,
      workerData: { sab, ctrl: ctrl.buffer },
    });

    // Wait for worker thread to spin up
    while (Atomics.load(ctrl, 1) === 0) {
      await new Promise((r) => setTimeout(r, 2));
    }

    // Writer hammers the 4096-byte ring with 64-byte uniform frames in bursts across many wrap-arounds
    const frame = new Uint8Array(64);
    let tag = 1;
    for (let round = 0; round < 60; round += 1) {
      for (let burst = 0; burst < 128; burst += 1) {
        frame.fill(tag & 0xff);
        writer.write(frame);
        tag = (tag + 1) & 0xff || 1;
      }
      // Brief 1ms yield between 8 KiB bursts (2× ring capacity each) so worker reads both mid-burst & between bursts
      await new Promise((r) => setTimeout(r, 1));
    }

    Atomics.store(ctrl, 0, 1);
    const result = await new Promise<{
      totalBytes: number;
      checkedAlignedFrames: number;
      tornCount: number;
      droppedBytes: number;
    }>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    await worker.terminate();

    expect(result.checkedAlignedFrames).toBeGreaterThan(50);
    expect(result.tornCount).toBe(0);
  });

  it('does not drop startup frames written to Codec Worker SAB before init completes and reports SAB overwrite drops', async () => {
    // Harness simulating real Worker async startup delay using a delayed MessageChannel + NodeWorker executing CODEC_WORKER_SOURCE
    const kernel = new WorkbenchKernel();
    await kernel.boot();

    const spawned: Array<{ nodeWorker: NodeWorker; delayedInitDeliver?: () => void }> = [];
    const origSpawnFromCode = kernel.workers.spawnFromCode.bind(kernel.workers);

    // Override spawnFromCode to run the real CODEC_WORKER_SOURCE in a Node worker_thread with delayed `init` delivery
    kernel.workers.spawnFromCode = ((code: string) => {
      const ch = new MessageChannel();
      const nw = new NodeWorker(
        `
        const { parentPort } = require('node:worker_threads');
        globalThis.self = globalThis;
        ${code}
        parentPort.on('message', (data) => {
          if (typeof globalThis.onmessage === 'function') {
            globalThis.onmessage({ data });
          }
        });
        `,
        { eval: true },
      );

      // Intercept port1.postMessage to deliberately delay the initial 'init' message so push() writes BEFORE init!
      const rawPost = ch.port1.postMessage.bind(ch.port1);
      const entry: { nodeWorker: NodeWorker; delayedInitDeliver?: () => void } = { nodeWorker: nw };
      let initBuffered: unknown = null;
      (ch.port1 as unknown as { postMessage: (msg: unknown, transfer?: Transferable[]) => void }).postMessage = (
        msg: unknown,
        transfer?: Transferable[],
      ) => {
        if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'init') {
          initBuffered = msg;
          entry.delayedInitDeliver = () => {
            if (initBuffered) {
              rawPost(initBuffered);
              initBuffered = null;
            }
          };
          return;
        }
        if (transfer) rawPost(msg, transfer);
        else rawPost(msg);
      };

      nw.postMessage({ type: '__wb_init_port__', port: ch.port2 }, [ch.port2 as unknown as import('node:worker_threads').TransferListItem]);
      spawned.push(entry);

      return {
        id: 'worker-test-1',
        port: ch.port1,
        terminate: () => {
          ch.port1.close();
          void nw.terminate();
        },
      } satisfies WorkerHandle;
    }) as typeof kernel.workers.spawnFromCode;

    // Ensure Worker & Blob globals exist so createCodecWorkerBridge activates
    const hadWorker = 'Worker' in globalThis;
    const prevWorker = (globalThis as Record<string, unknown>).Worker;
    if (!hadWorker) (globalThis as Record<string, unknown>).Worker = function FakeWorker() {};

    try {
      const ctx = kernel.createPluginContext('test.codec-worker', []);
      const decodedBlocks: number[] = [];
      let reportedDroppedBytes = 0;

      const bridge = createCodecWorkerBridge(
        'binary',
        ctx,
        'codec_startup_test',
        structuredClone(DEFAULT_BINARY_FRAME_CONFIG),
        (block) => {
          decodedBlocks.push(block.sampleCount);
        },
        (stats) => {
          if (typeof stats.droppedBytes === 'number') {
            reportedDroppedBytes = Math.max(reportedDroppedBytes, stats.droppedBytes);
          }
        },
      );

      expect(bridge).not.toBeNull();
      expect(bridge!.usesSharedRing).toBe(true);

      // Push 3 valid binary frames BEFORE Worker receives `init`!
      const frame = encodeCustomFrame(DEFAULT_BINARY_FRAME_CONFIG, [1.25, -2.5, 3.75]);
      const startupBurst = new Uint8Array(frame.byteLength * 3);
      startupBurst.set(frame, 0);
      startupBurst.set(frame, frame.byteLength);
      startupBurst.set(frame, frame.byteLength * 2);
      bridge!.push(startupBurst, 1000);

      // Now deliver the delayed `init` message to the Worker!
      spawned[0].delayedInitDeliver?.();

      // Wait up to 400ms for startup frames to be decoded (MUST NOT be skipped!)
      for (let i = 0; i < 40 && decodedBlocks.reduce((a, b) => a + b, 0) < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(decodedBlocks.reduce((a, b) => a + b, 0)).toBe(3);

      // Now overwhelm the 256 KiB SAB ring in one synchronous burst to force overwrite drops
      const huge = new Uint8Array(300 * 1024);
      bridge!.push(huge, 2000);
      for (let i = 0; i < 40 && reportedDroppedBytes === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(reportedDroppedBytes).toBeGreaterThan(0);

      bridge!.dispose();
    } finally {
      kernel.workers.spawnFromCode = origSpawnFromCode;
      if (!hadWorker) delete (globalThis as Record<string, unknown>).Worker;
      else (globalThis as Record<string, unknown>).Worker = prevWorker;
      await kernel.dispose();
    }
  });

  it('closes serial BYOB pooled ArrayBuffer ownership on single-chunk, multi-chunk, and error paths without pinning 32KiB buffers', async () => {
    const k = new WorkbenchKernel();
    k.registerBuiltins([transportSerialPlugin]);
    await k.boot();

    const ser = k.flow.addNode('transport.web-serial', { id: 'ser_byob_test', config: { batchMs: 0 } });
    const received: Uint8Array[] = [];
    k.flow.subscribeNodeInput; // verify emit by connecting a test sink
    const sinkPlugin = definePlugin({
      manifest: { id: 'test.byob-sink', name: 'Sink', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
      setup(ctx) {
        ctx.registerNode({
          type: 'test.sink',
          category: 'processor',
          title: 'Sink',
          ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['bytes'] }],
          defaultConfig: {},
          createInstance: () => ({
            onInput(_p, pkt: DataPacket) {
              if (pkt.payload instanceof Uint8Array) received.push(pkt.payload);
            },
          }),
        });
      },
    });
    k.registerBuiltins([sinkPlugin]);
    await k.plugins.enable('test.byob-sink');
    const sink = k.flow.addNode('test.sink', { id: 'byob_sink' });
    k.flow.connect({ fromNodeId: ser.id, fromPort: 'rx', toNodeId: sink.id, toPort: 'in', policy: 'bounded-fifo' });

    let chunkIdx = 0;
    const chunks = [
      new Uint8Array([1, 2, 3, 4]),
      new Uint8Array([5, 6, 7, 8, 9, 10]),
      new Uint8Array([11, 12]),
    ];

    const byteReadable = new ReadableStream({
      type: 'bytes',
      pull(controller: ReadableByteStreamController) {
        if (chunkIdx < chunks.length) {
          const src = chunks[chunkIdx++];
          const req = controller.byobRequest;
          if (req && req.view) {
            const view = new Uint8Array(req.view.buffer, req.view.byteOffset, src.byteLength);
            view.set(src);
            req.respond(src.byteLength);
          } else {
            controller.enqueue(src);
          }
        } else {
          controller.close();
        }
      },
    }) as unknown as ReadableStream<Uint8Array>;

    const port: SerialPortLike = {
      readable: byteReadable,
      writable: null,
      async open() {},
      async close() {},
    };

    await k.flow.invokeNode(ser.id, 'connect', port);
    for (let i = 0; i < 30 && received.length < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(received).toHaveLength(3);
    expect([...received[0]]).toEqual([1, 2, 3, 4]);
    // Single-chunk emitted payloads MUST NOT retain a 32 KiB pooled backing ArrayBuffer!
    expect(received[0].buffer.byteLength).toBe(4);
    expect(received[1].buffer.byteLength).toBe(6);
    // Subsequent BYOB reads MUST reuse the released 32 KiB pooled buffer (hit ratio > 0)!
    expect(k.memory.bufferPoolHitRatio).toBeGreaterThan(0);

    await k.flow.invokeNode(ser.id, 'disconnect');

    // Error path on BYOB read must exit cleanly without crashing or leaking unhandled errors
    const errReadable = new ReadableStream({
      type: 'bytes',
      pull() {
        throw new Error('simulated USB disconnect');
      },
    }) as unknown as ReadableStream<Uint8Array>;
    const errPort: SerialPortLike = {
      readable: errReadable,
      writable: null,
      async open() {},
      async close() {},
    };
    await k.flow.invokeNode(ser.id, 'connect', errPort);
    await new Promise((r) => setTimeout(r, 25));
    expect(k.flow.getNodeStatus(ser.id)?.().state).not.toBe('running');

    await k.dispose();
  });

  it('serializes operatePort across timeouts so a hung open never interleaves with a retry or closes a newly opened port', async () => {
    let activeOps = 0;
    let maxConcurrentOps = 0;
    let releaseHungOpen!: () => void;
    let openCalls = 0;
    let closeCalls = 0;

    const flakyPort: SerialPortLike = {
      readable: null,
      writable: null,
      async open() {
        openCalls += 1;
        activeOps += 1;
        maxConcurrentOps = Math.max(maxConcurrentOps, activeOps);
        try {
          if (openCalls === 1) {
            await new Promise<void>((resolve) => { releaseHungOpen = resolve; });
          }
        } finally {
          activeOps -= 1;
        }
      },
      async close() {
        closeCalls += 1;
        activeOps += 1;
        maxConcurrentOps = Math.max(maxConcurrentOps, activeOps);
        try {
          await new Promise((r) => setTimeout(r, 5));
        } finally {
          activeOps -= 1;
        }
      },
    };

    // First open times out quickly (custom 30ms timeout)
    await expect(operatePort(flakyPort, 'open', { baudRate: 115200 }, 30)).rejects.toThrow(/超时/);

    // Immediately issue a second open while the first is still hanging:
    // It MUST NOT interleave concurrently with open #1!
    const retryPromise = operatePort(flakyPort, 'open', { baudRate: 115200 }, 500);
    await new Promise((r) => setTimeout(r, 15));
    expect(maxConcurrentOps).toBe(1);

    // Release hung open #1 -> state machine reconciles cleanly (closes stale open #1, then runs open #2)
    releaseHungOpen();
    await retryPromise;

    expect(maxConcurrentOps).toBe(1);
    expect(openCalls).toBe(2);
    expect(closeCalls).toBe(1);
  });

  it('enforces strict snapshot referential integrity, rejects legacy lossless policy, blocks widget/node collisions, and cleans orphan codecs', async () => {
    // 1) Legacy `lossless` policy MUST be rejected (no backward compat)
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        graph: {
          nodes: [
            { id: 'a', type: 't.a' },
            { id: 'b', type: 't.b' },
          ],
          edges: [{ id: 'e1', fromNodeId: 'a', fromPort: 'out', toNodeId: 'b', toPort: 'in', policy: 'lossless' }],
        },
        widgets: [],
      }),
    ).toThrowError(KernelError);

    // 2) Duplicate node IDs, edge IDs, widget IDs, tab IDs MUST be rejected
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        graph: {
          nodes: [
            { id: 'dup', type: 't.a' },
            { id: 'dup', type: 't.a' },
          ],
          edges: [],
        },
        widgets: [],
      }),
    ).toThrowError(KernelError);

    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        tabs: [
          { id: 't1', title: 'A' },
          { id: 't1', title: 'B' },
        ],
        graph: { nodes: [], edges: [] },
        widgets: [],
      }),
    ).toThrowError(KernelError);

    // 3) Invalid floatingViews rect MUST be rejected
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        floatingViews: [{ viewId: '', rect: { x: 'bad', y: 0, width: -10, height: 100 }, zIndex: 1 }],
        graph: { nodes: [], edges: [] },
        widgets: [],
      }),
    ).toThrowError(KernelError);

    // 4) Widget nodeId colliding with a non-widget node in snapshot MUST be rejected
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        graph: { nodes: [{ id: 'serial_main', type: 'transport.web-serial' }], edges: [] },
        widgets: [{ id: 'w1', tabId: 'tab_main', type: 'scope', title: 'S', nodeId: 'serial_main', colSpan: 6, rowSpan: 1, config: {} }],
      }),
    ).toThrowError(KernelError);

    // 4b) Oversized DoS snapshot (> 256 nodes) MUST be rejected
    expect(() =>
      validateAndMigrateWorkspaceSnapshot({
        version: 2,
        graph: {
          nodes: Array.from({ length: 300 }, (_, i) => ({ id: `n_${i}`, type: 't.a' })),
          edges: [],
        },
        widgets: [],
      }),
    ).toThrowError(KernelError);

    // 5) Runtime addWidget rejects duplicate widget ID AND nodeId colliding with a non-matching node
    const k = new WorkbenchKernel();
    const p = definePlugin({
      manifest: { id: 'test.snap-guard', name: 'Guard', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
      setup(ctx) {
        ctx.registerWidget({
          type: 'card',
          title: 'Card',
          renderSurface: 'dom',
          ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['channels'] }],
          defaultConfig: {},
          mount() {},
        });
      },
    });
    k.registerBuiltins([codecStreamsPlugin, transportSerialPlugin, p]);
    await k.boot();

    k.flow.addNode('transport.web-serial', { id: 'serial_1' });
    expect(() => k.ui.addWidget('card', { id: 'w_conflict', nodeId: 'serial_1' })).toThrowError(KernelError);
    k.ui.addWidget('card', { id: 'w_unique', nodeId: 'n_unique' });
    expect(() => k.ui.addWidget('card', { id: 'w_unique', nodeId: 'n_unique_2' })).toThrowError(KernelError);

    // 6) importWorkspace strictly rejects snapshots with dangling edges atomically (never partially imports)
    await expect(
      k.storage.importWorkspace({
        version: 2,
        activeShellId: 'wb.shell.workbench',
        activeViewId: 'view.workspace',
        drawerOpen: true,
        tabs: [{ id: 'tab_main', title: '主画布' }],
        activeTabId: 'tab_main',
        floatingViews: [],
        activeThemeId: 'wb.theme.glass',
        colorScheme: 'system',
        language: 'zh-CN',
        graph: {
          nodes: [
            { id: 'serial_1', type: 'transport.web-serial', title: 'Serial', x: 0, y: 0, config: {}, status: { state: 'idle' } },
            { id: 'auto_codec_1', type: 'codec.binary-frame', title: 'Auto', x: 100, y: 0, config: {}, status: { state: 'idle' }, autoCreated: true },
          ],
          edges: [
            { id: 'e_in', fromNodeId: 'serial_1', fromPort: 'rx', toNodeId: 'auto_codec_1', toPort: 'in', policy: 'ring-overwrite' },
            { id: 'e_bad', fromNodeId: 'auto_codec_1', fromPort: 'out', toNodeId: 'missing_scope', toPort: 'in', policy: 'ring-overwrite' },
          ],
        },
        widgets: [],
      }),
    ).rejects.toThrowError(KernelError);
    expect(k.flow.graph().nodes.some((n) => n.id === 'auto_codec_1')).toBe(false);

    await k.dispose();
  });

  it('tracks SAB deallocation accurately, separates drop counts from delivered packet rates, returns dispatch backpressure, and cleans async plugin timers on disable', async () => {
    const k = new WorkbenchKernel();
    let timerFiresAfterDisable = 0;
    let disabled = false;

    const asyncPlugin = definePlugin({
      manifest: { id: 'test.async-lifecycle', name: 'Async', version: '1.0.0', sdkVersion: '^1.0.0', runtime: 'main' },
      setup(ctx) {
        ctx.registerNode({
          type: 'test.ticker',
          category: 'transport',
          title: 'Ticker',
          ports: [{ id: 'rx', label: 'RX', direction: 'out', kinds: ['bytes'] }],
          defaultConfig: {},
          createInstance(nctx) {
            const iv = setInterval(() => {
              if (disabled) timerFiresAfterDisable += 1;
              nctx.emit('rx', 'bytes', new Uint8Array([1, 2, 3, 4]));
            }, 10);
            return {
              dispose() {
                clearInterval(iv);
              },
            };
          },
        });
        ctx.registerNode({
          type: 'test.consumer',
          category: 'processor',
          title: 'Consumer',
          ports: [{ id: 'in', label: 'IN', direction: 'in', kinds: ['bytes'] }],
          defaultConfig: {},
          createInstance: () => ({}),
        });
      },
    });

    k.registerBuiltins([asyncPlugin]);
    await k.boot();

    const src = k.flow.addNode('test.ticker', { id: 'tick_1' });
    const dst = k.flow.addNode('test.consumer', { id: 'cons_1' });

    const beforeSab = k.memory.sabAllocatedBytes;
    const eRing = k.flow.connect({ fromNodeId: src.id, fromPort: 'rx', toNodeId: dst.id, toPort: 'in', policy: 'ring-overwrite' });
    if (k.memory.sharedMemorySupported) {
      expect(k.memory.sabAllocatedBytes).toBeGreaterThan(beforeSab);
    }

    // Disconnecting the ring-overwrite edge MUST decrement sabAllocatedBytes cleanly
    k.flow.disconnect(eRing.id);
    expect(k.memory.sabAllocatedBytes).toBe(beforeSab);

    // Bounded-FIFO overflow returns real backpressure status & does NOT inflate delivered packetsPerSec!
    const eFifo = k.flow.connect({ fromNodeId: src.id, fromPort: 'rx', toNodeId: dst.id, toPort: 'in', policy: 'bounded-fifo' });
    k.flow.setEdgePaused(eFifo.id, true);
    k.telemetry.flush(); // reset window
    // Push 1 giant 3 MiB packet exceeding 2 MiB bounded-fifo cap -> rejected immediately
    const res = k.flow.dispatchPacket(src.id, 'rx', 'bytes', new Uint8Array(3 * 1024 * 1024));
    expect(res.dropped).toBe(1);
    expect(res.backpressured).toBe(true);
    const snap = k.telemetry.flush();
    expect(snap.edges[eFifo.id].packetsPerSec).toBe(0);
    expect(snap.edges[eFifo.id].droppedCount).toBeGreaterThanOrEqual(1);
    expect(snap.edges[eFifo.id].windowDroppedCount).toBeGreaterThanOrEqual(1);
    // Next idle flush resets windowDroppedCount while keeping cumulative droppedCount
    const snap2 = k.telemetry.flush();
    expect(snap2.edges[eFifo.id].windowDroppedCount).toBe(0);
    expect(snap2.edges[eFifo.id].droppedCount).toBeGreaterThanOrEqual(1);

    // Disabling plugin disposes live node timers cleanly
    await k.plugins.disable('test.async-lifecycle');
    disabled = true;
    await new Promise((r) => setTimeout(r, 40));
    expect(timerFiresAfterDisable).toBe(0);
    expect(k.flow.graph().nodes).toHaveLength(0);

    await k.dispose();
  });
});
