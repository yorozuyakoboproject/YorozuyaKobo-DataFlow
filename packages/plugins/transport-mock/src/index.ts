import {
  definePlugin,
  encodeText,
  isEnglishLang,
  type ColumnarBlock,
  type DataPacket,
  type Disposable,
  type NodeDefinition,
  type NodeRuntimeStatus,
  type PluginContext,
  type ReadonlySignal,
} from '@workbench/sdk';

export interface MockSourceConfig {
  running: boolean;
  sampleRateHz: number;
  channels: number;
  amplitude: number;
  frequencyHz: number;
  noise: number;
  outputFormat: 'float-frame' | 'csv-text' | 'channels';
  waveform: 'sine' | 'square' | 'mixed';
}

const FLOAT_FRAME_TAIL = new Uint8Array([0x00, 0x00, 0x80, 0x7f]);

const MOCK_RATE_OPTIONS = [
  { value: '100', label: '100 Hz' },
  { value: '1000', label: '1 kHz' },
  { value: '10000', label: '10 kHz' },
  { value: '50000', label: '50 kHz (压测)' },
  { value: '100000', label: '100 kHz (极限)' },
];

const MOCK_FORMAT_OPTIONS = [
  { value: 'float-frame', label: '二进制帧' },
  { value: 'csv-text', label: 'CSV 文本帧' },
];

