import {
  createSignal,
  type ColumnarBlock,
  type NodeDefinition,
  type ReadonlySignal,
  type TelemetryEdgeMetric,
  type TelemetryNodeMetric,
  type TelemetryService,
  type TelemetrySnapshot,
} from '@workbench/sdk';
import type { KernelGpuService, KernelMemoryService } from './hardware.js';

interface NodeAccumulator {
  rxBytes: number;
  txBytes: number;
  packets: number;
  durations: number[];
}

interface EdgeAccumulator {
  bytes: number;
  deliveredPackets: number;
  queueFillRatio: number;
  windowDroppedCount: number;
  windowDroppedBytes: number;
  droppedCount: number;
  droppedBytes: number;
  backpressureHits: number;
}

interface WorkerMetricEntry {
  busyRatio: number;
  eventLoopLagMs: number;
  activeNodes: number;
  droppedBytes?: number;
  queueFillRatio?: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

export class KernelTelemetry implements TelemetryService {
  private readonly _snapshot = createSignal<TelemetrySnapshot>(this.emptySnapshot());
  private readonly nodeAcc = new Map<string, NodeAccumulator>();
  private readonly edgeAcc = new Map<string, EdgeAccumulator>();
  private readonly workerMetrics = new Map<string, WorkerMetricEntry>();
  private longTaskCount = 0;
  private frameCount = 0;
  private frameTimeSum = 0;
  private lastFrameTs = 0;
  private lastSampleTs = Date.now();
  private rafId: number | null = null;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private memTimerId: ReturnType<typeof setInterval> | null = null;
  private measuredTotalMemBytes: number | undefined = undefined;
  private measuringMem = false;
  private longTaskObserver: PerformanceObserver | null = null;
  private readonly telemetryListeners = new Set<(snap: TelemetrySnapshot) => void>();

  constructor(
    private readonly memory: KernelMemoryService,
    private readonly gpu: KernelGpuService,
  ) {}

  get snapshot(): ReadonlySignal<TelemetrySnapshot> {
    return this._snapshot;
  }

  private emptySnapshot(): TelemetrySnapshot {
    return {
      timestamp: Date.now(),
      mainThread: { fps: 0, frameTimeMs: 0, longTaskCount: 0 },
      workers: {},
      nodes: {},
      edges: {},
      memory: {
        sabMode: false,
        sabAllocatedBytes: 0,
        bufferPoolHitRatio: 1,
      },
      gpu: {
        activeWebGLContexts: 0,
        activeWebGPUViewports: 0,
      },
    };
  }

  start(): void {
    if (this.timerId !== null) return;
    this.lastSampleTs = Date.now();

    if (typeof requestAnimationFrame === 'function') {
      const tick = (now: number) => {
        if (this.lastFrameTs > 0) {
          this.frameTimeSum += now - this.lastFrameTs;
          this.frameCount += 1;
        }
        this.lastFrameTs = now;
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }

    if (typeof PerformanceObserver !== 'undefined') {
      try {
        this.longTaskObserver = new PerformanceObserver((list) => {
          this.longTaskCount += list.getEntries().length;
        });
        this.longTaskObserver.observe({ entryTypes: ['longtask'] });
      } catch {
        this.longTaskObserver = null;
      }
    }

    this.timerId = setInterval(() => this.flush(), 250);

    const perfWithMem = globalThis.performance as Performance & {
      measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
    };
    if (
      typeof globalThis.crossOriginIsolated === 'boolean' &&
      globalThis.crossOriginIsolated &&
      typeof perfWithMem?.measureUserAgentSpecificMemory === 'function'
    ) {
      const sampleProcessMem = () => {
        if (this.measuringMem) return;
        this.measuringMem = true;
        perfWithMem.measureUserAgentSpecificMemory!()
          .then((res) => {
            if (typeof res?.bytes === 'number' && Number.isFinite(res.bytes)) {
              this.measuredTotalMemBytes = res.bytes;
            }
          })
          .catch(() => { /* ignore browser throttling or unsupported context */ })
          .finally(() => {
            this.measuringMem = false;
          });
      };
      sampleProcessMem();
      this.memTimerId = setInterval(sampleProcessMem, 5000);
    }
  }

  stop(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.memTimerId !== null) {
      clearInterval(this.memTimerId);
      this.memTimerId = null;
    }
    this.longTaskObserver?.disconnect();
    this.longTaskObserver = null;
  }

  removeNode(nodeId: string): void {
    this.nodeAcc.delete(nodeId);
  }

  removeEdge(edgeId: string): void {
    this.edgeAcc.delete(edgeId);
  }

