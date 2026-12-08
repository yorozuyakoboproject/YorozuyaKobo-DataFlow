import {
  definePlugin,
  encodeText,
  parseHex,
  type ColumnarBlock,
  type DataPacket,
  type NodeDefinition,
} from '@workbench/sdk';
import {
  computeCustomFrameLayout,
  CustomBinaryFrameParser,
  DEFAULT_BINARY_FRAME_CONFIG,
  encodeCustomFrame,
  type BinaryFrameConfig,
} from './custom-frame.js';
import {
  mountBinaryFrameConfigPanel,
  mountCommandTemplateConfigPanel,
  mountCsvConfigPanel,
  type CommandTemplateConfig,
  type CsvTextConfig,
} from './config-panels.js';
import { createCodecWorkerBridge } from './codec-worker.js';
import { createCodecCore } from './parser-core.js';

export * from './custom-frame.js';
export * from './codec-worker.js';
export type { CsvTextConfig, CommandTemplateConfig } from './config-panels.js';

const sharedCsvCore = createCodecCore();

/**
 * Delimited UTF-8 numeric text stream parser (backed by single-source `createCodecCore`):
 * Parses lines such as "1.23, 4.56, 7.89\n" or "sensor:1.23,4.56\n" into columnar channel blocks.
 */
export class CsvTextStreamParser {
  private readonly inner = sharedCsvCore.createCsvParser();

  push(chunk: Uint8Array, timestamp = Date.now(), options?: Partial<CsvTextConfig>): ColumnarBlock | null {
    return this.inner.push(chunk, timestamp, options);
  }

  reset(): void {
    this.inner.reset();
  }
}

