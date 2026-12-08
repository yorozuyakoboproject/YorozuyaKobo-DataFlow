import {
  crc16,
  definePlugin,
  isEnglishLang,
  localizeKnownText,
  type DataPacket,
  type Disposable,
  type NodeDefinition,
  type PluginContext,
  type TransportCardSlotPayload,
} from '@workbench/sdk';

export const LOOPBACK_FRAME_SIZE = 64;
export const BAUD_TEST_MIN = 9600;
export const BAUD_TEST_RESOLUTION = 9600;
export const MAX_BAUD_RATE = 4294967295;
export const LOOPBACK_ECHO_TIMEOUT_MS = 1000;

export interface ParsedLoopbackFrame {
  sequence: number;
  bytes: number;
  valid: boolean;
}

export interface BaudSearchState {
  maximum: number;
  passed: number | null;
  failed: number | null;
}

export function encodeLoopbackFrame(sequence: number, frameSize = LOOPBACK_FRAME_SIZE): Uint8Array {
  const payloadLength = Math.max(1, frameSize - 9);
  const frame = new Uint8Array(frameSize);
  frame[0] = 0xa5;
  frame[1] = 0x5a;
  frame[2] = sequence & 0xff;
  frame[3] = (sequence >>> 8) & 0xff;
  frame[4] = (sequence >>> 16) & 0xff;
  frame[5] = (sequence >>> 24) & 0xff;
  frame[6] = payloadLength;
  for (let index = 0; index < payloadLength; index += 1) {
    frame[7 + index] = (sequence + index) & 0xff;
  }
  const checksum = crc16(frame.subarray(2, 7 + payloadLength));
  frame[7 + payloadLength] = checksum & 0xff;
  frame[8 + payloadLength] = checksum >>> 8;
  return frame;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

export function parseLoopbackFrames(
  buffer: Uint8Array,
  frameSize = LOOPBACK_FRAME_SIZE,
): { frames: ParsedLoopbackFrame[]; remainder: Uint8Array; discardedBytes: number } {
  const frames: ParsedLoopbackFrame[] = [];
  let offset = 0;
  let discardedBytes = 0;
  while (buffer.length - offset >= 2) {
    if (buffer[offset] !== 0xa5 || buffer[offset + 1] !== 0x5a) {
      offset += 1;
      discardedBytes += 1;
      continue;
    }
    if (buffer.length - offset < frameSize) break;
    const frame = buffer.subarray(offset, offset + frameSize);
    const payloadLength = frame[6];
    if (payloadLength !== frameSize - 9) {
      offset += 2;
      discardedBytes += 2;
      continue;
    }
    const expected = frame[7 + payloadLength] | (frame[8 + payloadLength] << 8);
    const actual = crc16(frame.subarray(2, 7 + payloadLength));
    const sequence = readUint32(frame, 2);
    let payloadValid = true;
    for (let index = 0; index < payloadLength; index += 1) {
      if (frame[7 + index] !== ((sequence + index) & 0xff)) {
        payloadValid = false;
        break;
      }
    }
    frames.push({ sequence, bytes: frameSize, valid: expected === actual && payloadValid });
    offset += frameSize;
  }
  return { frames, remainder: buffer.slice(offset), discardedBytes };
}

export function createBaudSearch(maximum: number): BaudSearchState {
  if (!Number.isSafeInteger(maximum) || maximum < BAUD_TEST_MIN || maximum > MAX_BAUD_RATE) {
    throw new Error('换算后的测速上限须为 9,600 至 4,294,967,295 之间的整数。');
  }
  return { maximum, passed: null, failed: null };
}

export function nextBaudTestRate(search: BaudSearchState): number | null {
  if (search.passed === search.maximum || search.failed === BAUD_TEST_MIN) return null;
  if (search.passed === null) return BAUD_TEST_MIN;
  if (search.failed === null) return search.maximum;
  const gap = search.failed - search.passed;
  if (gap <= BAUD_TEST_RESOLUTION) return null;
  return search.passed + Math.floor(gap / 2);
}

export interface LoopbackStats {
  running: boolean;
  sent: number;
  received: number;
  errors: number;
  errorRate: number;
}

export interface LoopbackNodeConfig {
  frameSize: number;
  intervalMs: number;
  baudTestCeiling: number;
}

export const loopbackNodeDefinition: NodeDefinition<LoopbackNodeConfig> = {
  type: 'tool.loopback',
  category: 'processor',
  title: '回环校验 & 测速工具',
  description: '持续发送带 CRC16 校验的回环帧并统计误码率，支持显式允许硬件回环。',
  preferredRuntime: 'main',
  ports: [
    { id: 'tx', label: '测试帧输出', description: '持续生成的 64 字节带序号与 CRC16 校验测试帧', direction: 'out', kinds: ['bytes'] },
    { id: 'rx', label: '回显帧输入', description: '硬件回传字节流（显式允许合法回环，用于逐帧比对误码）', direction: 'in', kinds: ['bytes'], allowLoopback: true },
    { id: 'stats', label: '误码率统计', description: '实时输出 { running, sent, received, errors, errorRate } JSON 统计', direction: 'out', kinds: ['json'] },
  ],
  defaultConfig: {
    frameSize: LOOPBACK_FRAME_SIZE,
    intervalMs: 10,
    baudTestCeiling: 100000000,
  },
  createInstance(ctx) {
    let running = false;
    let sequence = 0;
    let rxBuffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    const pendingFrames = new Map<number, number>();
    let sent = 0;
    let received = 0;
    let errors = 0;
    let timer: ReturnType<typeof setInterval> | null = null;

    const getStats = (): LoopbackStats => ({
      running,
      sent,
      received,
      errors,
      errorRate: sent > 0 ? errors / sent : 0,
    });

    const expirePending = () => {
      const cutoff = Date.now() - LOOPBACK_ECHO_TIMEOUT_MS;
      const frameSize = ctx.config().frameSize;
      for (const [seq, ts] of pendingFrames) {
        if (ts > cutoff) break;
        pendingFrames.delete(seq);
        errors += frameSize;
      }
    };

    let lastStatusTs = 0;

    const publishStats = (force = false) => {
      const stats = getStats();
      ctx.emit('stats', 'json', stats);
      if (running) {
        const now = Date.now();
        if (!force && now - lastStatusTs < 200) return;
        lastStatusTs = now;
        ctx.setStatus({
          state: 'running',
          label: `误码 ${(stats.errorRate * 100).toFixed(2)}%`,
          detail: `TX ${sent}B / RX ${received}B`,
        });
      }
    };

    const start = () => {
      if (running) return;
      running = true;
      sequence = 0;
      rxBuffer = new Uint8Array(0);
      pendingFrames.clear();
      sent = 0;
      received = 0;
      errors = 0;
      const cfg = ctx.config();
      timer = setInterval(() => {
        if (!running) return;
        expirePending();
        const seq = sequence++ >>> 0;
        const frame = encodeLoopbackFrame(seq, cfg.frameSize);
        pendingFrames.set(seq, Date.now());
        sent += frame.byteLength;
        ctx.emit('tx', 'bytes', frame);
        publishStats();
      }, Math.max(1, cfg.intervalMs));
      publishStats(true);
    };

    const stop = () => {
      running = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      expirePending();
      const stats = getStats();
      ctx.emit('stats', 'json', stats);
      ctx.setStatus({ state: 'idle', label: '未运行', detail: `上次误码 ${(stats.errorRate * 100).toFixed(2)}%` });
    };

    return {
      onInput(portId: string, packet: DataPacket) {
        if (portId !== 'rx' || packet.kind !== 'bytes' || !(packet.payload instanceof Uint8Array)) return;
        if (!running && pendingFrames.size === 0) return;
        const bytes = packet.payload;
        received += bytes.byteLength;
        const merged = new Uint8Array(rxBuffer.byteLength + bytes.byteLength);
        merged.set(rxBuffer);
        merged.set(bytes, rxBuffer.byteLength);
        const parsed = parseLoopbackFrames(merged, ctx.config().frameSize);
        rxBuffer = parsed.remainder;
        expirePending();

        for (const frame of parsed.frames) {
          if (!pendingFrames.has(frame.sequence)) continue;
          if (!frame.valid) {
            if (frame.sequence === pendingFrames.keys().next().value) {
              pendingFrames.delete(frame.sequence);
              errors += frame.bytes;
            }
            continue;
          }
          for (const seq of pendingFrames.keys()) {
            pendingFrames.delete(seq);
            if (seq === frame.sequence) break;
            errors += ctx.config().frameSize;
          }
        }
        publishStats();
      },
      start,
      stop,
      dispose: stop,
      invoke(action: string) {
        if (action === 'toggle') {
          if (running) stop();
          else start();
          return running;
        }
        if (action === 'getStats') return getStats();
        throw new Error(`Unsupported loopback action: ${action}`);
      },
    };
  },
};

export function findDuplexBytePorts(
  def: NodeDefinition,
): { rxPort: string; txPort: string } | null {
  if (def.category !== 'transport') return null;
  const rx = def.ports.find((p) => p.direction === 'out' && p.kinds.includes('bytes'));
  const tx = def.ports.find(
    (p) => p.direction === 'in' && p.kinds.includes('bytes') && !p.kinds.includes('event'),
  );
  if (!rx || !tx) return null;
  return { rxPort: rx.id, txPort: tx.id };
}

export function isDuplexByteTransport(def: NodeDefinition): boolean {
  return findDuplexBytePorts(def) !== null;
}

export function findAttachedLoopbackNode(ctx: PluginContext, transportNodeId: string) {
  const g = ctx.flow.graph();
  const candidates = g.nodes.filter((n) => n.type === loopbackNodeDefinition.type);
  for (const lb of candidates) {
    const sendsTo = g.edges.some((e) => e.fromNodeId === lb.id && e.fromPort === 'tx' && e.toNodeId === transportNodeId);
    const receivesFrom = g.edges.some((e) => e.fromNodeId === transportNodeId && e.toNodeId === lb.id && e.toPort === 'rx');
    if (sendsTo && receivesFrom) return lb;
  }
  return null;
}

export async function toggleTransportLoopback(ctx: PluginContext, transportNodeId: string): Promise<boolean> {
  const g = ctx.flow.graph();
  const target = g.nodes.find((n) => n.id === transportNodeId);
  const targetDef = target ? ctx.flow.nodeDefinitions().find((d) => d.type === target.type) : undefined;
  const ports = targetDef ? findDuplexBytePorts(targetDef) : null;
  if (!target || !ports) {
    throw new Error('当前数据源不支持双工字节回环自检');
  }

  const existing = findAttachedLoopbackNode(ctx, transportNodeId);
  const existingStatus = existing ? (ctx.flow.getNodeStatus(existing.id)?.() ?? existing.status) : null;
  if (existing && existingStatus?.state === 'running') {
    await ctx.flow.stopNode(existing.id);
    if (existing.autoCreated) {
      await ctx.flow.removeNodeAsync(existing.id);
    }
    return false;
  }

  let lbId = existing?.id;
  if (!lbId) {
    const created = ctx.flow.addNode(loopbackNodeDefinition.type, {
      title: `回环自检 · ${target.title}`,
      x: Math.max(240, target.x + 260),
      y: Math.max(24, target.y + 80),
      autoCreated: true,
    });
    lbId = created.id;
    const managedBy = `loopback:${transportNodeId}`;
    ctx.flow.connect({
      fromNodeId: lbId,
      fromPort: 'tx',
      toNodeId: transportNodeId,
      toPort: ports.txPort,
      policy: 'bounded-fifo',
      managedBy,
    });
    ctx.flow.connect({
      fromNodeId: transportNodeId,
      fromPort: ports.rxPort,
      toNodeId: lbId,
      toPort: 'rx',
      policy: 'bounded-fifo',
      managedBy,
    });
  }

  await ctx.flow.startNode(lbId);
  return true;
}

function mountNestedLoopbackSlot(
  container: HTMLElement,
  props: { ctx: PluginContext; payload?: TransportCardSlotPayload },
): Disposable {
  container.replaceChildren();
  const payload = props.payload;
  if (!payload) return () => {};

  const details = document.createElement('details');
  details.className = 'wb-nested-tool';

  const summary = document.createElement('summary');
  summary.className = 'wb-nested-tool-summary';
  const titleSpan = document.createElement('span');
  titleSpan.textContent = '回环误码自检';
  const rightBox = document.createElement('span');
  rightBox.className = 'wb-nested-tool-meta';
  const statusPill = document.createElement('span');
  statusPill.className = 'wb-status-pill state-idle';
  statusPill.textContent = '未运行';
  rightBox.append(statusPill);
  summary.append(titleSpan, rightBox);

  const body = document.createElement('div');
  body.className = 'wb-nested-tool-body';

  const hint = document.createElement('p');
  hint.className = 'wb-muted';
  hint.textContent = 'TX/RX 短接或设备原样回传时，按需挂载 64B CRC16 测试流实时测误码率。';

  const statLine = document.createElement('div');
  statLine.className = 'wb-nested-tool-stat wb-mono';

  const actions = document.createElement('div');
  actions.className = 'wb-nested-tool-actions';

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'wb-btn-secondary wb-full';
  toggleBtn.textContent = '开启回环自检';
  toggleBtn.addEventListener('click', () => {
    void toggleTransportLoopback(props.ctx, payload.nodeId)
      .then((started) => {
        const en = isEnglishLang(props.ctx.ui.language());
        props.ctx.ui.showToast(
          started
            ? (en ? 'Mounted and started loopback self-test' : '已按需挂载并开启回环自检')
            : (en ? 'Stopped loopback self-test and cleaned up node' : '已停止回环自检并回收托管节点'),
        );
      })
      .catch((err) => {
        props.ctx.ui.showToast(err instanceof Error ? err.message : String(err), true);
      });
  });

  const helpBtn = document.createElement('button');
  helpBtn.type = 'button';
  helpBtn.className = 'wb-icon-btn';
  helpBtn.title = '查看回环校验插件说明';
  helpBtn.textContent = '?';
  helpBtn.addEventListener('click', () => {
    props.ctx.ui.openPluginDocs('wb.plugin.tool-loopback');
  });

  actions.append(toggleBtn, helpBtn);
  body.append(hint, statLine, actions);
  details.append(summary, body);
  container.append(details);

  let activeStatusUnsub: Disposable | null = null;
  let watchedLbId: string | null = null;

  const renderStatus = (lbId: string | null) => {
    const en = isEnglishLang(props.ctx.ui.language());
    titleSpan.textContent = en ? 'Loopback BER Test' : '回环误码自检';
    hint.textContent = en
      ? 'Short TX/RX or echo data back to run a live 64B CRC16 bit-error-rate test.'
      : 'TX/RX 短接或设备原样回传时，按需挂载 64B CRC16 测试流实时测误码率。';
    helpBtn.title = en ? 'View loopback plugin docs' : '查看回环校验插件说明';
    const st = lbId ? props.ctx.flow.getNodeStatus(lbId)?.() : undefined;
    const running = st?.state === 'running';
    statusPill.className = `wb-status-pill state-${st?.state ?? 'idle'}`;
    statusPill.textContent = st?.label ? localizeKnownText(props.ctx.ui, st.label) : (en ? 'Idle' : '未运行');
    statLine.textContent = st?.detail ?? '';
    statLine.style.display = st?.detail ? 'block' : 'none';
    toggleBtn.textContent = running ? (en ? 'Stop Loopback Test' : '停止回环自检') : (en ? 'Start Loopback Test' : '开启回环自检');
    if (running && !details.open) details.open = true;
  };

  const syncUi = () => {
    const lb = findAttachedLoopbackNode(props.ctx, payload.nodeId);
    const nextId = lb?.id ?? null;
    if (nextId !== watchedLbId) {
      activeStatusUnsub?.();
      activeStatusUnsub = null;
      watchedLbId = nextId;
      if (nextId) {
        const sig = props.ctx.flow.getNodeStatus(nextId);
        if (sig) {
          activeStatusUnsub = sig.subscribe(() => renderStatus(nextId));
        }
      }
    }
    renderStatus(nextId);
  };

  syncUi();
  const unsub = props.ctx.flow.graph.subscribe(syncUi);
  const unsubLang = props.ctx.ui.language.subscribe(() => renderStatus(watchedLbId));
  return () => {
    unsub();
    unsubLang();
    activeStatusUnsub?.();
    activeStatusUnsub = null;
    container.replaceChildren();
  };
}

export const toolLoopbackPlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.tool-loopback',
    name: '回环校验与二分测速工具',
    version: '1.1.0',
    description: '基于上下文嵌套插槽，自动嵌入任意双工字节传输源（串口 / TCP / BLE 等）的 CRC16 回环自检插件。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    contributes: {
      nodes: [loopbackNodeDefinition.type],
      slots: ['transport.card.tools'],
    },
    docs: {
      summary: '面向任意双工字节传输链路（Web Serial 串口、未来 TCP/BLE 插件等）的插件嵌套式回环校验工具，平时折叠在传输源卡片底部、按需挂载托管拓扑节点，停止后自动回收。',
      usage: [
        '### 插件嵌套与按需使用',
        '1. 本插件通过 `transport.card.tools` 上下文插槽按端口能力自动匹配所有具备双工字节收发（`in: bytes` + `out: bytes`）的传输源卡片（如 Web Serial 串口或任意第三方 TCP / BLE 插件）。',
        '2. 用跳线帽将串口 **TX 与 RX 短接**（或让设备原样回传），展开传输卡片底部的 **▸ 回环误码自检** 并点击 **开启回环自检**。',
        '3. 开启时自动在拓扑中按需创建托管回环节点并闭环连线；停止时自动清理托管节点，平时零多余连线。也可在拓扑视图手动添加 `tool.loopback` 节点做复杂编排。',
      ].join('\n'),
      protocol: [
        '回环帧固定 64 字节结构（小端序）：',
        '[0..1]   帧头: 0xA5 0x5A',
        '[2..5]   序号: uint32 sequence (递增)',
        '[6]      载荷长度: 55 (frameSize - 9)',
        '[7..61]  递增载荷: (sequence + i) & 0xFF',
        '[62..63] 校验码: CRC16-CCITT (poly 0x1021, init 0xFFFF, 覆盖 bytes[2..61])',
      ].join('\n'),
      examples: [
        {
          title: '观察误码统计 JSON 流',
          description: '在拓扑视图把 `回环校验工具.误码率统计` 端口连到「数据日志 & 发送终端」，即可逐帧记录每次统计的 JSON 明细。',
        },
      ],
      notes: [
        '若发出测试帧超过 1 秒仍未收到有效回显，该帧字节会被计入错误数。',
        '`rx` 端口显式声明了 `allowLoopback: true`，允许硬件闭环数据通过内核防环路守卫。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'pluginName.wb.plugin.tool-loopback': '回环校验与二分测速工具',
      'pluginSummary.wb.plugin.tool-loopback': '面向任意双工字节传输链路的插件嵌套式回环校验工具，按需挂载托管节点、停止自动回收。',
      'nodeDef.tool.loopback': '双工回环自检',
      'port.tool.loopback.tx': '测试帧发出',
      'port.tool.loopback.rx': '回环字节输入',
      'port.tool.loopback.stats': '误码率统计',
    });
    ctx.registerI18n('en-US', {
      'pluginName.wb.plugin.tool-loopback': 'Loopback BER & Throughput Tool',
      'pluginSummary.wb.plugin.tool-loopback': 'Contextual nested CRC16 loopback self-test plugin for any duplex byte transport.',
      'nodeDef.tool.loopback': 'Duplex Loopback',
      'port.tool.loopback.tx': 'Test Frames OUT',
      'port.tool.loopback.rx': 'Loopback RX',
      'port.tool.loopback.stats': 'BER Stats JSON',
    });
    ctx.registerNode(loopbackNodeDefinition);
    ctx.registerSlot<TransportCardSlotPayload>({
      id: 'wb.slot.loopback-transport-tool',
      slot: 'transport.card.tools',
      order: 20,
      when: (payload) => Boolean(payload && isDuplexByteTransport(payload.definition)),
      mount: mountNestedLoopbackSlot,
    });
  },
});

export default toolLoopbackPlugin;