  recordWorkerMetric(workerId: string, metric: WorkerMetricEntry): void {
    this.workerMetrics.set(workerId, {
      busyRatio: Math.max(0, Math.min(1, Number.isFinite(metric.busyRatio) ? metric.busyRatio : 0)),
      eventLoopLagMs: Math.max(0, Number.isFinite(metric.eventLoopLagMs) ? metric.eventLoopLagMs : 0),
      activeNodes: Math.max(0, Math.round(metric.activeNodes)),
      ...(metric.droppedBytes !== undefined ? { droppedBytes: Math.max(0, Math.round(metric.droppedBytes)) } : {}),
      ...(metric.queueFillRatio !== undefined ? { queueFillRatio: Math.max(0, Math.min(1, metric.queueFillRatio)) } : {}),
    });
  }

  removeWorker(workerId: string): void {
    this.workerMetrics.delete(workerId);
  }

  clearAccumulators(): void {
    this.nodeAcc.clear();
    this.edgeAcc.clear();
  }

  recordNodeProcess(nodeId: string, durationMs: number): void {
    let acc = this.nodeAcc.get(nodeId);
    if (!acc) {
      acc = { rxBytes: 0, txBytes: 0, packets: 0, durations: [] };
      this.nodeAcc.set(nodeId, acc);
    }
    if (acc.durations.length < 256) acc.durations.push(durationMs);
  }

  recordNodeTraffic(nodeId: string, direction: 'rx' | 'tx', bytes: number): void {
    let acc = this.nodeAcc.get(nodeId);
    if (!acc) {
      acc = { rxBytes: 0, txBytes: 0, packets: 0, durations: [] };
      this.nodeAcc.set(nodeId, acc);
    }
    if (direction === 'rx') acc.rxBytes += bytes;
    else acc.txBytes += bytes;
    acc.packets += 1;
  }

  recordEdgeTraffic(
    edgeId: string,
    bytes: number,
    queueFillRatio = 0,
    dropped = 0,
    backpressure = false,
    droppedBytes = 0,
    deliveredPackets?: number,
  ): void {
    let acc = this.edgeAcc.get(edgeId);
    if (!acc) {
      acc = {
        bytes: 0,
        deliveredPackets: 0,
        queueFillRatio: 0,
        windowDroppedCount: 0,
        windowDroppedBytes: 0,
        droppedCount: 0,
        droppedBytes: 0,
        backpressureHits: 0,
      };
      this.edgeAcc.set(edgeId, acc);
    }
    acc.bytes += bytes;
    const deliveredInc = deliveredPackets !== undefined ? deliveredPackets : (bytes > 0 && dropped === 0 ? 1 : 0);
    acc.deliveredPackets += Math.max(0, deliveredInc);
    acc.queueFillRatio = Math.max(acc.queueFillRatio, Math.max(0, Math.min(1, queueFillRatio)));
    acc.windowDroppedCount += dropped;
    acc.windowDroppedBytes += droppedBytes;
    acc.droppedCount += dropped;
    acc.droppedBytes += droppedBytes;
    if (backpressure) acc.backpressureHits += 1;
  }

