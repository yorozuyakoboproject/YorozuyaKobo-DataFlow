import { createMemo, createSignal } from 'solid-js';
import {
  definePlugin,
  encodeText,
  type WidgetDefinition,
  type WidgetMountProps,
} from '@workbench/sdk';
import { mountSolid, useI18n, useSdkSignal } from '@workbench/ui-solid';

export interface ControlsWidgetConfig {
  amplitude: number;
  frequencyHz: number;
  noise: number;
  /** @deprecated Topology graph is now the single source of truth */
  boundTargetNodeId?: string;
}

function ControlsView(props: WidgetMountProps<ControlsWidgetConfig>) {
  const graph = useSdkSignal(props.ctx.flow.graph);
  const cfg = useSdkSignal(props.config);
  const { tx, label, lang } = useI18n(props.ctx);
  const [lastCmd, setLastCmd] = createSignal<string | null>(null);

  const emitControl = (name: string, value: number) => {
    props.emit('out', 'event', { name, value });
    props.emit('bytes', 'bytes', encodeText(`${name.toUpperCase()}=${value}\n`));
    setLastCmd(`${name} = ${value}`);
  };

  const targetSummary = createMemo(() => {
    lang();
    const g = graph();
    const outEdges = g.edges.filter(
      (e) => e.fromNodeId === props.nodeId && (e.fromPort === 'out' || e.fromPort === 'bytes'),
    );
    if (outEdges.length === 0) return tx('输出: 未连接', 'OUT: Unlinked');
    if (outEdges.length === 1) {
      const target = g.nodes.find((n) => n.id === outEdges[0].toNodeId);
      return `→ ${label(target?.title ?? outEdges[0].toNodeId)}`;
    }
    return tx(`→ 多路输出 (${outEdges.length} 路)`, `→ Multi (${outEdges.length})`);
  });

  return (
    <div class="wb-controls-widget">
      <div class="wb-toolbar-row">
        <button
          type="button"
          class="wb-route-chip"
          title={tx('点击管理该控制面板的全部输出端口连线（支持多路扇出）', 'Manage all output port connections for this control panel')}
          onClick={() => props.ctx.ui.openNodeRouting(props.nodeId)}
        >
          ⇄ {targetSummary()}
        </button>
        <div class="wb-spacer" />
        <span class="wb-muted wb-mono">{lastCmd() ?? tx('尚未下发', 'Not sent yet')}</span>
      </div>

      <div class="wb-slider-group">
        <label class="wb-slider-row">
          <span>{tx('幅值', 'Amplitude')}</span>
          <input
            type="range"
            min="0.1"
            max="5"
            step="0.1"
            value={cfg().amplitude}
            onInput={(e) => {
              const v = Number(e.currentTarget.value);
              props.updateConfig({ amplitude: v });
              emitControl('amplitude', v);
            }}
          />
          <b class="wb-mono">{cfg().amplitude.toFixed(1)}</b>
        </label>

        <label class="wb-slider-row">
          <span>{tx('频率 (Hz)', 'Freq (Hz)')}</span>
          <input
            type="range"
            min="0.2"
            max="20"
            step="0.2"
            value={cfg().frequencyHz}
            onInput={(e) => {
              const v = Number(e.currentTarget.value);
              props.updateConfig({ frequencyHz: v });
              emitControl('frequencyHz', v);
            }}
          />
          <b class="wb-mono">{cfg().frequencyHz.toFixed(1)} Hz</b>
        </label>

        <label class="wb-slider-row">
          <span>{tx('噪声', 'Noise')}</span>
          <input
            type="range"
            min="0"
            max="0.5"
            step="0.01"
            value={cfg().noise}
            onInput={(e) => {
              const v = Number(e.currentTarget.value);
              props.updateConfig({ noise: v });
              emitControl('noise', v);
            }}
          />
          <b class="wb-mono">{cfg().noise.toFixed(2)}</b>
        </label>
      </div>

      <div class="wb-quick-buttons">
        <button
          type="button"
          class="wb-btn-secondary"
          onClick={() => {
            props.updateConfig({ amplitude: 1.0, frequencyHz: 2.0, noise: 0.04 });
            emitControl('amplitude', 1.0);
            emitControl('frequencyHz', 2.0);
            emitControl('noise', 0.04);
          }}
        >
          {tx('复位默认', 'Reset Defaults')}
        </button>
        <button
          type="button"
          class="wb-btn-secondary"
          onClick={() => {
            props.updateConfig({ amplitude: 3.5, frequencyHz: 8.0 });
            emitControl('amplitude', 3.5);
            emitControl('frequencyHz', 8.0);
          }}
        >
          {tx('高频大振幅', 'High Freq & Amp')}
        </button>
        <button
          type="button"
          class="wb-btn-secondary"
          onClick={() => {
            props.emit('bytes', 'bytes', encodeText('PING\n'));
            setLastCmd('PING');
          }}
        >
          {tx('发送 PING', 'Send PING')}
        </button>
      </div>
    </div>
  );
}

