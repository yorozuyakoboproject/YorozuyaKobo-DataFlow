import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import {
  definePlugin,
  type ChannelRingHandle,
  type ColumnarBlock,
  type DataPacket,
  type NodeDefinition,
  type WidgetDefinition,
  type WidgetMountProps,
} from '@workbench/sdk';
import { mountSolid, StableSelect, useI18n, useSdkSignal } from '@workbench/ui-solid';

export interface ScopeWidgetConfig {
  capacity: number;
  paused: boolean;
  autoScale: boolean;
  xAxisMode?: 'time' | 'sample';
  yMin: number;
  yMax: number;
  /** @deprecated Topology graph is now the single source of truth */
  boundSourceNodeId?: string;
}

function formatTimeDelta(deltaMs: number): string {
  const abs = Math.abs(deltaMs);
  const sign = deltaMs < 0 ? '-' : '';
  if (abs < 1000) return `${sign}${Math.round(abs)}ms`;
  return `${sign}${(abs / 1000).toFixed(2)}s`;
}

const CHANNEL_COLORS = [
  'var(--wb-ch-0, #5963dc)',
  'var(--wb-ch-1, #168a78)',
  'var(--wb-ch-2, #e06d3b)',
  'var(--wb-ch-3, #b8429e)',
  'var(--wb-ch-4, #2e86de)',
  'var(--wb-ch-5, #d99b1e)',
];

function resolveCssColor(tokenExpr: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const match = tokenExpr.match(/var\((--[^,)]+)/);
  if (!match) return tokenExpr;
  const v = getComputedStyle(document.documentElement).getPropertyValue(match[1]).trim();
  return v || fallback;
}