function mountMockControlPanel(
  container: HTMLElement,
  props: {
    nodeId: string;
    config: ReadonlySignal<MockSourceConfig>;
    status: ReadonlySignal<NodeRuntimeStatus>;
    updateConfig: (patch: Partial<MockSourceConfig>) => void;
    invoke: (action: string, payload?: unknown) => Promise<unknown>;
    ctx: PluginContext;
  },
): Disposable {
  container.replaceChildren();
  const root = document.createElement('div');
  root.className = 'wb-transport-panel';

  const desc = document.createElement('p');
  desc.className = 'wb-muted';
  desc.textContent = '无硬件即刻体验数据流解析、高频示波器、双向调参与性能监控。';

  const row = document.createElement('div');
  row.className = 'wb-field-row';

  const rateWrap = document.createElement('label');
  rateWrap.className = 'wb-field';
  const rateLbl = document.createElement('span');
  rateLbl.textContent = '采样率 (Hz)';
  const rateSel = document.createElement('select');
  rateSel.setAttribute('aria-label', '采样率');
  for (const opt of MOCK_RATE_OPTIONS) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    rateSel.append(o);
  }
  rateWrap.append(rateLbl, rateSel);

  const fmtWrap = document.createElement('label');
  fmtWrap.className = 'wb-field';
  const fmtLbl = document.createElement('span');
  fmtLbl.textContent = '协议格式';
  const fmtSel = document.createElement('select');
  fmtSel.setAttribute('aria-label', '协议格式');
  for (const opt of MOCK_FORMAT_OPTIONS) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    fmtSel.append(o);
  }
  fmtWrap.append(fmtLbl, fmtSel);

  row.append(rateWrap, fmtWrap);

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'wb-btn-primary wb-full';
  toggleBtn.textContent = '启动虚拟信号流';

  root.append(desc, row, toggleBtn);
  container.append(root);

  rateSel.addEventListener('change', () => {
    void props.invoke('setRate', Number(rateSel.value));
  });

  fmtSel.addEventListener('change', () => {
    const val = fmtSel.value as MockSourceConfig['outputFormat'];
    props.updateConfig({ outputFormat: val });

    // Auto-sync any downstream consumer fed by an auto-created binary/csv codec on this mock node's rx port
    const nextCodecType =
      val === 'csv-text' ? 'codec.csv-text' : val === 'float-frame' ? 'codec.binary-frame' : null;
    if (!nextCodecType) return;
    const g = props.ctx.flow.graph();
    const binaryDef = props.ctx.flow.nodeDefinitions().find((d) => d.type === 'codec.binary-frame');
    const autoCodecs = g.nodes.filter(
      (n) =>
        n.autoCreated &&
        (n.type === 'codec.binary-frame' || n.type === 'codec.csv-text') &&
        g.edges.some((e) => e.fromNodeId === props.nodeId && e.fromPort === 'rx' && e.toNodeId === n.id),
    );
    let syncedCount = 0;
    for (const codec of autoCodecs) {
      if (codec.type === nextCodecType) {
        if (nextCodecType === 'codec.binary-frame' && binaryDef) {
          props.ctx.flow.updateNodeConfig(codec.id, structuredClone(binaryDef.defaultConfig));
          syncedCount += 1;
        }
        continue;
      }
      const downstreams = g.edges.filter((e) => e.fromNodeId === codec.id);
      for (const ds of downstreams) {
        const res = props.ctx.flow.bindBytesToChannels(
          ds.toNodeId,
          ds.toPort,
          props.nodeId,
          'rx',
          nextCodecType,
          { policy: ds.policy, managedBy: ds.managedBy },
        );
        if (nextCodecType === 'codec.binary-frame' && binaryDef) {
          props.ctx.flow.updateNodeConfig(res.codecNodeId, structuredClone(binaryDef.defaultConfig));
        }
        syncedCount += 1;
      }
    }
    if (syncedCount > 0) {
      const en = isEnglishLang(props.ctx.ui.language());
      const name = nextCodecType === 'codec.csv-text' ? (en ? 'CSV Text' : 'CSV 文本帧') : (en ? 'Binary Frame' : '二进制帧');
      props.ctx.ui.showToast(
        en ? `Synced topology codec to "${name}"` : `已同步切换拓扑解析协议为「${name}」`,
      );
    }
  });

  toggleBtn.addEventListener('click', () => {
    void props.invoke('toggle');
  });

  const syncUi = () => {
    const en = isEnglishLang(props.ctx.ui.language());
    desc.textContent = en
      ? 'Zero-hardware signal generator for codec decoding, high-speed scope, bidirectional control & stress tests.'
      : '无硬件即刻体验数据流解析、高频示波器、双向调参与性能监控。';
    rateLbl.textContent = en ? 'Sample Rate (Hz)' : '采样率 (Hz)';
    rateSel.setAttribute('aria-label', en ? 'Sample Rate' : '采样率');
    if (rateSel.options[3]) rateSel.options[3].textContent = en ? '50 kHz (Stress)' : '50 kHz (压测)';
    if (rateSel.options[4]) rateSel.options[4].textContent = en ? '100 kHz (Max)' : '100 kHz (极限)';
    fmtLbl.textContent = en ? 'Protocol Format' : '协议格式';
    fmtSel.setAttribute('aria-label', en ? 'Protocol Format' : '协议格式');
    if (fmtSel.options[0]) fmtSel.options[0].textContent = en ? 'Binary Frame' : '二进制帧';
    if (fmtSel.options[1]) fmtSel.options[1].textContent = en ? 'CSV Text' : 'CSV 文本帧';

    const cfg = props.config();
    const st = props.status();
    rateSel.value = String(cfg.sampleRateHz ?? 1000);
    fmtSel.value = String(cfg.outputFormat ?? 'float-frame');
    toggleBtn.textContent = st.state === 'running'
      ? (en ? 'Stop Signal Stream' : '停止虚拟信号')
      : (en ? 'Start Signal Stream' : '启动虚拟信号流');
  };

  syncUi();
  const u1 = props.config.subscribe(syncUi);
  const u2 = props.status.subscribe(syncUi);
  const u3 = props.ctx.ui.language.subscribe(syncUi);

  return () => {
    u1();
    u2();
    u3();
    container.replaceChildren();
  };
}