export const controlsWidgetDefinition: WidgetDefinition<ControlsWidgetConfig> = {
  type: 'controls',
  title: '双向参数控制面板',
  description: '滑块与快捷命令按钮控件，支持反向向串口或模拟源注入控制流。',
  renderSurface: 'dom',
  ports: [
    { id: 'out', label: '控制事件输出', description: '发射 { name, value } 结构化事件（适合直连模拟源或指令模板编码器）', direction: 'out', kinds: ['event'] },
    { id: 'bytes', label: '指令字节输出', description: '发射如 AMP=2.5\\n 的 UTF-8 文本指令字节流（适合直连串口 TX）', direction: 'out', kinds: ['bytes'] },
  ],
  defaultConfig: {
    amplitude: 1.0,
    frequencyHz: 2.0,
    noise: 0.04,
  },
  defaultSize: { colSpan: 4, rowSpan: 1, heightPx: 380 },
  mount: mountSolid(ControlsView),
};

export const widgetControlsPlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.widget-controls',
    name: '双向参数控制面板控件',
    version: '1.0.0',
    description: '提供滑块与命令按钮控件，演示数据从展示层反向流回数据源的多向流动能力。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    contributes: { widgets: [controlsWidgetDefinition.type] },
    docs: {
      summary: '展示控件同样是数据源——通过滑块与快捷按钮产生实时反向控制流，实现上位机交互调参、PID 整定与快捷命令下发。',
      usage: [
        '### 双端口联动玩法',
        '- **直连硬件串口**：用顶部下拉框绑定 `Web Serial 串口`（自动连 `指令字节输出 → TX 下发`），拖动滑块会持续发送 `AMPLITUDE=2.5\\n`、`FREQUENCYHZ=6\\n` 等文本指令。',
        '- **配合自定义协议**：在拓扑视图将 `控制事件输出` 连入「指令模板编码器」，再连往串口 TX，可按任意自定义文本/HEX 模板打包下发。',
        '- **驱动虚拟信号源**：默认已绑定至「虚拟高速信号源」，拖动滑块即可在示波器上实时看到波形幅值、频率与噪声变化。',
      ].join('\n'),
      examples: [
        {
          title: '快捷按键与键盘微调',
          description: '点击滑块后可直接用键盘方向键 `←` / `→` 逐步精调参数；或点「发送 PING」触发一次单帧命令。',
          snippet: 'PING',
        },
      ],
      notes: [
        '所有反向控制边默认采用 `bounded-fifo`（有界 FIFO 队列，上限 512 包 / 2 MiB，绝不静默覆盖未读指令；超出上限时拒绝并上报背压与丢包）。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'pluginName.wb.plugin.widget-controls': '双向参数控制面板控件',
      'pluginSummary.wb.plugin.widget-controls': '通过滑块与快捷按钮产生实时反向控制流，实现上位机交互调参、PID 整定与快捷命令下发。',
      'widgetDef.controls': '双向参数控制面板',
      'nodeDef.widget.controls': '双向参数控制面板',
      'text.双向参数控制面板': '双向参数控制面板',
      'text.Bidirectional Controls': '双向参数控制面板',
      'port.widget.controls.out': '控制事件输出',
      'port.widget.controls.bytes': '指令字节输出',
      'portDesc.widget.controls.out': '发射 { name, value } 结构化事件（适合直连模拟源或指令模板编码器）',
      'portDesc.widget.controls.bytes': '发射如 AMP=2.5\\n 的 UTF-8 文本指令字节流（适合直连串口 TX）',
    });
    ctx.registerI18n('en-US', {
      'pluginName.wb.plugin.widget-controls': 'Bidirectional Controls Widget',
      'pluginSummary.wb.plugin.widget-controls': 'Sliders and quick command buttons that emit reverse control streams back to hardware or virtual sources.',
      'widgetDef.controls': 'Bidirectional Controls',
      'nodeDef.widget.controls': 'Bidirectional Controls',
      'text.双向参数控制面板': 'Bidirectional Controls',
      'text.Bidirectional Controls': 'Bidirectional Controls',
      'port.widget.controls.out': 'Control Events OUT',
      'port.widget.controls.bytes': 'Command Bytes OUT',
      'portDesc.widget.controls.out': 'Emits structured { name, value } events to virtual sources or command encoders',
      'portDesc.widget.controls.bytes': 'Emits UTF-8 command bytes such as AMP=2.5\\n directly to serial TX',
    });
    ctx.registerWidget(controlsWidgetDefinition);
  },
});

export default widgetControlsPlugin;