function ScopeView(props: WidgetMountProps<ScopeWidgetConfig>) {
  const graph = useSdkSignal(props.ctx.flow.graph);
  const nodeDefs = useSdkSignal(props.ctx.flow.nodeDefinitions);
  const cfg = useSdkSignal(props.config);
  const activeThemeId = useSdkSignal(props.ctx.ui.activeThemeId);
  const colorScheme = useSdkSignal(props.ctx.ui.colorScheme);
  const { lang, isEn, tx, tOr, label } = useI18n(props.ctx);

  const [channelNames, setChannelNames] = createSignal<string[]>(['ch0', 'ch1', 'ch2']);
  const [hiddenMask, setHiddenMask] = createSignal<Record<number, boolean>>({});
  const [latestValues, setLatestValues] = createSignal<number[]>([]);
  const [sampleCount, setSampleCount] = createSignal(0);
  let lastPreferredCodec = 'codec.binary-frame';

  let canvasEl: HTMLCanvasElement | undefined;
  let ring: ChannelRingHandle = props.ctx.memory.createChannelRing(['ch0', 'ch1', 'ch2'], cfg().capacity);
  // Preallocated per-channel scratch buffers for zero-allocation Min-Max rendering
  let minPool: Float32Array[] = [];
  let maxPool: Float32Array[] = [];
  let countPool = new Int32Array(8);
  let cachedGridColor = 'rgba(120,140,180,0.18)';
  let cachedTextColor = '#7d8aa6';
  let cachedChColors: string[] = ['#5963dc', '#168a78', '#e06d3b', '#b8429e', '#2e86de', '#d99b1e'];
  let rafId = 0;
  let dirty = true;
  let latestSnapshot: number[] = [];
  let lastLegendUpdate = 0;

  const refreshCachedColors = () => {
    cachedGridColor = resolveCssColor('var(--wb-border)', 'rgba(120,140,180,0.18)');
    cachedTextColor = resolveCssColor('var(--wb-muted)', '#7d8aa6');
    cachedChColors = CHANNEL_COLORS.map((c, idx) =>
      resolveCssColor(c, ['#5963dc', '#168a78', '#e06d3b', '#b8429e', '#2e86de', '#d99b1e'][idx % 6]),
    );
  };

  const ensureScratchBuffers = (channels: number, buckets: number) => {
    while (minPool.length < channels) {
      minPool.push(new Float32Array(buckets));
      maxPool.push(new Float32Array(buckets));
    }
    for (let c = 0; c < channels; c += 1) {
      if (minPool[c].length < buckets) {
        minPool[c] = new Float32Array(buckets);
        maxPool[c] = new Float32Array(buckets);
      }
    }
  };

  // Refresh cached palette & trigger redraw only when skin or light/dark scheme changes (0 getComputedStyle per frame!)
  createEffect(() => {
    activeThemeId();
    colorScheme();
    requestAnimationFrame(() => {
      refreshCachedColors();
      dirty = true;
    });
  });

  const ensureRing = (ids: readonly string[]) => {
    if (ids.length === 0) return;
    if (
      ids.length !== ring.channelCount ||
      ids.some((id, idx) => ring.channelIds[idx] !== id)
    ) {
      ring = props.ctx.memory.createChannelRing(ids, cfg().capacity);
      setChannelNames([...ids]);
    }
  };

  const handlePacket = (packet: DataPacket) => {
    if (cfg().paused) return;
    if (packet.kind !== 'channels' || !packet.payload) return;
    const block = packet.payload as ColumnarBlock;
    if (block.sampleCount <= 0 || block.columns.length === 0) return;
    ensureRing(block.channelIds);
    ring.pushBlock(block);
    const lastIdx = block.sampleCount - 1;
    latestSnapshot = block.columns.map((c) => c[lastIdx]);
    dirty = true;
  };

  const drawFrame = () => {
    rafId = requestAnimationFrame(drawFrame);
    if (!canvasEl || !dirty) return;

    const rect = canvasEl.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return; // Hidden in another tab; wait until visible
    dirty = false;

    const cssW = Math.min(2400, Math.max(120, Math.floor(rect.width)));
    const cssH = Math.min(1000, Math.max(120, Math.floor(rect.height)));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.floor(cssW * dpr);
    const targetH = Math.floor(cssH * dpr);

    if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
      canvasEl.width = targetW;
      canvasEl.height = targetH;
    }

    const g = canvasEl.getContext('2d');
    if (!g) return;
    g.save();
    g.scale(dpr, dpr);
    g.clearRect(0, 0, cssW, cssH);

    g.strokeStyle = cachedGridColor;
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 1; i < 6; i += 1) {
      const y = (cssH / 6) * i;
      g.moveTo(0, y);
      g.lineTo(cssW, y);
    }
    for (let i = 1; i < 10; i += 1) {
      const x = (cssW / 10) * i;
      g.moveTo(x, 0);
      g.lineTo(x, cssH);
    }
    g.stroke();

    const buckets = Math.max(64, Math.min(cssW, 1200));
    ensureScratchBuffers(ring.channelCount, buckets);
    if (countPool.length < ring.channelCount) {
      countPool = new Int32Array(ring.channelCount);
    }

    const hidden = hiddenMask();
    const currentCfg = cfg();
    const xAxisMode = currentCfg.xAxisMode ?? 'time';
    const timeRange = xAxisMode === 'time' ? ring.getTimeRange() : null;
    const useTimeAxis = Boolean(timeRange && timeRange.endMs > timeRange.startMs);

    let yMin = currentCfg.autoScale ? Infinity : currentCfg.yMin;
    let yMax = currentCfg.autoScale ? -Infinity : currentCfg.yMax;

    for (let ch = 0; ch < ring.channelCount; ch += 1) {
      countPool[ch] = 0;
      if (hidden[ch]) continue;
      const count = useTimeAxis
        ? ring.sampleMinMaxByTime(ch, timeRange!.startMs, timeRange!.endMs, buckets, minPool[ch], maxPool[ch])
        : ring.sampleMinMax(ch, buckets, minPool[ch], maxPool[ch]);
      countPool[ch] = count;
      if (count > 0 && currentCfg.autoScale) {
        const minArr = minPool[ch];
        const maxArr = maxPool[ch];
        for (let i = 0; i < count; i += 1) {
          const lo = minArr[i];
          const hi = maxArr[i];
          if (lo < yMin) yMin = lo;
          if (hi > yMax) yMax = hi;
        }
      }
    }

    if (!Number.isFinite(yMin) || !Number.isFinite(yMax) || yMin === yMax) {
      yMin = -1.5;
      yMax = 1.5;
    } else if (currentCfg.autoScale) {
      const pad = (yMax - yMin) * 0.12;
      yMin -= pad;
      yMax += pad;
    }

    const plotBottom = cssH - 18;
    const mapY = (val: number) => plotBottom - ((val - yMin) / (yMax - yMin)) * (plotBottom - 10) - 2;

    for (let ch = 0; ch < ring.channelCount; ch += 1) {
      const count = countPool[ch];
      if (count <= 0) continue;
      const minArr = minPool[ch];
      const maxArr = maxPool[ch];
      g.strokeStyle = cachedChColors[ch % cachedChColors.length];
      g.lineWidth = 1.6;
      g.beginPath();
      const xStep = cssW / Math.max(1, count - 1);
      let penDown = false;
      for (let i = 0; i < count; i += 1) {
        const hi = maxArr[i];
        const lo = minArr[i];
        if (!Number.isFinite(hi) || !Number.isFinite(lo)) {
          penDown = false;
          continue;
        }
        const x = i * xStep;
        const yTop = mapY(hi);
        const yBot = mapY(lo);
        if (!penDown) {
          g.moveTo(x, yTop);
          penDown = true;
        } else {
          g.lineTo(x, yTop);
        }
        if (Math.abs(yBot - yTop) > 1.2) g.lineTo(x, yBot);
      }
      g.stroke();
    }

    g.fillStyle = cachedTextColor;
    g.font = '11px ui-monospace, Consolas, monospace';
    g.fillText(yMax.toFixed(2), 6, 14);
    g.fillText(((yMax + yMin) / 2).toFixed(2), 6, plotBottom / 2);
    g.fillText(yMin.toFixed(2), 6, plotBottom - 4);

    // X-axis tick labels (real elapsed time window vs sample index)
    if (useTimeAxis && timeRange) {
      const span = timeRange.endMs - timeRange.startMs;
      g.textAlign = 'left';
      g.fillText(formatTimeDelta(-span), 6, cssH - 4);
      g.textAlign = 'center';
      g.fillText(formatTimeDelta(-span / 2), cssW / 2, cssH - 4);
      g.textAlign = 'right';
      g.fillText(isEn() ? '0ms (live)' : '0ms (实时)', cssW - 6, cssH - 4);
      g.textAlign = 'left';
    } else if (ring.length > 0) {
      g.textAlign = 'right';
      g.fillText(`#${ring.length.toLocaleString()} pts`, cssW - 6, cssH - 4);
      g.textAlign = 'left';
    }
    g.restore();

    // Throttle DOM legend numeric updates to ~10Hz so DOM never contends with 60fps canvas
    const now = performance.now();
    if (now - lastLegendUpdate >= 100) {
      lastLegendUpdate = now;
      setSampleCount(ring.length);
      setLatestValues(latestSnapshot);
    }
  };

  createEffect(() => {
    lang();
    dirty = true;
  });

  onMount(() => {
    const unsub = props.onPacket('in', handlePacket);
    rafId = requestAnimationFrame(drawFrame);
    const resizeObs = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => { dirty = true; })
      : null;
    if (canvasEl && resizeObs) resizeObs.observe(canvasEl);

    onCleanup(() => {
      unsub();
      cancelAnimationFrame(rafId);
      resizeObs?.disconnect();
    });
  });

  const defMap = createMemo(() => {
    const map = new Map<string, NodeDefinition>();
    for (const d of nodeDefs()) map.set(d.type, d);
    return map;
  });

  // Automatically discover ALL registered bytes -> channels protocol codecs (built-in & external .mjs plugins)
  const codecDefs = createMemo(() =>
    nodeDefs().filter(
      (d) =>
        (d.category === 'codec' || d.category === 'processor') &&
        d.ports.some((p) => p.direction === 'in' && p.kinds.includes('bytes')) &&
        d.ports.some((p) => p.direction === 'out' && p.kinds.includes('channels')),
    ),
  );

  const codecOptions = createMemo(() =>
    codecDefs().map((d) => ({
      value: d.type,
      label: `${tx('协议', 'Codec')}: ${tOr(`codecShort.${d.type}`, label(d.title.replace(/解析器$/, '').trim()))}`,
    })),
  );

  // Real-time derivation of current binding directly from the topology graph (Single Source of Truth)
  const liveBinding = createMemo(() => {
    const g = graph();
    const defs = defMap();
    const nodeMap = new Map(g.nodes.map((n) => [n.id, n]));
    const inEdges = g.edges.filter((e) => e.toNodeId === props.nodeId && e.toPort === 'in');

    if (inEdges.length === 0) {
      return {
        mode: 'none' as const,
        sourceValue: '',
        codecType: '',
        upstreamBytes: null as { nodeId: string; portId: string } | null,
        activeCodecNodeId: null as string | null,
        configurableNodeId: null as string | null,
        multiCount: 0,
      };
    }

    if (inEdges.length > 1) {
      return {
        mode: 'multi' as const,
        sourceValue: '__multi__',
        codecType: '',
        upstreamBytes: null as { nodeId: string; portId: string } | null,
        activeCodecNodeId: null as string | null,
        configurableNodeId: null as string | null,
        multiCount: inEdges.length,
      };
    }

    const edge = inEdges[0];
    const srcNode = nodeMap.get(edge.fromNodeId);
    const srcDef = srcNode ? defs.get(srcNode.type) : undefined;
    const bytesInPort = srcDef?.ports.find((p) => p.direction === 'in' && p.kinds.includes('bytes'));
    const isCodec = Boolean(
      srcDef &&
        (srcDef.category === 'codec' || srcDef.category === 'processor') &&
        bytesInPort &&
        srcDef.ports.some((p) => p.direction === 'out' && p.kinds.includes('channels')),
    );

    if (srcNode && isCodec && bytesInPort) {
      const codecInEdges = g.edges.filter(
        (e) => e.toNodeId === srcNode.id && e.toPort === bytesInPort.id,
      );
      if (codecInEdges.length === 1) {
        const up = codecInEdges[0];
        lastPreferredCodec = srcNode.type;
        return {
          mode: 'pipeline' as const,
          sourceValue: `bytes:${up.fromNodeId}:${up.fromPort}`,
          codecType: srcNode.type,
          upstreamBytes: { nodeId: up.fromNodeId, portId: up.fromPort },
          activeCodecNodeId: srcNode.id,
          configurableNodeId: srcDef?.mountConfigPanel ? srcNode.id : null,
          multiCount: 1,
        };
      }
      return {
        mode: 'direct' as const,
        sourceValue: `ch:${edge.fromNodeId}:${edge.fromPort}`,
        codecType: '',
        upstreamBytes: null as { nodeId: string; portId: string } | null,
        activeCodecNodeId: srcNode.id,
        configurableNodeId: srcDef?.mountConfigPanel ? srcNode.id : null,
        multiCount: 1,
      };
    }

    return {
      mode: 'direct' as const,
      sourceValue: `ch:${edge.fromNodeId}:${edge.fromPort}`,
      codecType: '',
      upstreamBytes: null as { nodeId: string; portId: string } | null,
      activeCodecNodeId: null as string | null,
      configurableNodeId: srcDef?.mountConfigPanel && srcNode ? srcNode.id : null,
      multiCount: 1,
    };
  });

  const sourceOptions = createMemo(() => {
    lang();
    const g = graph();
    const defs = defMap();
    const binding = liveBinding();
    const opts: { value: string; label: string }[] = [{ value: '', label: tx('源: 未连接', 'Src: Unlinked') }];

    if (binding.mode === 'multi') {
      opts.push({
        value: '__multi__',
        label: tx(`源: 拓扑多路 (${binding.multiCount} 路)`, `Src: Multi (${binding.multiCount})`),
      });
    }

    const seen = new Set<string>(opts.map((o) => o.value));

    for (const n of g.nodes) {
      if (n.id === props.nodeId) continue;
      if (n.autoCreated) continue; // Auto-managed codecs are selected via the 2nd protocol dropdown
      const def = defs.get(n.type);
      if (!def) continue;
      const nTitle = label(n.title);

      // 1) Byte stream sources (transports, custom bridges) -> paired with protocol codec selector
      if (def.category === 'transport') {
        const bytePorts = def.ports.filter((p) => p.direction === 'out' && p.kinds.includes('bytes'));
        for (const p of bytePorts) {
          const val = `bytes:${n.id}:${p.id}`;
          if (seen.has(val)) continue;
          seen.add(val);
          const suffix = bytePorts.length > 1 ? ` (${tOr(`port.${n.type}.${p.id}`, p.label)})` : '';
          opts.push({ value: val, label: `${tx('源', 'Src')} ← ${nTitle}${suffix}` });
        }
      }

      // 2) Direct columnar channels outputs (mock direct, telemetry, manual codecs/processors)
      const chPorts = def.ports.filter((p) => p.direction === 'out' && p.kinds.includes('channels'));
      for (const p of chPorts) {
        const val = `ch:${n.id}:${p.id}`;
        if (seen.has(val)) continue;
        seen.add(val);
        const optLabel = def.category === 'transport'
          ? `${tx('源', 'Src')} ← ${nTitle} (${tx('直出', 'Direct')})`
          : chPorts.length > 1
            ? `${tx('源', 'Src')} ← ${nTitle} (${tOr(`port.${n.type}.${p.id}`, p.label)})`
            : `${tx('源', 'Src')} ← ${nTitle}`;
        opts.push({ value: val, label: optLabel });
      }
    }

    // Ensure whatever is currently connected in Topology is always represented accurately
    if (binding.sourceValue && !seen.has(binding.sourceValue)) {
      const parts = binding.sourceValue.split(':');
      const targetNode = g.nodes.find((n) => n.id === parts[1]);
      opts.push({
        value: binding.sourceValue,
        label: `${tx('源', 'Src')} ← ${label(targetNode?.title ?? parts[1])}`,
      });
    }

    return opts;
  });

  const pickDefaultCodecForSource = (sourceNodeId: string): string => {
    const available = codecDefs();
    if (available.length === 0) return '';
    const srcNode = graph().nodes.find((n) => n.id === sourceNodeId);
    if (srcNode?.type === 'transport.mock') {
      const fmt = srcNode.config?.outputFormat;
      if (fmt === 'csv-text' && available.some((d) => d.type === 'codec.csv-text')) {
        return 'codec.csv-text';
      }
      if (fmt === 'float-frame' && available.some((d) => d.type === 'codec.binary-frame')) {
        return 'codec.binary-frame';
      }
    }
    if (available.some((d) => d.type === lastPreferredCodec)) {
      return lastPreferredCodec;
    }
    return available[0].type;
  };

  const handleSourceChange = (val: string) => {
    if (val === '__multi__') return;
    const managedBy = `scope-in:${props.nodeId}`;
    if (!val) {
      props.ctx.flow.replaceInput(props.nodeId, 'in', null);
      return;
    }
    if (val.startsWith('ch:')) {
      const [, sourceNodeId, sourcePort] = val.split(':');
      props.ctx.flow.replaceInput(
        props.nodeId,
        'in',
        { nodeId: sourceNodeId, portId: sourcePort },
        { policy: 'ring-overwrite', managedBy },
      );
      return;
    }
    if (val.startsWith('bytes:')) {
      const [, sourceNodeId, sourcePort] = val.split(':');
      const codecType = liveBinding().codecType || pickDefaultCodecForSource(sourceNodeId);
      if (!codecType) {
        props.ctx.ui.showToast(tx('当前没有可用的 bytes → channels 协议解析插件', 'No bytes → channels codec plugin available'), true);
        return;
      }
      lastPreferredCodec = codecType;
      props.ctx.flow.bindBytesToChannels(
        props.nodeId,
        'in',
        sourceNodeId,
        sourcePort,
        codecType,
        { policy: 'ring-overwrite', managedBy },
      );
    }
  };

  const handleCodecChange = (nextCodecType: string) => {
    if (!nextCodecType) return;
    lastPreferredCodec = nextCodecType;
    const up = liveBinding().upstreamBytes;
    if (!up) return;
    props.ctx.flow.bindBytesToChannels(
      props.nodeId,
      'in',
      up.nodeId,
      up.portId,
      nextCodecType,
      { policy: 'ring-overwrite', managedBy: `scope-in:${props.nodeId}` },
    );
  };

  const toggleChannel = (idx: number) => {
    setHiddenMask((prev) => ({ ...prev, [idx]: !prev[idx] }));
    dirty = true;
  };

  return (
    <div class="wb-scope">
      <div class="wb-toolbar-row">
        <StableSelect
          class="wb-mini-select"
          ariaLabel={tx('绑定波形数据源', 'Bind waveform source')}
          title={tx('从拓扑实时推导当前波形源，切换即同步更新拓扑连线', 'Derived live from topology; switching updates graph links')}
          value={liveBinding().sourceValue}
          options={sourceOptions()}
          onChange={handleSourceChange}
        />

        <Show when={liveBinding().mode === 'pipeline' && codecOptions().length > 0}>
          <StableSelect
            class="wb-mini-select"
            ariaLabel={tx('选择字节流解析协议', 'Select stream codec')}
            title={tx('切换该字节源对应的协议解析节点（自动同步拓扑，不同源解析器互相隔离）', 'Switch codec for this byte source (auto-isolated per source)')}
            value={liveBinding().codecType}
            options={codecOptions()}
            onChange={handleCodecChange}
          />
        </Show>

        <Show when={liveBinding().configurableNodeId}>
          {(cfgNodeId) => (
            <button
              type="button"
              class="wb-icon-btn wb-cfg-trigger"
              title={tx('配置当前协议解析器参数', 'Configure codec settings')}
              onClick={() => props.ctx.ui.openNodeConfig(cfgNodeId())}
            >
              ⚙
            </button>
          )}
        </Show>

        <button
          type="button"
          class={`wb-btn-ghost ${cfg().paused ? 'is-warn' : ''}`}
          onClick={() => props.updateConfig({ paused: !cfg().paused })}
        >
          {cfg().paused ? tx('继续', 'Resume') : tx('暂停', 'Pause')}
        </button>

        <button
          type="button"
          class={`wb-btn-ghost ${cfg().autoScale ? 'is-active' : ''}`}
          onClick={() => {
            props.updateConfig({ autoScale: !cfg().autoScale });
            dirty = true;
          }}
        >
          {tx('自动量程', 'Auto Y')}
        </button>

        <button
          type="button"
          class={`wb-btn-ghost ${(cfg().xAxisMode ?? 'time') === 'time' ? 'is-active' : ''}`}
          title={tx(
            '切换横轴模式：按真实采样时间戳绘制（保留停顿间隙）或按样本序号等距绘制',
            'Toggle X-axis: real elapsed timestamps (preserves pauses) vs uniform sample index',
          )}
          onClick={() => {
            props.updateConfig({ xAxisMode: (cfg().xAxisMode ?? 'time') === 'time' ? 'sample' : 'time' });
            dirty = true;
          }}
        >
          {(cfg().xAxisMode ?? 'time') === 'time' ? tx('时间轴', 'Time Axis') : tx('样本轴', 'Sample Axis')}
        </button>

        <button
          type="button"
          class="wb-btn-ghost"
          onClick={() => {
            ring.clear();
            dirty = true;
            setSampleCount(0);
          }}
        >
          {tx('清屏', 'Clear')}
        </button>

        <div class="wb-spacer" />
        <span class="wb-muted wb-mono">{sampleCount().toLocaleString()} pts · Min-Max</span>
      </div>

      <div class="wb-scope-canvas-wrap">
        <canvas ref={canvasEl} class="wb-scope-canvas" />
      </div>

      <div class="wb-scope-legend">
        <For each={channelNames()}>
          {(name, idx) => (
            <button
              type="button"
              class={`wb-legend-chip ${hiddenMask()[idx()] ? 'is-muted' : ''}`}
              onClick={() => toggleChannel(idx())}
            >
              <span
                class="wb-legend-swatch"
                style={{ background: CHANNEL_COLORS[idx() % CHANNEL_COLORS.length] }}
              />
              <span>{name}</span>
              <b class="wb-mono">
                {latestValues()[idx()] !== undefined && Number.isFinite(latestValues()[idx()])
                  ? latestValues()[idx()].toFixed(2)
                  : '—'}
              </b>
            </button>
          )}
        </For>
      </div>
    </div>
  );
}