export const binaryFrameNodeDefinition: NodeDefinition<BinaryFrameConfig> = {
  type: 'codec.binary-frame',
  category: 'codec',
  title: '二进制帧解析器',
  description: '通用二进制流式协议解析器，支持配置帧头、多字段类型（u8~f64）、定点数缩放/偏移、大小端、Sum8/XOR8/CRC16 校验与帧尾（默认 3×f32 + 00 00 80 7F）。',
  preferredRuntime: 'worker',
  ports: [
    { id: 'in', label: '字节流输入', description: '原始串口/模拟源二进制字节流（自动滑窗同步、半包缓存与错帧剔除）', direction: 'in', kinds: ['bytes'] },
    { id: 'out', label: '多通道输出', description: '按字段配置解包后的 SoA 列式 Float32 多通道数据块', direction: 'out', kinds: ['channels'] },
  ],
  defaultConfig: structuredClone(DEFAULT_BINARY_FRAME_CONFIG),
  mountConfigPanel: mountBinaryFrameConfigPanel,
  createInstance(ctx) {
    const parser = new CustomBinaryFrameParser();
    let testPhase = 0;
    let lastStatusTs = 0;
    let workerValid = 0;
    let workerBad = 0;
    let workerDroppedBytes = 0;

    const refreshStatus = (force = false) => {
      const now = Date.now();
      if (!force && now - lastStatusTs < 250) return;
      lastStatusTs = now;
      const cfg = ctx.config();
      const layout = computeCustomFrameLayout(cfg);
      const valid = workerBridge ? workerValid : parser.validFrames;
      const bad = workerBridge ? workerBad : parser.badFrames;
      const runtimeTag = workerBridge ? (workerBridge.usesSharedRing ? ' · Worker/SAB' : ' · Worker') : '';
      if (layout.error) {
        ctx.setStatus({ state: 'error', label: '配置错误', detail: layout.error });
      } else {
        const dropPart = workerDroppedBytes > 0 ? ` · SAB覆盖 ${workerDroppedBytes.toLocaleString()}B` : '';
        ctx.setStatus({
          state: 'running',
          label: `${layout.frameBytes}B · ${cfg.fields.length}ch${runtimeTag}`,
          detail: `有效 ${valid.toLocaleString()} 帧${bad > 0 ? ` · 错帧 ${bad}` : ''}${dropPart}`,
        });
      }
    };

    let workerBridge = createCodecWorkerBridge<BinaryFrameConfig>(
      'binary',
      ctx.sdk,
      ctx.nodeId,
      ctx.config(),
      (block, stats) => {
        workerValid = stats.validFrames;
        workerBad = stats.badFrames;
        workerDroppedBytes = stats.droppedBytes;
        ctx.emit('out', 'channels', block);
        refreshStatus(false);
      },
      (stats) => {
        if (
          stats.validFrames !== workerValid ||
          stats.badFrames !== workerBad ||
          stats.droppedBytes !== workerDroppedBytes
        ) {
          workerValid = stats.validFrames;
          workerBad = stats.badFrames;
          workerDroppedBytes = stats.droppedBytes;
          refreshStatus(false);
        }
      },
      (err, lostBytes) => {
        workerBridge = null;
        if (lostBytes > 0) workerDroppedBytes += lostBytes;
        ctx.sdk.ui.showToast(
          `二进制解析 Worker 异常，已自动回退主线程解析${lostBytes > 0 ? `（在途丢弃 ${lostBytes} B）` : ''}：${err.message}`,
          true,
        );
        refreshStatus(true);
      },
    );

    refreshStatus(true);
    const unsubCfg = ctx.config.subscribe((nextCfg) => {
      parser.reset();
      workerValid = 0;
      workerBad = 0;
      workerDroppedBytes = 0;
      workerBridge?.updateConfig(nextCfg);
      refreshStatus(true);
    });

    return {
      onInput(portId: string, packet: DataPacket) {
        if (portId !== 'in' || packet.kind !== 'bytes' || !(packet.payload instanceof Uint8Array)) return;
        if (workerBridge) {
          workerBridge.push(packet.payload, packet.timestamp);
          return;
        }
        const prevValid = parser.validFrames;
        const prevBad = parser.badFrames;
        const block = parser.push(packet.payload, ctx.config(), packet.timestamp);
        if (block) {
          ctx.emit('out', 'channels', block, undefined, packet);
        }
        if (parser.validFrames !== prevValid || parser.badFrames !== prevBad) {
          refreshStatus(false);
        }
      },
      invoke(action: string, payload?: unknown) {
        if (action === 'resetParser') {
          parser.reset();
          workerValid = 0;
          workerBad = 0;
          workerDroppedBytes = 0;
          workerBridge?.reset();
          refreshStatus(true);
          return true;
        }
        if (action === 'emitTestBurst') {
          const cfg = ctx.config();
          const layout = computeCustomFrameLayout(cfg);
          if (layout.error) throw new Error(layout.error);
          const count = Math.max(1, Math.min(256, Number(payload) || 60));
          const merged = new Uint8Array(layout.frameBytes * count);
          for (let i = 0; i < count; i += 1) {
            testPhase += 0.14;
            const values = cfg.fields.map((f, ch) => {
              const rawWave = Math.sin(testPhase + ch * 1.15) * (ch % 2 === 0 ? 1.2 : 0.85);
              if (f.type === 'u8' || f.type === 'u16' || f.type === 'u32') {
                return Math.abs(rawWave) * 2 + (f.offset || 0);
              }
              return rawWave + (f.offset || 0);
            });
            const frame = encodeCustomFrame(cfg, values);
            merged.set(frame, i * layout.frameBytes);
          }
          const nowTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (workerBridge) {
            workerBridge.push(merged, nowTs);
          } else {
            const block = parser.push(merged, cfg, nowTs);
            if (block) {
              ctx.emit('out', 'channels', block);
            }
          }
          refreshStatus(true);
          return count;
        }
        throw new Error(`Unsupported binary-frame action: ${action}`);
      },
      dispose() {
        unsubCfg();
        workerBridge?.dispose();
        parser.reset();
      },
    };
  },
};