  flush(): TelemetrySnapshot {
    const now = Date.now();
    const dtSec = Math.max(0.05, (now - this.lastSampleTs) / 1000);
    this.lastSampleTs = now;

    // Honest FPS reporting: 0 frames rendered => 0 FPS (never fabricate 60 FPS on stalls/background!)
    const avgFrameTime = this.frameCount > 0 ? this.frameTimeSum / this.frameCount : 0;
    const fps = this.frameCount > 0 ? Math.min(240, Math.round(this.frameCount / dtSec)) : 0;
    this.frameCount = 0;
    this.frameTimeSum = 0;

    const nodes: Record<string, TelemetryNodeMetric> = {};
    for (const [id, acc] of this.nodeAcc) {
      acc.durations.sort((a, b) => a - b);
      nodes[id] = {
        rxBytesPerSec: acc.rxBytes / dtSec,
        txBytesPerSec: acc.txBytes / dtSec,
        packetsPerSec: acc.packets / dtSec,
        processP50Ms: percentile(acc.durations, 0.5),
        processP95Ms: percentile(acc.durations, 0.95),
        processMaxMs: acc.durations.length ? acc.durations[acc.durations.length - 1] : 0,
      };
      acc.rxBytes = 0;
      acc.txBytes = 0;
      acc.packets = 0;
      acc.durations.length = 0;
    }

    const edges: Record<string, TelemetryEdgeMetric> = {};
    for (const [id, acc] of this.edgeAcc) {
      edges[id] = {
        bytesPerSec: acc.bytes / dtSec,
        packetsPerSec: acc.deliveredPackets / dtSec,
        queueFillRatio: acc.queueFillRatio,
        windowDroppedCount: acc.windowDroppedCount,
        windowDroppedBytes: acc.windowDroppedBytes,
        droppedCount: acc.droppedCount,
        droppedBytes: acc.droppedBytes,
        backpressureHits: acc.backpressureHits,
      };
      acc.bytes = 0;
      acc.deliveredPackets = 0;
      acc.queueFillRatio = 0;
      acc.windowDroppedCount = 0;
      acc.windowDroppedBytes = 0;
    }

    const workers: TelemetrySnapshot['workers'] = {};
    for (const [id, m] of this.workerMetrics) {
      workers[id] = { ...m };
    }

    const perfMemory = (globalThis.performance as Performance & {
      memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number };
    })?.memory;
    const snap: TelemetrySnapshot = {
      timestamp: now,
      mainThread: {
        fps,
        frameTimeMs: Number(avgFrameTime.toFixed(2)),
        longTaskCount: this.longTaskCount,
        jsHeapUsedBytes: perfMemory?.usedJSHeapSize,
        jsHeapTotalBytes: perfMemory?.totalJSHeapSize,
        jsHeapLimitBytes: perfMemory?.jsHeapSizeLimit,
        totalMemoryBytes: this.measuredTotalMemBytes,
      },
      workers,
      nodes,
      edges,
      memory: {
        sabMode: this.memory.sharedMemorySupported,
        sabAllocatedBytes: this.memory.sabAllocatedBytes,
        bufferPoolHitRatio: Number(this.memory.bufferPoolHitRatio.toFixed(3)),
      },
      gpu: {
        activeWebGLContexts: this.gpu.activeWebGLContexts,
        activeWebGPUViewports: this.gpu.activeWebGPUViewports,
      },
    };

    this._snapshot.set(snap);
    for (const listener of this.telemetryListeners) {
      listener(snap);
    }
    return snap;
  }

  /**
   * Self-bootstrapping Telemetry Data Source Node:
   * Emits system FPS, frameTimeMs, throughput KB/s, total dropped events, and heap MB as standard channels.
   */
  createTelemetryNodeDefinition(): NodeDefinition {
    return {
      type: 'system.telemetry',
      category: 'telemetry',
      title: '系统性能源',
      description: '将主线程 FPS、吞吐率与丢包数作为标准多通道数据流输出，可直连示波器或日志。',
      preferredRuntime: 'main',
      ports: [
        { id: 'channels', label: '性能通道', description: '每 250ms 输出 5 通道列式指标 [fps, frameMs, throughputKBps, drops, heapMB]', direction: 'out', kinds: ['channels'] },
        { id: 'snapshot', label: '快照 JSON', description: '每 250ms 输出完整 TelemetrySnapshot JSON 对象', direction: 'out', kinds: ['json'] },
      ],
      defaultConfig: { enabled: true },
      createInstance: (ctx) => {
        const onSnap = (snap: TelemetrySnapshot) => {
          if (!ctx.config().enabled) return;
          let totalBps = 0;
          let totalDrops = 0;
          for (const n of Object.values(snap.nodes)) totalBps += n.rxBytesPerSec + n.txBytesPerSec;
          for (const e of Object.values(snap.edges)) totalDrops += e.droppedCount;
          const heapMb = snap.mainThread.jsHeapUsedBytes
            ? snap.mainThread.jsHeapUsedBytes / (1024 * 1024)
            : (snap.mainThread.totalMemoryBytes ? snap.mainThread.totalMemoryBytes / (1024 * 1024) : 0);

          const block: ColumnarBlock = {
            sampleCount: 1,
            timestamps: new Float64Array([snap.timestamp]),
            channelIds: ['fps', 'frameMs', 'throughputKBps', 'drops', 'heapMB'],
            columns: [
              new Float32Array([snap.mainThread.fps]),
              new Float32Array([snap.mainThread.frameTimeMs]),
              new Float32Array([totalBps / 1024]),
              new Float32Array([totalDrops]),
              new Float32Array([heapMb]),
            ],
          };
          ctx.emit('channels', 'channels', block);
          ctx.emit('snapshot', 'json', snap);
        };

        this.telemetryListeners.add(onSnap);
        ctx.setStatus({ state: 'running', label: '采样中' });

        return {
          dispose: () => {
            this.telemetryListeners.delete(onSnap);
          },
        };
      },
    };
  }
}
