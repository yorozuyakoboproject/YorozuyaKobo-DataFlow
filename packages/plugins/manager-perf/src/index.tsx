import { createMemo, For, Show } from 'solid-js';
import {
  definePlugin,
  formatBytesPerSec,
  type PluginContext,
  type ViewMountProps,
} from '@workbench/sdk';
import { mountSolid, useI18n, useSdkSignal } from '@workbench/ui-solid';

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function formatMemBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '-- MB';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const PERF_VIEW_ID = 'view.perf';

function PerfHeaderPill(props: { ctx: PluginContext }) {
  const snap = useSdkSignal(props.ctx.telemetry.snapshot);
  const floatingViews = useSdkSignal(props.ctx.ui.floatingViews);
  const { tx } = useI18n(props.ctx);

  const isFloatingOpen = () => floatingViews().some((f) => f.viewId === PERF_VIEW_ID);

  const totalBps = () => {
    let sum = 0;
    for (const m of Object.values(snap().nodes)) {
      sum += m.rxBytesPerSec + m.txBytesPerSec;
    }
    return sum;
  };

  const totalDrops = () => {
    let sum = 0;
    for (const e of Object.values(snap().edges)) {
      sum += e.droppedCount;
    }
    return sum;
  };

  const healthClass = () => {
    if (snap().mainThread.fps < 35 || totalDrops() > 0) return 'is-warn';
    return 'is-ok';
  };

  const memText = () => {
    const mt = snap().mainThread;
    return formatMemBytes(mt.jsHeapUsedBytes ?? mt.totalMemoryBytes);
  };

  return (
    <button
      type="button"
      class={`wb-perf-pill ${healthClass()} ${isFloatingOpen() ? 'is-floating-open' : ''}`}
      title={tx('点击一键打开/收起独立悬浮性能监视窗（不占用画布排版）', 'Click to toggle floating performance monitor window')}
      onClick={() => props.ctx.ui.toggleFloatingView(PERF_VIEW_ID)}
    >
      <span class="wb-dot" />
      <span class="wb-mono wb-perf-seg-fps">{snap().mainThread.fps} FPS</span>
      <span class="wb-sep">·</span>
      <span class="wb-mono wb-perf-seg-rate">{formatBytesPerSec(totalBps())}</span>
      <span class="wb-sep">·</span>
      <span class="wb-mono wb-perf-seg-heap">{memText()}</span>
      <span class="wb-sep">·</span>
      <span class="wb-mono wb-perf-seg-mem">{snap().memory.sabMode ? 'SAB' : 'Pool'}</span>
      <Show when={totalDrops() > 0}>
        <span class="wb-sep">·</span>
        <span class="wb-mono wb-drop-badge">{totalDrops()} drop</span>
      </Show>
    </button>
  );
}