export const csvTextNodeDefinition: NodeDefinition<CsvTextConfig> = {
  type: 'codec.csv-text',
  category: 'codec',
  title: 'CSV 文本帧解析器',
  description: '流式解析分隔数值文本行（如 1.2,3.4,5.6\\n），支持自定义分隔符与前缀过滤，输出列式多通道块。',
  preferredRuntime: 'worker',
  ports: [
    { id: 'in', label: '字节流输入', description: 'UTF-8 换行分隔文本流（支持可选前缀标签）', direction: 'in', kinds: ['bytes'] },
    { id: 'out', label: '多通道输出', description: '解析后的 SoA 列式 Float32 多通道块', direction: 'out', kinds: ['channels'] },
  ],
  defaultConfig: {
    delimiter: 'comma',
    prefixFilter: '',
  },
  mountConfigPanel: mountCsvConfigPanel,
  createInstance(ctx) {
    const parser = new CsvTextStreamParser();
    let csvDroppedBytes = 0;
    let workerBridge = createCodecWorkerBridge<CsvTextConfig>(
      'csv',
      ctx.sdk,
      ctx.nodeId,
      ctx.config(),
      (block, stats) => {
        csvDroppedBytes = stats.droppedBytes;
        ctx.emit('out', 'channels', block);
      },
      (stats) => {
        if (stats.droppedBytes !== csvDroppedBytes) {
          csvDroppedBytes = stats.droppedBytes;
          const rt = workerBridge ? (workerBridge.usesSharedRing ? ' · Worker/SAB' : ' · Worker') : '';
          ctx.setStatus({
            state: 'running',
            label: `CSV 就绪${rt}`,
            detail: csvDroppedBytes > 0 ? `SAB覆盖 ${csvDroppedBytes.toLocaleString()}B` : undefined,
          });
        }
      },
      (err, lostBytes) => {
        workerBridge = null;
        if (lostBytes > 0) csvDroppedBytes += lostBytes;
        ctx.sdk.ui.showToast(
          `CSV 解析 Worker 异常，已自动回退主线程解析${lostBytes > 0 ? `（在途丢弃 ${lostBytes} B）` : ''}：${err.message}`,
          true,
        );
        ctx.setStatus({
          state: 'running',
          label: 'CSV 就绪 (主线程回退)',
          detail: csvDroppedBytes > 0 ? `在途/覆盖丢失 ${csvDroppedBytes.toLocaleString()}B` : undefined,
        });
      },
    );
    const runtimeTag = workerBridge ? (workerBridge.usesSharedRing ? ' · Worker/SAB' : ' · Worker') : '';
    ctx.setStatus({ state: 'running', label: `CSV 就绪${runtimeTag}` });
    const unsubCfg = ctx.config.subscribe((nextCfg) => {
      parser.reset();
      workerBridge?.updateConfig(nextCfg);
    });
    return {
      onInput(portId: string, packet: DataPacket) {
        if (portId !== 'in' || packet.kind !== 'bytes' || !(packet.payload instanceof Uint8Array)) return;
        if (workerBridge) {
          workerBridge.push(packet.payload, packet.timestamp);
          return;
        }
        const block = parser.push(packet.payload, packet.timestamp, ctx.config());
        if (block) {
          ctx.emit('out', 'channels', block, undefined, packet);
        }
      },
      dispose() {
        unsubCfg();
        workerBridge?.dispose();
        parser.reset();
      },
    };
  },
};

export const commandTemplateNodeDefinition: NodeDefinition<CommandTemplateConfig> = {
  type: 'codec.command-template',
  category: 'codec',
  title: '指令模板编码器',
  description: '把滑块/按钮控件事件按模板（如 AMP={value}\\n）编码为下行字节流。',
  preferredRuntime: 'main',
  ports: [
    { id: 'in', label: '控件事件输入', description: '来自滑块/按钮等控件的结构化事件 { name, value }', direction: 'in', kinds: ['event', 'json', 'text'] },
    { id: 'out', label: '编码字节输出', description: '按模板渲染后的文本或 HEX 二进制指令字节流', direction: 'out', kinds: ['bytes'] },
  ],
  defaultConfig: {
    mode: 'text',
    template: '{name}={value}\n',
  },
  mountConfigPanel: mountCommandTemplateConfigPanel,
  createInstance(ctx) {
    ctx.setStatus({ state: 'running', label: '模板就绪' });
    return {
      onInput(portId: string, packet: DataPacket) {
        if (portId !== 'in') return;
        const cfg = ctx.config();
        const data = (typeof packet.payload === 'object' && packet.payload !== null
          ? packet.payload
          : { value: packet.payload, name: 'CMD' }) as Record<string, unknown>;
        const rendered = cfg.template.replace(/\{(\w+)\}/g, (_, k) => String(data[k] ?? ''));
        try {
          const bytes = cfg.mode === 'hex' ? parseHex(rendered) : encodeText(rendered);
          ctx.emit('out', 'bytes', bytes, undefined, packet);
        } catch (err) {
          ctx.sdk.ui.showToast(`编码失败：${err instanceof Error ? err.message : String(err)}`, true);
        }
      },
    };
  },
};

