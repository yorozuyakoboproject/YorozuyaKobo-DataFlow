import {
  SAB_HEADER_BYTES,
  SAB_IDX_CAPACITY,
  SAB_IDX_READER_BASE,
  SAB_IDX_RESERVE_SEQ,
  SAB_IDX_WRITE_SEQ,
  SAB_MAX_READER_SLOTS,
  type ByteRingWriter,
  type ColumnarBlock,
  type PluginContext,
  type WorkerHandle,
} from '@workbench/sdk';
import type { BinaryFrameConfig } from './custom-frame.js';
import type { CsvTextConfig } from './config-panels.js';
import { createCodecCore } from './parser-core.js';

export interface CodecWorkerStats {
  validFrames: number;
  badFrames: number;
  busyRatio: number;
  eventLoopLagMs: number;
  droppedBytes: number;
  queueFillRatio: number;
}

export interface CodecWorkerBridge<TConfig> {
  readonly workerId: string;
  readonly usesSharedRing: boolean;
  readonly isAlive: boolean;
  push(chunk: Uint8Array, timestamp: number): void;
  updateConfig(cfg: TConfig): void;
  reset(): void;
  dispose(): void;
}

const MAX_FALLBACK_INFLIGHT_CHUNKS = 16;

function buildCodecWorkerSource(): string {
  return `
const HEADER_BYTES = ${SAB_HEADER_BYTES};
const IDX_WRITE_SEQ = ${SAB_IDX_WRITE_SEQ};
const IDX_CAPACITY = ${SAB_IDX_CAPACITY};
const IDX_RESERVE_SEQ = ${SAB_IDX_RESERVE_SEQ};
const IDX_READER_BASE = ${SAB_IDX_READER_BASE};
const MAX_READER_SLOTS = ${SAB_MAX_READER_SLOTS};
const MAX_INFLIGHT_BLOCKS = 8;

const codecCore = (${createCodecCore.toString()})();
const binParser = codecCore.createBinaryParser();
const csvParser = codecCore.createCsvParser();

let mode = 'binary';
let cfg = null;
let epoch = 0;
let inFlightBlocks = 0;
let lastWakeTimestamp = 0;

// SAB ring reader state (optional when crossOriginIsolated)
let sabHeader = null;
let sabData = null;
let sabCap = 0;
let sabMask = 0;
let sabSlot = -1;
let sabReadSeq = 0;
let sabDroppedBytes = 0;
let sabPeakFillRatio = 0;
let sabScratch = new Uint8Array(0);

function attachSab(sab) {
  sabHeader = new Int32Array(sab, 0, HEADER_BYTES / 4);
  sabCap = Atomics.load(sabHeader, IDX_CAPACITY) >>> 0;
  sabMask = sabCap - 1;
  sabData = new Uint8Array(sab, HEADER_BYTES, sabCap);
  // Start at seq 0 on dedicated newly-created SAB so bytes written before Worker 'init' completes are NEVER skipped!
  sabReadSeq = 0;
  sabDroppedBytes = 0;
  sabPeakFillRatio = 0;
  sabSlot = -1;
  for (let s = 0; s < MAX_READER_SLOTS; s += 1) {
    const activeIdx = IDX_READER_BASE + s * 2;
    if (Atomics.compareExchange(sabHeader, activeIdx, 0, 1) === 0) {
      Atomics.store(sabHeader, activeIdx + 1, sabReadSeq | 0);
      sabSlot = s;
      break;
    }
  }
}

function purgeSabUnread() {
  if (!sabHeader) return;
  // Advance reader seq to current writeSeq so unread stale pre-reset / pre-config bytes are discarded!
  sabReadSeq = Atomics.load(sabHeader, IDX_WRITE_SEQ) >>> 0;
  if (sabSlot >= 0) Atomics.store(sabHeader, IDX_READER_BASE + sabSlot * 2 + 1, sabReadSeq | 0);
}

function drainSab() {
  if (!sabHeader || !sabData) return null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const wBefore = Atomics.load(sabHeader, IDX_WRITE_SEQ) >>> 0;
    const rBefore = Atomics.load(sabHeader, IDX_RESERVE_SEQ) >>> 0;
    const lag = (rBefore - sabReadSeq) >>> 0;
    if (lag > sabCap) {
      sabDroppedBytes += lag - sabCap;
      sabReadSeq = (rBefore - sabCap) >>> 0;
      if (sabSlot >= 0) Atomics.store(sabHeader, IDX_READER_BASE + sabSlot * 2 + 1, sabReadSeq | 0);
      sabPeakFillRatio = 1;
    }
    const signedAvail = (wBefore - sabReadSeq) | 0;
    if (signedAvail <= 0) {
      if (wBefore !== rBefore) continue;
      return null;
    }
    const avail = Math.min(signedAvail, sabCap);
    const fill = sabCap > 0 ? Math.min(1, avail / sabCap) : 0;
    if (fill > sabPeakFillRatio) sabPeakFillRatio = fill;

    if (sabScratch.byteLength < avail) {
      sabScratch = new Uint8Array(Math.min(sabCap, Math.max(4096, avail)));
    }
    const toRead = Math.min(avail, sabScratch.byteLength);
    const startSeq = sabReadSeq;
    const start = startSeq & sabMask;
    const firstPart = Math.min(toRead, sabCap - start);
    sabScratch.set(sabData.subarray(start, start + firstPart), 0);
    if (toRead > firstPart) {
      sabScratch.set(sabData.subarray(0, toRead - firstPart), firstPart);
    }
    // Verify against IDX_RESERVE_SEQ published BEFORE writer touches ring data (prevents torn reads)
    const rAfter = Atomics.load(sabHeader, IDX_RESERVE_SEQ) >>> 0;
    const spanAfter = (rAfter - startSeq) >>> 0;
    if (spanAfter <= sabCap) {
      sabReadSeq = (startSeq + toRead) >>> 0;
      if (sabSlot >= 0) Atomics.store(sabHeader, IDX_READER_BASE + sabSlot * 2 + 1, sabReadSeq | 0);
      return sabScratch.subarray(0, toRead);
    }
    sabDroppedBytes += spanAfter - sabCap;
    sabReadSeq = (rAfter - sabCap) >>> 0;
    sabPeakFillRatio = 1;
    if (sabSlot >= 0) Atomics.store(sabHeader, IDX_READER_BASE + sabSlot * 2 + 1, sabReadSeq | 0);
  }
  return null;
}

let busyMsAcc = 0;
let windowStart = performance.now();
let lastTickAt = performance.now();
let maxLagMs = 0;

function getValid() {
  return mode === 'binary' ? binParser.getValidFrames() : csvParser.getValidFrames();
}

function getBad() {
  return mode === 'binary' ? binParser.getBadFrames() : 0;
}

function bindPort(port) {
  const metricInterval = setInterval(() => {
    const now = performance.now();
    const expected = 250;
    const lag = Math.max(0, (now - lastTickAt) - expected);
    lastTickAt = now;
    if (lag > maxLagMs) maxLagMs = lag;
    const elapsed = Math.max(1, now - windowStart);
    const busyRatio = Math.min(1, busyMsAcc / elapsed);
    busyMsAcc = 0;
    windowStart = now;
    const reportLag = Number(maxLagMs.toFixed(2));
    maxLagMs = 0;
    const reportFill = Number(sabPeakFillRatio.toFixed(3));
    sabPeakFillRatio = 0;
    port.postMessage({
      type: 'metrics',
      busyRatio: Number(busyRatio.toFixed(3)),
      eventLoopLagMs: reportLag,
      validFrames: getValid(),
      badFrames: getBad(),
      droppedBytes: sabDroppedBytes,
      queueFillRatio: reportFill,
    });
  }, 250);

  const processInput = (input, timestamp) => {
    const prevDropped = sabDroppedBytes;
    const t0 = performance.now();
    if (input && input.byteLength > 0) {
      const block = mode === 'binary'
        ? binParser.push(input, cfg, timestamp)
        : csvParser.push(input, timestamp, cfg);
      busyMsAcc += performance.now() - t0;
      if (block) {
        inFlightBlocks += 1;
        const transfers = [block.timestamps.buffer, ...block.columns.map((c) => c.buffer)];
        port.postMessage({
          type: 'block',
          epoch,
          block,
          validFrames: getValid(),
          badFrames: getBad(),
          droppedBytes: sabDroppedBytes,
          queueFillRatio: sabPeakFillRatio,
        }, transfers);
      } else if (sabDroppedBytes > prevDropped) {
        port.postMessage({
          type: 'metrics',
          busyRatio: 0,
          eventLoopLagMs: 0,
          validFrames: getValid(),
          badFrames: getBad(),
          droppedBytes: sabDroppedBytes,
          queueFillRatio: sabPeakFillRatio,
        });
      }
    } else {
      busyMsAcc += performance.now() - t0;
      if (sabDroppedBytes > prevDropped) {
        port.postMessage({
          type: 'metrics',
          busyRatio: 0,
          eventLoopLagMs: 0,
          validFrames: getValid(),
          badFrames: getBad(),
          droppedBytes: sabDroppedBytes,
          queueFillRatio: sabPeakFillRatio,
        });
      }
    }
  };

  const pumpSab = (ts) => {
    lastWakeTimestamp = ts || lastWakeTimestamp || performance.now();
    let loops = 0;
    while (inFlightBlocks < MAX_INFLIGHT_BLOCKS && loops < 16) {
      const chunk = drainSab();
      if (chunk === null) break;
      processInput(chunk, lastWakeTimestamp);
      loops += 1;
    }
  };

  port.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'init') {
      mode = msg.mode;
      cfg = msg.config;
      epoch = msg.epoch || 0;
      if (msg.sab) {
        attachSab(msg.sab);
        pumpSab(msg.timestamp || performance.now());
      }
      return;
    }
    if (msg.type === 'config') {
      cfg = msg.config;
      epoch = msg.epoch ?? (epoch + 1);
      binParser.reset();
      csvParser.reset();
      purgeSabUnread();
      return;
    }
    if (msg.type === 'reset') {
      epoch = msg.epoch ?? (epoch + 1);
      binParser.reset();
      csvParser.reset();
      sabDroppedBytes = 0;
      sabPeakFillRatio = 0;
      purgeSabUnread();
      return;
    }
    if (msg.type === 'ack') {
      if (inFlightBlocks > 0) inFlightBlocks -= 1;
      if (sabHeader) pumpSab(lastWakeTimestamp);
      return;
    }
    if (msg.type === 'dispose') {
      clearInterval(metricInterval);
      if (sabHeader && sabSlot >= 0) Atomics.store(sabHeader, IDX_READER_BASE + sabSlot * 2, 0);
      port.close();
      return;
    }
    if (msg.type === 'wake') {
      pumpSab(msg.timestamp);
      return;
    }
    if (msg.type === 'chunk') {
      const input = new Uint8Array(msg.buffer, msg.byteOffset || 0, msg.byteLength);
      processInput(input, msg.timestamp);
      port.postMessage({ type: 'chunk_done' });
    }
  };
  port.start();
}

self.onmessage = (ev) => {
  if (ev.data && ev.data.type === '__wb_init_port__' && ev.data.port) {
    bindPort(ev.data.port);
  }
};
`;
}