export const mockTransportNodeDefinition: NodeDefinition<MockSourceConfig> = {
  type: 'transport.mock',
  category: 'transport',
  title: '虚拟信号源 (压测/演示)',
  description: '无硬件高吞吐信号发生器，支持二进制帧、CSV 文本帧与列式通道输出，并接收反向控制动态调参。',
  preferredRuntime: 'main',
  ports: [
    { id: 'rx', label: '字节流', description: '按所选协议编码后的二进制帧或 CSV 文本字节流', direction: 'out', kinds: ['bytes'] },
    { id: 'channels', label: '多通道', description: '免解析直出的列式 SoA 浮点通道块', direction: 'out', kinds: ['channels'] },
    { id: 'ack', label: '指令回显', description: '收到控制指令后的可读文本应答（[MOCK ACK]）', direction: 'out', kinds: ['text', 'bytes'] },
    { id: 'control', label: '参数控制', description: '接收滑块事件或文本指令（AMP=/FREQ=/RATE=）实时调参', direction: 'in', kinds: ['bytes', 'text', 'json', 'event'] },
  ],
  defaultConfig: {
    running: false,
    sampleRateHz: 1000,
    channels: 3,
    amplitude: 1.0,
    frequencyHz: 2.0,
    noise: 0.04,
    outputFormat: 'float-frame',
    waveform: 'mixed',
  },
  createInstance(ctx) {
    let timer: ReturnType<typeof setInterval> | null = null;
    let phase = 0;
    let sampleIndex = 0;
    const TICK_MS = 16; // ~60Hz micro-batch emission for smooth low-overhead streaming

    const computeValue = (ch: number, t: number, cfg: MockSourceConfig): number => {
      const w = 2 * Math.PI * cfg.frequencyHz * t + ch * 1.1;
      const noise = (Math.random() * 2 - 1) * cfg.noise * cfg.amplitude;
      if (cfg.waveform === 'square') {
        return (Math.sin(w) >= 0 ? cfg.amplitude : -cfg.amplitude) + noise;
      }
      if (cfg.waveform === 'mixed') {
        if (ch % 3 === 0) return Math.sin(w) * cfg.amplitude + noise;
        if (ch % 3 === 1) return Math.cos(w * 1.5) * cfg.amplitude * 0.8 + noise;
        return ((t * cfg.frequencyHz * 2 + ch * 0.3) % 2 - 1) * cfg.amplitude * 0.7 + noise;
      }
      return Math.sin(w) * cfg.amplitude + noise;
    };

    const tick = () => {
      const cfg = ctx.config();
      const chCount = Math.max(1, Math.min(8, Math.floor(cfg.channels)));
      const samplesPerTick = Math.max(1, Math.min(4096, Math.round((cfg.sampleRateHz * TICK_MS) / 1000)));
      const dt = 1 / Math.max(1, cfg.sampleRateHz);
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();

      const timestamps = new Float64Array(samplesPerTick);
      const columns = Array.from({ length: chCount }, () => new Float32Array(samplesPerTick));
      const channelIds = Array.from({ length: chCount }, (_, i) => `ch${i}`);

      for (let i = 0; i < samplesPerTick; i += 1) {
        const t = phase + i * dt;
        timestamps[i] = now - (samplesPerTick - 1 - i) * dt * 1000;
        for (let c = 0; c < chCount; c += 1) {
          columns[c][i] = computeValue(c, t, cfg);
        }
      }
      phase += samplesPerTick * dt;
      sampleIndex += samplesPerTick;

      const block: ColumnarBlock = { sampleCount: samplesPerTick, timestamps, channelIds, columns };
      ctx.emit('channels', 'channels', block);

      if (cfg.outputFormat === 'float-frame') {
        const frameBytes = chCount * 4 + 4;
        const out = new Uint8Array(frameBytes * samplesPerTick);
        const view = new DataView(out.buffer);
        for (let i = 0; i < samplesPerTick; i += 1) {
          const base = i * frameBytes;
          for (let c = 0; c < chCount; c += 1) {
            view.setFloat32(base + c * 4, columns[c][i], true);
          }
          out.set(FLOAT_FRAME_TAIL, base + chCount * 4);
        }
        ctx.emit('rx', 'bytes', out);
      } else if (cfg.outputFormat === 'csv-text') {
        const lines: string[] = [];
        const limit = Math.min(samplesPerTick, 64);
        for (let i = 0; i < limit; i += 1) {
          const vals: string[] = [];
          for (let c = 0; c < chCount; c += 1) vals.push(columns[c][i].toFixed(3));
          lines.push(vals.join(','));
        }
        ctx.emit('rx', 'bytes', encodeText(`${lines.join('\n')}\n`));
      }
    };

    const start = () => {
      if (timer) return;
      ctx.updateConfig({ running: true });
      const cfg = ctx.config();
      ctx.setStatus({
        state: 'running',
        label: `${cfg.sampleRateHz >= 1000 ? `${(cfg.sampleRateHz / 1000).toFixed(1)}k` : cfg.sampleRateHz} Hz`,
        detail: `${cfg.channels}ch · ${cfg.outputFormat}`,
      });
      timer = setInterval(tick, TICK_MS);
    };

    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      ctx.updateConfig({ running: false });
      ctx.setStatus({ state: 'idle', label: '已停止', detail: `累计 ${sampleIndex.toLocaleString()} 点` });
    };

    if (ctx.config().running) {
      start();
    }

    return {
      onInput(portId: string, packet: DataPacket) {
        if (portId !== 'control') return;
        // Support bidirectional control from sliders/buttons/terminal!
        if (packet.kind === 'event' || packet.kind === 'json') {
          const data = packet.payload as Record<string, unknown> | null;
          if (!data) return;
          const patch: Partial<MockSourceConfig> = {};
          if (typeof data.amplitude === 'number') patch.amplitude = data.amplitude;
          if (typeof data.frequencyHz === 'number') patch.frequencyHz = data.frequencyHz;
          if (typeof data.sampleRateHz === 'number') patch.sampleRateHz = data.sampleRateHz;
          if (data.name === 'amplitude' && typeof data.value === 'number') patch.amplitude = data.value;
          if (data.name === 'frequencyHz' && typeof data.value === 'number') patch.frequencyHz = data.value;
          if (data.name === 'noise' && typeof data.value === 'number') patch.noise = data.value;
          if (Object.keys(patch).length > 0) {
            ctx.updateConfig(patch);
            const cfg = ctx.config();
            if (timer) {
              ctx.setStatus({
                state: 'running',
                label: `${cfg.sampleRateHz >= 1000 ? `${(cfg.sampleRateHz / 1000).toFixed(1)}k` : cfg.sampleRateHz} Hz`,
                detail: `amp=${cfg.amplitude.toFixed(2)} freq=${cfg.frequencyHz.toFixed(1)}Hz`,
              });
            }
          }
          return;
        }
        // Echo raw bytes/text back on ack port so terminal gets clean readable ACKs without binary noise
        if (packet.kind === 'bytes' && packet.payload instanceof Uint8Array) {
          const text = new TextDecoder().decode(packet.payload).trim();
          const match = text.match(/^(AMP|FREQ|RATE)\s*=\s*([0-9.]+)$/i);
          if (match) {
            const key = match[1].toUpperCase();
            const val = Number(match[2]);
            if (Number.isFinite(val)) {
              if (key === 'AMP') ctx.updateConfig({ amplitude: val });
              if (key === 'FREQ') ctx.updateConfig({ frequencyHz: val });
              if (key === 'RATE') ctx.updateConfig({ sampleRateHz: Math.max(10, Math.min(100000, val)) });
              const cfg = ctx.config();
              if (timer) {
                ctx.setStatus({
                  state: 'running',
                  label: `${cfg.sampleRateHz >= 1000 ? `${(cfg.sampleRateHz / 1000).toFixed(1)}k` : cfg.sampleRateHz} Hz`,
                  detail: `amp=${cfg.amplitude.toFixed(2)} freq=${cfg.frequencyHz.toFixed(1)}Hz`,
                });
              }
            }
          }
          ctx.emit('ack', 'text', `[MOCK ACK] ${text || `${packet.payload.byteLength}B`}`, undefined, packet);
        }
      },
      start,
      stop,
      dispose: stop,
      invoke(action: string, payload?: unknown) {
        if (action === 'toggle') {
          if (timer) stop();
          else start();
          return Boolean(timer);
        }
        if (action === 'setRate' && typeof payload === 'number') {
          ctx.updateConfig({ sampleRateHz: payload });
          if (timer) {
            const cfg = ctx.config();
            ctx.setStatus({
              state: 'running',
              label: `${cfg.sampleRateHz >= 1000 ? `${(cfg.sampleRateHz / 1000).toFixed(1)}k` : cfg.sampleRateHz} Hz`,
              detail: `${cfg.channels}ch · ${cfg.outputFormat}`,
            });
          }
          return true;
        }
        throw new Error(`Unsupported mock action: ${action}`);
      },
    };
  },
  mountConfigPanel: mountMockControlPanel,
};