function PerfProfilerView(props: ViewMountProps) {
  const activeViewId = useSdkSignal(props.ctx.ui.activeViewId);
  const rawSnap = useSdkSignal(props.ctx.telemetry.snapshot);
  const graph = useSdkSignal(props.ctx.flow.graph);
  const { tx, label, lang } = useI18n(props.ctx);

  // Pause reactive DOM work completely when full-page view is hidden in background
  const isVisible = () => props.presentation === 'floating' || activeViewId() === PERF_VIEW_ID;
  const snap = createMemo(() => (isVisible() ? rawSnap() : null));

  const nodeTitle = (id: string) => label(graph().nodes.find((n) => n.id === id)?.title ?? id);

  const nodeIds = createMemo(
    () => (snap() ? Object.keys(snap()!.nodes) : []),
    [],
    { equals: sameStringArray },
  );

  const edgeIds = createMemo(
    () => (snap() ? Object.keys(snap()!.edges) : []),
    [],
    { equals: sameStringArray },
  );

  const workerIds = createMemo(
    () => (snap() ? Object.keys(snap()!.workers) : []),
    [],
    { equals: sameStringArray },
  );

  const edgeLabel = (id: string) => {
    const edge = graph().edges.find((e) => e.id === id);
    return edge
      ? `${nodeTitle(edge.fromNodeId)}.${edge.fromPort} → ${nodeTitle(edge.toNodeId)}.${edge.toPort}`
      : id;
  };

  const memInfo = createMemo(() => {
    lang();
    const s = snap();
    if (!s) return null;
    const { jsHeapUsedBytes, jsHeapTotalBytes, jsHeapLimitBytes, totalMemoryBytes } = s.mainThread;
    const sabAllocatedBytes = s.memory.sabAllocatedBytes;
    if (jsHeapUsedBytes !== undefined && jsHeapTotalBytes && jsHeapTotalBytes > 0) {
      const pct = Math.min(100, Math.round((jsHeapUsedBytes / jsHeapTotalBytes) * 100));
      const limitPct = jsHeapLimitBytes ? Math.min(100, (jsHeapUsedBytes / jsHeapLimitBytes) * 100) : 0;
      const level = limitPct > 70 ? 'is-danger' : limitPct > 45 ? 'is-warn' : '';
      return {
        primary: `${formatMemBytes(jsHeapUsedBytes)} / ${formatMemBytes(jsHeapTotalBytes)}`,
        hasBar: true,
        pct,
        level,
        barTitle: tx(
          `已分配占比 ${pct}%${jsHeapLimitBytes ? ` · 堆上限 ${formatMemBytes(jsHeapLimitBytes)}` : ''}`,
          `Allocated ${pct}%${jsHeapLimitBytes ? ` · Heap limit ${formatMemBytes(jsHeapLimitBytes)}` : ''}`,
        ),
        detail: `${
          totalMemoryBytes !== undefined
            ? tx(`进程估算 ${formatMemBytes(totalMemoryBytes)}`, `Process est. ${formatMemBytes(totalMemoryBytes)}`)
            : jsHeapLimitBytes
              ? tx(`堆上限 ${formatMemBytes(jsHeapLimitBytes)}`, `Heap limit ${formatMemBytes(jsHeapLimitBytes)}`)
              : tx(`堆占用 ${pct}%`, `Heap used ${pct}%`)
        }${sabAllocatedBytes > 0 ? ` · SAB ${formatMemBytes(sabAllocatedBytes)}` : ''}`,
      };
    }
    return {
      primary: formatMemBytes(totalMemoryBytes),
      hasBar: false,
      pct: 0,
      level: '',
      barTitle: '',
      detail:
        totalMemoryBytes !== undefined
          ? `${tx('进程估算', 'Process est.')}${sabAllocatedBytes > 0 ? ` · SAB ${formatMemBytes(sabAllocatedBytes)}` : ''}`
          : tx('当前浏览器未暴露 Heap 指标', 'Heap metrics unavailable in this browser'),
    };
  });

  return (
    <Show when={snap()}>
      {(s) => (
        <div class={`wb-perf-panel ${props.presentation === 'floating' ? 'is-compact' : 'wb-view-page wb-panel'}`}>
          <Show when={props.presentation === 'view'}>
            <header class="wb-view-page-header">
              <div>
                <h2>{tx('性能监视器 (Telemetry)', 'Perf Profiler (Telemetry)')}</h2>
                <p class="wb-muted">
                  {tx(
                    '实时观测主线程帧率、内存占用、零拷贝内存模式、逐节点处理耗时与数据流背压；支持弹出为独立悬浮窗叠在画布或拓扑上方。',
                    'Monitor main-thread FPS, memory, SAB/Pool mode, per-node P95 latency, Worker load, and edge backpressure live.',
                  )}
                </p>
              </div>
              <div class="wb-view-page-actions">
                <button
                  type="button"
                  class="wb-btn-secondary"
                  onClick={() => props.ctx.ui.openFloatingView(PERF_VIEW_ID)}
                >
                  {tx('❐ 弹出独立悬浮窗', '❐ Pop Out Floating')}
                </button>
                <button
                  type="button"
                  class="wb-btn-ghost"
                  onClick={() => props.ctx.ui.openPluginDocs('wb.plugin.manager-perf')}
                >
                  {tx('? 说明', '? Docs')}
                </button>
              </div>
            </header>
          </Show>

          <div class="wb-perf-kpis">
            <div class="wb-kpi">
              <small>{tx('主线程帧率', 'Main Thread FPS')}</small>
              <strong class="wb-mono">{s().mainThread.fps} FPS</strong>
              <span>{s().mainThread.frameTimeMs} ms · LongTask: {s().mainThread.longTaskCount}</span>
            </div>

            <div class="wb-kpi">
              <small>{tx('内存占用 (JS Heap / 总计)', 'Memory (JS Heap / Total)')}</small>
              <strong class="wb-mono">{memInfo()?.primary ?? '-- MB'}</strong>
              <Show when={memInfo()?.hasBar}>
                <div class="wb-mem-bar" title={memInfo()?.barTitle}>
                  <div
                    class={`wb-mem-bar-fill ${memInfo()?.level ?? ''}`}
                    style={{ width: `${memInfo()?.pct ?? 0}%` }}
                  />
                </div>
              </Show>
              <span>{memInfo()?.detail ?? ''}</span>
            </div>

            <div class="wb-kpi">
              <small>{tx('零拷贝内存模式', 'Memory Transport Mode')}</small>
              <strong class="wb-mono">{s().memory.sabMode ? tx('SAB 共享内存', 'SharedArrayBuffer') : 'Transferable Pool'}</strong>
              <span>{tx('Pool 命中率', 'Pool Hit Rate')} {(s().memory.bufferPoolHitRatio * 100).toFixed(0)}%</span>
            </div>

            <div class="wb-kpi">
              <small>{tx('GPU 上下文配额', 'GPU Context Quota')}</small>
              <strong class="wb-mono">
                GL {s().gpu.activeWebGLContexts} / GPU {s().gpu.activeWebGPUViewports}
              </strong>
              <span>{tx('活跃硬件渲染视口', 'Active hardware render viewports')}</span>
            </div>
          </div>

          <div class="wb-perf-section">
            <h4>{tx('节点吞吐与处理耗时', 'Node Throughput & Latency')}</h4>
            <div class="wb-table-wrap">
              <table class="wb-table">
                <thead>
                  <tr>
                    <th>{tx('节点', 'Node')}</th>
                    <th>RX/s</th>
                    <th>TX/s</th>
                    <th>{tx('包/s', 'Pkts/s')}</th>
                    <th>{tx('P95 耗时', 'P95 ms')}</th>
                    <th>Max</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={nodeIds()}>
                    {(id) => {
                      const m = () => s().nodes[id];
                      return (
                        <Show when={m()}>
                          {(row) => (
                            <tr>
                              <td>{nodeTitle(id)}</td>
                              <td class="wb-mono">{formatBytesPerSec(row().rxBytesPerSec)}</td>
                              <td class="wb-mono">{formatBytesPerSec(row().txBytesPerSec)}</td>
                              <td class="wb-mono">{Math.round(row().packetsPerSec)}</td>
                              <td class="wb-mono">{row().processP95Ms.toFixed(2)} ms</td>
                              <td class="wb-mono">{row().processMaxMs.toFixed(2)} ms</td>
                            </tr>
                          )}
                        </Show>
                      );
                    }}
                  </For>
                </tbody>
              </table>
            </div>
          </div>

          <div class="wb-perf-section">
            <h4>{tx('连线流速与背压状态', 'Edge Throughput & Backpressure')}</h4>
            <div class="wb-table-wrap">
              <table class="wb-table">
                <thead>
                  <tr>
                    <th>{tx('数据通路', 'Edge')}</th>
                    <th>{tx('吞吐 (区间)', 'Rate')}</th>
                    <th>{tx('峰值水位', 'Peak Fill')}</th>
                    <th>{tx('丢包 / 字节 (累计)', 'Drops / Bytes')}</th>
                    <th>{tx('背压 (累计)', 'Backpressure')}</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={edgeIds()}>
                    {(id) => {
                      const m = () => s().edges[id];
                      return (
                        <Show when={m()}>
                          {(row) => (
                            <tr>
                              <td>{edgeLabel(id)}</td>
                              <td class="wb-mono">{formatBytesPerSec(row().bytesPerSec)}</td>
                              <td class="wb-mono">{Math.round(row().queueFillRatio * 100)}%</td>
                              <td class={`wb-mono ${row().droppedCount > 0 ? 'is-error-text' : ''}`}>
                                {row().droppedCount}
                                {row().droppedBytes > 0 ? ` (${formatMemBytes(row().droppedBytes)})` : ''}
                              </td>
                              <td class="wb-mono">{row().backpressureHits}</td>
                            </tr>
                          )}
                        </Show>
                      );
                    }}
                  </For>
                </tbody>
              </table>
            </div>
          </div>

          <Show when={workerIds().length > 0}>
            <div class="wb-perf-section">
              <h4>{tx('Worker 线程负载', 'Worker Thread Load')}</h4>
              <div class="wb-table-wrap">
                <table class="wb-table">
                  <thead>
                    <tr>
                      <th>Worker</th>
                      <th>{tx('占用率', 'Busy')}</th>
                      <th>{tx('事件循环延迟', 'Event Loop Lag')}</th>
                      <th>{tx('SAB 水位', 'SAB Fill')}</th>
                      <th>{tx('SAB 覆盖 (累计)', 'SAB Overwritten')}</th>
                      <th>{tx('承载节点', 'Nodes')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={workerIds()}>
                      {(id) => {
                        const m = () => s().workers[id];
                        return (
                          <Show when={m()}>
                            {(row) => (
                              <tr>
                                <td class="wb-mono">{id}</td>
                                <td class="wb-mono">{Math.round(row().busyRatio * 100)}%</td>
                                <td class="wb-mono">{row().eventLoopLagMs.toFixed(1)} ms</td>
                                <td class="wb-mono">{Math.round((row().queueFillRatio ?? 0) * 100)}%</td>
                                <td class={`wb-mono ${(row().droppedBytes ?? 0) > 0 ? 'is-error-text' : ''}`}>
                                  {(row().droppedBytes ?? 0) > 0 ? formatMemBytes(row().droppedBytes) : '0 B'}
                                </td>
                                <td class="wb-mono">{row().activeNodes}</td>
                              </tr>
                            )}
                          </Show>
                        );
                      }}
                    </For>
                  </tbody>
                </table>
              </div>
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
}

export const managerPerfPlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.manager-perf',
    name: '性能监控与 Telemetry 可视化',
    version: '1.0.0',
    description: '提供顶层同级性能监视器视图、可拖拽缩放的独立悬浮监控窗与顶栏实时健康胶囊。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    capabilities: { sharedArrayBuffer: 'optional' },
    contributes: {
      slots: ['header.metrics'],
      views: [PERF_VIEW_ID],
    },
    docs: {
      summary: '工作台全链路性能观测插件：同时支持顶层全屏视图、独立悬浮监控窗（不挤占画布控件排版）与顶栏实时健康胶囊。',
      usage: [
        '### 三种打开方式',
        '- **独立悬浮窗（推荐）**：直接点击顶栏实时性能胶囊（`FPS · 速率 · 内存 · SAB`），或在「性能监视器」视图右上角点 **❐ 弹出独立悬浮窗**。悬浮窗支持自由拖拽定位、右下角缩放，并随工作区自动持久化。',
        '- **顶层全屏视图**：点击顶栏同级导航「性能监视器」，获得完整宽敞的节点 P95 耗时与连线背压分析表。',
        '- **拓扑热力联动**：在「多向数据流拓扑」中，连线颜色与流速标签自动同步 Telemetry 指标。',
      ].join('\n'),
      examples: [
        {
          title: '边看示波器边悬浮监控 100kHz 压测',
          description: '在「工作区画布」启动 100 kHz 虚拟信号源后，点击顶栏性能胶囊弹出独立悬浮窗，拖到屏幕一角即可实时对照波形与节点耗时。',
        },
      ],
      notes: [
        '当页面响应头携带 `COOP: same-origin` 和 `COEP: credentialless` 时启用 `SAB 共享内存`；否则自动降级为 `Transferable Pool`。',
        '内存占用优先读取 Chromium `performance.memory` (JS Heap 已用/已分配/上限)，并在跨域隔离环境下每 5 秒低开销调用 `measureUserAgentSpecificMemory()` 估算进程总内存。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'view.view.perf': '性能监视器',
      'pluginName.wb.plugin.manager-perf': '性能监控与 Telemetry 可视化',
      'pluginSummary.wb.plugin.manager-perf': '工作台全链路性能观测插件：支持顶层全屏视图、独立悬浮监控窗与顶栏实时健康胶囊。',
    });
    ctx.registerI18n('en-US', {
      'view.view.perf': 'Perf Profiler',
      'pluginName.wb.plugin.manager-perf': 'Performance & Telemetry Profiler',
      'pluginSummary.wb.plugin.manager-perf': 'Full-pipeline performance monitor with top-level view, pop-out floating window, and live header health pill.',
    });
    ctx.registerSlot({
      id: 'wb.slot.perf-pill',
      slot: 'header.metrics',
      order: 10,
      mount: mountSolid(PerfHeaderPill),
    });
    ctx.registerView({
      id: PERF_VIEW_ID,
      title: '性能监视器',
      order: 30,
      supportsFloating: true,
      defaultFloatRect: { x: 760, y: 82, width: 580, height: 460 },
      mount: mountSolid(PerfProfilerView),
    });
  },
});

export default managerPerfPlugin;