export const codecStreamsPlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.codec-streams',
    name: '通用数据流编解码套件',
    version: '1.3.0',
    description: '内置统一可配置二进制帧、CSV 文本帧解码器与反向指令模板编码器。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    contributes: {
      nodes: [
        binaryFrameNodeDefinition.type,
        csvTextNodeDefinition.type,
        commandTemplateNodeDefinition.type,
      ],
    },
    docs: {
      summary: '负责在原始字节流与多通道数值/控制指令之间进行高速双向转换的核心编解码插件，支持半包缓存、粘包拆分、可视化二进制帧配置与零对象分配列式输出。',
      usage: [
        '### 内置三个节点',
        '- **二进制帧解析器 (`codec.binary-frame`)**：统一处理所有二进制波形协议。点 `⚙` 可直接编辑帧头、帧尾、大小端、通道字段（`u8~f64`、缩放/偏移）与校验（`Sum8 / XOR8 / CRC16-CCITT`），并内置一键套用模板与测试帧注入（默认配置为 `3×f32 + 00 00 80 7F`）。',
        '- **CSV 文本帧解析器 (`codec.csv-text`)**：适合单片机 `printf` 调试输出，点 `⚙` 可配置分隔符与前缀过滤。',
        '- **指令模板编码器 (`codec.command-template`)**：把「双向参数控制面板」的 `{ name, value }` 事件渲染成自定义协议字节后下发给设备，点 `⚙` 修改模板。',
      ].join('\n'),
      protocol: [
        '1) 二进制帧 (codec.binary-frame):',
        '   [可选帧头 Hex][字段0..N (u8/i8/u16/i16/u32/i32/f32/f64)][可选 Sum8/XOR8/CRC16][可选帧尾 Hex]',
        '   默认模板: 3×float32_LE + 帧尾 0x00 0x00 0x80 0x7F（共 16 字节/帧）',
        '',
        '2) CSV 文本帧 (codec.csv-text):',
        '   1.23, 4.56, -0.78\\n   或   imu:1.23,4.56,-0.78\\n',
        '',
        '3) 指令模板 (codec.command-template):',
        '   支持 {name}、{value} 等任意事件字段占位符，支持 text / hex 两种输出模式。',
      ].join('\n'),
      examples: [
        {
          title: '默认 3×float32 二进制帧（MCU C 示例）',
          description: '下位机将 3 个 float 紧跟 4 字节 00 00 80 7F 帧尾发出，直接匹配默认模板：',
          snippet: 'float ch[3] = {a, b, c}; uint8_t tail[4] = {0x00, 0x00, 0x80, 0x7F};',
        },
        {
          title: 'MCU 私有定点二进制帧（IMU 模板）',
          description: '点二进制帧旁的 ⚙ 一键套用 IMU 模板，即可解包带缩放与 Sum8 校验的结构体：',
          snippet: 'uint8_t header[2]={0xAA,0x55}; int16_t pitch,roll,yaw; uint8_t sum8;',
        },
      ],
      notes: [
        '异常流保护：二进制帧与 CSV 解析器均对未闭合余量做了上限截断（64 KiB / 16 KiB），避免格式不匹配时内存持续增长。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'pluginName.wb.plugin.codec-streams': '通用数据流编解码套件',
      'pluginSummary.wb.plugin.codec-streams': '负责在原始字节流与多通道数值/控制指令之间进行高速双向转换的核心编解码插件，支持半包缓存、粘包拆分、可视化二进制帧配置与零对象分配列式输出。',
      'nodeDef.codec.binary-frame': '自定义帧解析器',
      'nodeDef.codec.csv-text': 'CSV 文本解析器',
      'nodeDef.codec.command-template': '指令模板编码器',
      'codecShort.codec.binary-frame': '自定义帧',
      'codecShort.codec.csv-text': 'CSV 文本',
      'port.codec.binary-frame.in': '字节流输入',
      'port.codec.binary-frame.out': '多通道输出',
      'port.codec.csv-text.in': '文本字节流',
      'port.codec.csv-text.out': '多通道输出',
      'port.codec.command-template.in': '控制事件',
      'port.codec.command-template.out': '协议字节流',
    });
    ctx.registerI18n('en-US', {
      'pluginName.wb.plugin.codec-streams': 'Universal Stream Codecs',
      'pluginSummary.wb.plugin.codec-streams': 'High-speed binary frame decoder, CSV text parser, and command template encoder running on Web Workers + SAB rings.',
      'nodeDef.codec.binary-frame': 'Binary Frame Codec',
      'nodeDef.codec.csv-text': 'CSV Text Codec',
      'nodeDef.codec.command-template': 'Command Template Encoder',
      'codecShort.codec.binary-frame': 'Binary Frame',
      'codecShort.codec.csv-text': 'CSV Text',
      'port.codec.binary-frame.in': 'Byte Stream IN',
      'port.codec.binary-frame.out': 'Channels OUT',
      'port.codec.csv-text.in': 'Text Stream IN',
      'port.codec.csv-text.out': 'Channels OUT',
      'port.codec.command-template.in': 'Control Event',
      'port.codec.command-template.out': 'Encoded Bytes',
    });
    ctx.registerNode(binaryFrameNodeDefinition);
    ctx.registerNode(csvTextNodeDefinition);
    ctx.registerNode(commandTemplateNodeDefinition);
  },
});

export default codecStreamsPlugin;