export const transportMockPlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.transport-mock',
    name: '虚拟高吞吐信号源',
    version: '1.0.0',
    description: '支持 10Hz~100kHz 多通道仿真信号与反向参数控制的虚拟双工数据源。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    contributes: { nodes: [mockTransportNodeDefinition.type] },
    docs: {
      summary: '无需实体硬件即可验证协议解析、示波器波形、双向反向控制和高吞吐性能压测的多通道信号发生器。',
      usage: [
        '### 快速上手',
        '1. 在左侧数据源抽屉的 **虚拟高速信号源** 卡片选择采样率（100 Hz ~ 100 kHz）和协议格式（**二进制帧** 或 **CSV 文本帧**）。',
        '2. 点击 **启动虚拟信号流**，默认会通过 `字节流` 端口经解码器流向示波器。',
        '3. 通过「双向参数控制面板」拖动滑块，或在终端发送文本指令到 `参数控制` 端口，可实时改变波形幅值、频率或采样率，并从 `指令回显` 端口返回应答。',
      ].join('\n'),
      protocol: '默认生成 3 路混合波形（ch0 正弦、ch1 余弦、ch2 锯齿 + 高斯/均匀噪声），每 16ms 按采样率微批打包发射；指令回显走独立 ack 端口，不与二进制帧混流。',
      examples: [
        {
          title: '终端指令实时调幅值',
          description: '在终端发送文本命令，模拟源收到后立即更新幅值并回显 `[MOCK ACK] AMP=2.5`。',
          snippet: 'AMP=2.5',
        },
        {
          title: '终端指令调频率 / 采样率',
          description: '支持 `FREQ=<Hz>` 调节波形频率，或 `RATE=<Hz>` 调节采样率（最高 100000）。',
          snippet: 'FREQ=6.0',
        },
      ],
      notes: [
        '切换到 50 kHz / 100 kHz 时可配合顶栏性能胶囊和示波器验证高吞吐下的帧率稳定性与 Min-Max 降采样效果。',
        '若在终端的「RX源」下拉框选择 `(原始字节)`，建议把终端切换为 `HEX` 显示模式查看浮点帧字节。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'pluginName.wb.plugin.transport-mock': '虚拟高吞吐信号源',
      'pluginSummary.wb.plugin.transport-mock': '无需实体硬件即可验证协议解析、示波器波形、双向反向控制和高吞吐性能压测的多通道信号发生器。',
      'nodeDef.transport.mock': '虚拟信号源 (压测/演示)',
      'nodeDesc.transport.mock': '无硬件高吞吐信号发生器，支持二进制帧、CSV 文本帧与列式通道输出，并接收反向控制动态调参。',
      'port.transport.mock.rx': '字节流',
      'port.transport.mock.channels': '多通道',
      'port.transport.mock.ack': '指令回显',
      'port.transport.mock.control': '参数控制',
      'portDesc.transport.mock.rx': '按所选协议编码后的二进制帧或 CSV 文本字节流',
      'portDesc.transport.mock.channels': '免解析直出的列式 SoA 浮点通道块',
      'portDesc.transport.mock.ack': '收到控制指令后的可读文本应答（[MOCK ACK]）',
      'portDesc.transport.mock.control': '接收滑块事件或文本指令（AMP=/FREQ=/RATE=）实时调参',
    });
    ctx.registerI18n('en-US', {
      'pluginName.wb.plugin.transport-mock': 'Virtual High-Rate Signal Source',
      'pluginSummary.wb.plugin.transport-mock': 'Multi-channel virtual signal generator (10 Hz–100 kHz) for zero-hardware codec, oscilloscope, bidirectional control, and stress testing.',
      'nodeDef.transport.mock': 'Virtual Signal Source',
      'nodeDesc.transport.mock': 'Zero-hardware signal generator supporting Binary Frame, CSV Text, and SoA channels with bidirectional control.',
      'port.transport.mock.rx': 'Byte Stream',
      'port.transport.mock.channels': 'Channels',
      'port.transport.mock.ack': 'Command ACK',
      'port.transport.mock.control': 'Control Input',
      'portDesc.transport.mock.rx': 'Binary frame or CSV text byte stream encoded per selected format',
      'portDesc.transport.mock.channels': 'Direct columnar SoA float channel blocks without parsing overhead',
      'portDesc.transport.mock.ack': 'Human-readable ACK echo ([MOCK ACK]) for incoming commands',
      'portDesc.transport.mock.control': 'Accepts control events or text commands (AMP=/FREQ=/RATE=) to adjust parameters live',
    });
    ctx.registerNode(mockTransportNodeDefinition);
  },
});

export default transportMockPlugin;