export const scopeWidgetDefinition: WidgetDefinition<ScopeWidgetConfig> = {
  type: 'scope',
  title: '实时多通道示波器',
  description: '基于列式环形缓冲与 Min-Max 包络降采样的高吞吐波形示波器控件。',
  renderSurface: 'canvas2d',
  ports: [
    { id: 'in', label: '多通道波形输入', description: '消费 SoA 列式多通道块（可来自任意解析器、模拟源或系统性能源）', direction: 'in', kinds: ['channels'] },
  ],
  defaultConfig: {
    capacity: 20000,
    paused: false,
    autoScale: true,
    xAxisMode: 'time',
    yMin: -2,
    yMax: 2,
  },
  defaultSize: { colSpan: 8, rowSpan: 2, heightPx: 380 },
  mount: mountSolid(ScopeView),
};

export const widgetScopePlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.widget-scope',
    name: '多通道实时示波器控件',
    version: '1.0.0',
    description: '多通道实时示波器，内置列式缓冲与 Min-Max 无毛刺降采样。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    capabilities: { sharedArrayBuffer: 'optional', offscreenCanvas: true, webgl2: true },
    contributes: { widgets: [scopeWidgetDefinition.type] },
    docs: {
      summary: '面向高频实时波形展示的多通道示波器控件，基于列式 SoA 浮点环形缓冲与零分配 Min-Max 包络降采样，不丢任何一个尖峰毛刺。',
      usage: [
        '### 常用操作',
        '- **双向拓扑同步绑定**：顶部「数据源 + 协议」下拉框实时反映拓扑图的真实连线；切换字节源或协议会自动在拓扑里创建/复用专属协议解析节点（不同数据源彻底隔离不串包），支持点击 `⚙` 直接配置自定义二进制帧等协议参数。',
        '- **通道过滤**：点击底部的 `ch0` / `ch1` / `ch2` 图例胶囊可独立隐藏或显示对应通道，并实时显示最新采样值。',
        '- **冻结排查**：点击 **暂停** 冻结当前 20,000 点波形窗口，随时切页签或改主题都不会丢失已采集点。',
      ].join('\n'),
      examples: [
        {
          title: '同屏对比多个数据流',
          description: '在画布工具栏多次添加「实时多通道示波器」，一个绑硬件串口解码流，另一个绑 `系统性能源` 实时监控工作台自身 FPS 与吞吐。',
        },
      ],
      notes: [
        '每个像素桶会同时绘制该区间内的最大值与最小值垂直包络，保证 100kHz 高频脉冲信号在 60fps 屏幕下视觉不失真。',
        '单页默认保留 20,000 个采样点；自动量程模式会自动上下留出 12% 边距。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'pluginName.wb.plugin.widget-scope': '多通道实时示波器控件',
      'pluginSummary.wb.plugin.widget-scope': '面向高频实时波形展示的多通道示波器控件，基于列式 SoA 浮点环形缓冲与零分配 Min-Max 包络降采样。',
      'widgetDef.scope': '实时多通道示波器',
      'nodeDef.widget.scope': '实时多通道示波器',
      'port.widget.scope.in': '多通道波形输入',
      'portDesc.widget.scope.in': '消费 SoA 列式多通道块（可来自任意解析器、模拟源或系统性能源）',
    });
    ctx.registerI18n('en-US', {
      'pluginName.wb.plugin.widget-scope': 'Multi-Channel Scope Widget',
      'pluginSummary.wb.plugin.widget-scope': 'High-rate multi-channel oscilloscope widget with columnar SoA ring buffers and Min-Max decimation.',
      'widgetDef.scope': 'Multi-Channel Scope',
      'nodeDef.widget.scope': 'Multi-Channel Scope',
      'port.widget.scope.in': 'Channels IN',
      'portDesc.widget.scope.in': 'Consumes columnar SoA float blocks from any codec, signal source, or system telemetry',
    });
    ctx.registerWidget(scopeWidgetDefinition);
  },
});

export default widgetScopePlugin;