/**
 * Spawn a supervised dedicated codec Web Worker when the runtime supports Workers.
 * - Uses single-source `createCodecCore()` for guaranteed parser parity with main thread.
 * - Uses direct SAB byte ring when crossOriginIsolated (starting at seq 0 so startup frames are never skipped),
 *   or credit-bounded Transferable ArrayBuffers otherwise.
 * - Output messages are credit-bounded (MAX_INFLIGHT_BLOCKS=8) with `ack` flow control.
 * - On runtime crash (`error`/`messageerror`), stops writing, clears Worker telemetry, and invokes `onCrash`
 *   so the codec node can seamlessly fall back to synchronous main-thread parsing.
 */
export function createCodecWorkerBridge<TConfig extends BinaryFrameConfig | CsvTextConfig>(
  mode: 'binary' | 'csv',
  sdk: PluginContext,
  nodeId: string,
  initialConfig: TConfig,
  onBlock: (block: ColumnarBlock, stats: { validFrames: number; badFrames: number; droppedBytes: number; queueFillRatio: number }) => void,
  onStats?: (stats: CodecWorkerStats) => void,
  onCrash?: (error: Error, lostBytes: number) => void,
): CodecWorkerBridge<TConfig> | null {
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof MessageChannel === 'undefined') {
    return null;
  }

  let handle: WorkerHandle;
  try {
    handle = sdk.workers.spawnFromCode(buildCodecWorkerSource(), { name: `codec-${mode}-${nodeId}` });
  } catch {
    return null;
  }

  let sabWriter: ByteRingWriter | null = null;
  let sabBuffer: SharedArrayBuffer | undefined;
  let sabRingDispose: (() => void) | null = null;
  if (sdk.memory.sharedMemorySupported) {
    try {
      const ring = sdk.memory.createByteRing(262144, 'ring-overwrite');
      const desc = ring.writer.getDescriptor();
      if (desc.kind === 'shared-byte-ring' && desc.buffer) {
        sabWriter = ring.writer;
        sabBuffer = desc.buffer;
        sabRingDispose = ring.dispose;
      } else {
        ring.dispose();
      }
    } catch {
      sabWriter = null;
    }
  }

  let disposed = false;
  let crashed = false;
  let currentEpoch = 0;
  let pendingWake = false;
  let latestWakeTs = 0;
  let fallbackPendingChunks = 0;
  let fallbackDroppedBytes = 0;
  const fallbackInFlightBytes: number[] = [];

  const computeUnreadSabBytes = (): number => {
    if (!sabWriter || !sabBuffer) return 0;
    const header = new Int32Array(sabBuffer, 0, SAB_HEADER_BYTES / 4);
    let anyActiveReader = false;
    for (let s = 0; s < SAB_MAX_READER_SLOTS; s += 1) {
      if (Atomics.load(header, SAB_IDX_READER_BASE + s * 2) === 1) {
        anyActiveReader = true;
        break;
      }
    }
    if (anyActiveReader) {
      return sabWriter.getUnreadBytes?.() ?? Math.round(sabWriter.getFillRatio() * sabWriter.capacity);
    }
    const written = Atomics.load(header, SAB_IDX_WRITE_SEQ) >>> 0;
    return Math.min(sabWriter.capacity, written);
  };

  const cleanupResources = () => {
    sdk.telemetry.removeWorker?.(handle.id);
    unsubError?.();
    try { handle.port.postMessage({ type: 'dispose' }); } catch { /* ignore */ }
    handle.terminate();
    sabRingDispose?.();
    sabRingDispose = null;
    sabWriter = null;
  };

  const handleSupervisorCrash = (err: Error) => {
    if (disposed || crashed) return;
    crashed = true;
    const fallbackUnackedBytes = fallbackInFlightBytes.reduce((sum, n) => sum + n, 0);
    const lostBytes = computeUnreadSabBytes() + fallbackDroppedBytes + fallbackUnackedBytes;
    if (lostBytes > 0) {
      // Conserve total unread in-flight bytes across fan-in edges feeding this codec node
      const inEdges = sdk.flow.graph().edges.filter((e) => e.toNodeId === nodeId);
      const count = inEdges.length;
      if (count > 0) {
        const base = Math.floor(lostBytes / count);
        const rem = lostBytes % count;
        for (let i = 0; i < count; i += 1) {
          const share = base + (i < rem ? 1 : 0);
          const dropEventCount = i === 0 ? 1 : 0;
          if (share > 0 || dropEventCount > 0) {
            sdk.telemetry.recordEdgeTraffic(inEdges[i].id, 0, 1, dropEventCount, true, share, 0);
          }
        }
      }
    }
    console.error(
      `[CodecWorkerBridge] Worker "${handle.id}" (${nodeId}) crashed (in-flight lost=${lostBytes}B), falling back to main thread:`,
      err,
    );
    cleanupResources();
    onCrash?.(err, lostBytes);
  };

  const unsubError = handle.onError?.(handleSupervisorCrash);
  handle.port.onmessageerror = () => {
    handleSupervisorCrash(new Error(`Worker ${handle.id} MessagePort deserialization error`));
  };

  handle.port.onmessage = (ev) => {
    if (disposed || crashed) return;
    const msg = ev.data as
      | { type: 'block'; epoch?: number; block: ColumnarBlock; validFrames: number; badFrames: number; droppedBytes?: number; queueFillRatio?: number }
      | { type: 'metrics'; busyRatio: number; eventLoopLagMs: number; validFrames: number; badFrames: number; droppedBytes?: number; queueFillRatio?: number }
      | { type: 'chunk_done' }
      | undefined;
    if (!msg) return;
    if (msg.type === 'chunk_done') {
      if (fallbackPendingChunks > 0) fallbackPendingChunks -= 1;
      fallbackInFlightBytes.shift();
      return;
    }
    if (msg.type === 'block') {
      // Return output credit immediately so Worker can continue draining
      try { handle.port.postMessage({ type: 'ack' }); } catch { /* ignore */ }
      // Discard stale blocks emitted before a reset() / updateConfig() epoch bump
      if (msg.epoch !== undefined && msg.epoch !== currentEpoch) return;
      const droppedBytes = (msg.droppedBytes ?? 0) + fallbackDroppedBytes;
      const queueFillRatio = msg.queueFillRatio ?? 0;
      onBlock(msg.block, { validFrames: msg.validFrames, badFrames: msg.badFrames, droppedBytes, queueFillRatio });
    } else if (msg.type === 'metrics') {
      const droppedBytes = (msg.droppedBytes ?? 0) + fallbackDroppedBytes;
      const queueFillRatio = sabWriter
        ? (msg.queueFillRatio ?? 0)
        : Math.min(1, fallbackPendingChunks / MAX_FALLBACK_INFLIGHT_CHUNKS);
      sdk.telemetry.recordWorkerMetric?.(handle.id, {
        busyRatio: msg.busyRatio,
        eventLoopLagMs: msg.eventLoopLagMs,
        activeNodes: 1,
        droppedBytes,
        queueFillRatio,
      });
      onStats?.({
        validFrames: msg.validFrames,
        badFrames: msg.badFrames,
        busyRatio: msg.busyRatio,
        eventLoopLagMs: msg.eventLoopLagMs,
        droppedBytes,
        queueFillRatio,
      });
    }
  };
  handle.port.start();

  // Register worker immediately in telemetry so Perf Profiler reflects active worker right away
  sdk.telemetry.recordWorkerMetric?.(handle.id, {
    busyRatio: 0,
    eventLoopLagMs: 0,
    activeNodes: 1,
    droppedBytes: 0,
    queueFillRatio: 0,
  });
  handle.port.postMessage({
    type: 'init',
    mode,
    epoch: currentEpoch,
    config: structuredClone(initialConfig),
    sab: sabBuffer,
    timestamp: typeof performance !== 'undefined' ? performance.now() : Date.now(),
  });

  return {
    workerId: handle.id,
    usesSharedRing: Boolean(sabWriter),
    get isAlive() {
      return !disposed && !crashed;
    },
    push(chunk: Uint8Array, timestamp: number) {
      if (disposed || crashed || chunk.byteLength === 0) return;
      if (sabWriter) {
        sabWriter.write(chunk);
        latestWakeTs = timestamp;
        if (!pendingWake) {
          pendingWake = true;
          queueMicrotask(() => {
            pendingWake = false;
            if (!disposed && !crashed) {
              try {
                handle.port.postMessage({ type: 'wake', timestamp: latestWakeTs });
              } catch (err) {
                handleSupervisorCrash(err instanceof Error ? err : new Error(String(err)));
              }
            }
          });
        }
        return;
      }
      // Bounded Transferable ArrayBuffer fallback when SAB is unavailable
      if (fallbackPendingChunks >= MAX_FALLBACK_INFLIGHT_CHUNKS) {
        fallbackDroppedBytes += chunk.byteLength;
        return;
      }
      fallbackPendingChunks += 1;
      const copy = chunk.slice();
      fallbackInFlightBytes.push(copy.byteLength);
      try {
        handle.port.postMessage(
          { type: 'chunk', buffer: copy.buffer, byteOffset: 0, byteLength: copy.byteLength, timestamp },
          [copy.buffer],
        );
      } catch (err) {
        handleSupervisorCrash(err instanceof Error ? err : new Error(String(err)));
      }
    },
    updateConfig(cfg: TConfig) {
      if (!disposed && !crashed) {
        currentEpoch += 1;
        handle.port.postMessage({ type: 'config', epoch: currentEpoch, config: structuredClone(cfg) });
      }
    },
    reset() {
      if (!disposed && !crashed) {
        currentEpoch += 1;
        fallbackDroppedBytes = 0;
        fallbackInFlightBytes.length = 0;
        handle.port.postMessage({ type: 'reset', epoch: currentEpoch });
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (!crashed) cleanupResources();
    },
  };
}
