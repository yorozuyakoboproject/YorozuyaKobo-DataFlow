import { createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import {
  bytesToHex,
  cleanText,
  decodeBytes,
  definePlugin,
  encodeText,
  formatTimestamp,
  lineEndingBytes,
  parseHex,
  type DataPacket,
  type WidgetDefinition,
  type WidgetMountProps,
} from '@workbench/sdk';
import { mountSolid, StableSelect, useI18n, useSdkSignal } from '@workbench/ui-solid';

interface LogEntry {
  id: number;
  ts: string;
  dir: 'RX' | 'TX' | 'SYS';
  bytes: Uint8Array;
  text?: string;
  hexPreview?: string;
  textPreview?: string;
  isError?: boolean;
}

export interface TerminalWidgetConfig {
  logFormat: 'text' | 'hex';
  sendFormat: 'text' | 'hex';
  showTimestamp: boolean;
  autoScroll: boolean;
  lineEnding: 'none' | 'lf' | 'cr' | 'crlf';
  /** @deprecated Topology graph is now the single source of truth */
  boundSourceNodeId?: string;
  /** @deprecated Topology graph is now the single source of truth */
  boundTargetNodeId?: string;
}

const MAX_ENTRIES = 5000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const VISIBLE_WINDOW = 60;
const MAX_DISPLAY_BYTES_HEX = 128;
const MAX_DISPLAY_BYTES_TEXT = 512;

function hasSelectionInside(el: HTMLElement | undefined): boolean {
  if (!el || typeof window === 'undefined') return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return false;
  return Boolean(sel.anchorNode && el.contains(sel.anchorNode));
}

function TerminalView(props: WidgetMountProps<TerminalWidgetConfig>) {
  const graph = useSdkSignal(props.ctx.flow.graph);
  const cfg = useSdkSignal(props.config);
  const { tx, label, lang } = useI18n(props.ctx);

  const lineEndingOptions = createMemo(() => [
    { value: 'none', label: tx('无换行', 'No EOL') },
    { value: 'lf', label: 'LF (\\n)' },
    { value: 'cr', label: 'CR (\\r)' },
    { value: 'crlf', label: 'CRLF (\\r\\n)' },
  ]);

  const [entries, setEntries] = createSignal<LogEntry[]>([]);
  const [totalStored, setTotalStored] = createSignal(0);
  const [rxBytes, setRxBytes] = createSignal(0);
  const [txBytes, setTxBytes] = createSignal(0);
  const [sendText, setSendText] = createSignal('');
  const [sendError, setSendError] = createSignal('');

  let viewportEl: HTMLDivElement | undefined;
  let seq = 0;
  let buffer: LogEntry[] = [];
  let bufferedBytes = 0;
  let pendingQueue: LogEntry[] = [];
  let rxDelta = 0;
  let txDelta = 0;
  let rafScheduled = false;

  const flushToUi = () => {
    rafScheduled = false;
    if (pendingQueue.length === 0) return;
    for (const item of pendingQueue) {
      buffer.push(item);
      bufferedBytes += item.bytes.byteLength;
    }
    pendingQueue = [];
    let dropCount = 0;
    while (
      buffer.length - dropCount > MAX_ENTRIES ||
      (bufferedBytes > MAX_BUFFER_BYTES && buffer.length - dropCount > 1)
    ) {
      bufferedBytes -= buffer[dropCount].bytes.byteLength;
      dropCount += 1;
    }
    if (dropCount > 0) {
      buffer = buffer.slice(dropCount);
    }
    if (rxDelta > 0) {
      setRxBytes((v) => v + rxDelta);
      rxDelta = 0;
    }
    if (txDelta > 0) {
      setTxBytes((v) => v + txDelta);
      txDelta = 0;
    }
    setTotalStored(buffer.length);

    // Pause DOM replacement while user is actively selecting text in the log viewport
    if (!hasSelectionInside(viewportEl)) {
      setEntries(buffer.slice(-VISIBLE_WINDOW));
      if (cfg().autoScroll && viewportEl) {
        viewportEl.scrollTop = viewportEl.scrollHeight;
      }
    }
  };

  const pushEntry = (dir: 'RX' | 'TX' | 'SYS', bytes: Uint8Array, text?: string, isError = false) => {
    pendingQueue.push({
      id: ++seq,
      ts: formatTimestamp(),
      dir,
      bytes,
      text,
      isError,
    });
    if (dir === 'RX') rxDelta += bytes.byteLength;
    if (dir === 'TX') txDelta += bytes.byteLength;
    if (!rafScheduled) {
      rafScheduled = true;
      requestAnimationFrame(flushToUi);
    }
  };

  const handlePacket = (packet: DataPacket) => {
    if (packet.kind === 'bytes' && packet.payload instanceof Uint8Array) {
      // Lazy decode on display only — zero TextDecoder/regex work in hot RX path!
      pushEntry('RX', packet.payload);
    } else if (packet.kind === 'text' && typeof packet.payload === 'string') {
      const bytes = encodeText(packet.payload);
      pushEntry('RX', bytes, cleanText(packet.payload));
    } else if (packet.kind === 'json') {
      const str = JSON.stringify(packet.payload);
      pushEntry('RX', encodeText(str), str);
    }
  };

  onMount(() => {
    const unsub = props.onPacket('rx', handlePacket);
    onCleanup(unsub);
  });

  const displayContent = (entry: LogEntry): string => {
    if (entry.dir === 'SYS') return entry.text ?? '';
    if (cfg().logFormat === 'hex') {
      if (entry.hexPreview === undefined) {
        if (entry.bytes.byteLength > MAX_DISPLAY_BYTES_HEX) {
          entry.hexPreview = `${bytesToHex(entry.bytes.subarray(0, MAX_DISPLAY_BYTES_HEX))} … (+${(entry.bytes.byteLength - MAX_DISPLAY_BYTES_HEX).toLocaleString()} B)`;
        } else {
          entry.hexPreview = bytesToHex(entry.bytes);
        }
      }
      return entry.hexPreview;
    }
    if (entry.textPreview === undefined) {
      if (entry.text !== undefined) {
        entry.textPreview = entry.text.length > MAX_DISPLAY_BYTES_TEXT
          ? `${entry.text.slice(0, MAX_DISPLAY_BYTES_TEXT)} … (+${(entry.text.length - MAX_DISPLAY_BYTES_TEXT).toLocaleString()} chars)`
          : entry.text;
      } else if (entry.bytes.byteLength > MAX_DISPLAY_BYTES_TEXT) {
        entry.textPreview = `${decodeBytes(entry.bytes.subarray(0, MAX_DISPLAY_BYTES_TEXT))} … (+${(entry.bytes.byteLength - MAX_DISPLAY_BYTES_TEXT).toLocaleString()} B)`;
      } else {
        entry.textPreview = decodeBytes(entry.bytes);
      }
    }
    return entry.textPreview;
  };

  const handleSend = (e?: Event) => {
    e?.preventDefault();
    setSendError('');
    const raw = sendText();
    if (!raw.trim()) {
      setSendError(tx('请输入要发送的数据。', 'Enter data to send.'));
      return;
    }
    try {
      const bytes = cfg().sendFormat === 'hex'
        ? parseHex(raw)
        : encodeText(raw + lineEndingBytes(cfg().lineEnding));
      if (bytes.byteLength === 0) {
        setSendError(tx('没有可发送的数据。', 'Nothing to send.'));
        return;
      }
      const text = cfg().sendFormat === 'hex' ? bytesToHex(bytes) : decodeBytes(bytes);
      pushEntry('TX', bytes, text);
      props.emit('tx', 'bytes', bytes);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopy = async () => {
    const out = buffer.map((e) => (cfg().showTimestamp ? `${e.ts}  ${e.dir}  ${displayContent(e)}` : displayContent(e))).join('\n');
    try {
      await navigator.clipboard.writeText(out);
      props.ctx.ui.showToast(tx(`已复制 ${buffer.length} 条日志`, `Copied ${buffer.length} log entries`));
    } catch {
      props.ctx.ui.showToast(tx('复制失败', 'Copy failed'), true);
    }
  };

  const handleExport = () => {
    const out = buffer.map((e) => `${e.ts}  ${e.dir}  ${displayContent(e)}`).join('\n');
    const blob = new Blob([out], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `workbench-log-${Date.now()}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 500);
    props.ctx.ui.showToast(tx('日志已导出 TXT', 'Exported log to TXT'));
  };

  const handleClear = () => {
    buffer = [];
    bufferedBytes = 0;
    pendingQueue = [];
    setEntries([]);
    setTotalStored(0);
    setRxBytes(0);
    setTxBytes(0);
  };

  const routeLabel = createMemo(() => {
    lang();
    const g = graph();
    const nodeMap = new Map(g.nodes.map((n) => [n.id, label(n.title)]));
    const rxEdges = g.edges.filter((e) => e.toNodeId === props.nodeId && e.toPort === 'rx');
    const txEdges = g.edges.filter((e) => e.fromNodeId === props.nodeId && e.fromPort === 'tx');
    const rxText =
      rxEdges.length === 0
        ? tx('未连', 'None')
        : rxEdges.length === 1
          ? `${nodeMap.get(rxEdges[0].fromNodeId) ?? rxEdges[0].fromNodeId}.${rxEdges[0].fromPort}`
          : tx(`${rxEdges.length} 路`, `${rxEdges.length} links`);
    const txText =
      txEdges.length === 0
        ? tx('未连', 'None')
        : txEdges.length === 1
          ? `${nodeMap.get(txEdges[0].toNodeId) ?? txEdges[0].toNodeId}.${txEdges[0].toPort}`
          : tx(`${txEdges.length} 路`, `${txEdges.length} links`);
    return `RX:${rxText} · TX:${txText}`;
  });

  return (
    <div class="wb-terminal">
      <div class="wb-toolbar-row">
        <div class="wb-segmented">
          <button
            type="button"
            class={cfg().logFormat === 'text' ? 'is-active' : ''}
            onClick={() => props.updateConfig({ logFormat: 'text' })}
          >
            {tx('文本', 'Text')}
          </button>
          <button
            type="button"
            class={cfg().logFormat === 'hex' ? 'is-active' : ''}
            onClick={() => props.updateConfig({ logFormat: 'hex' })}
          >
            HEX
          </button>
        </div>

        <label class="wb-inline-check">
          <input
            type="checkbox"
            checked={cfg().showTimestamp}
            onChange={(e) => props.updateConfig({ showTimestamp: e.currentTarget.checked })}
          />
          <span>{tx('时间戳', 'Timestamp')}</span>
        </label>

        <label class="wb-inline-check">
          <input
            type="checkbox"
            checked={cfg().autoScroll}
            onChange={(e) => props.updateConfig({ autoScroll: e.currentTarget.checked })}
          />
          <span>{tx('滚动', 'Scroll')}</span>
        </label>

        <div class="wb-spacer" />

        <button type="button" class="wb-btn-ghost" onClick={handleCopy}>{tx('复制', 'Copy')}</button>
        <button type="button" class="wb-btn-ghost" onClick={handleExport}>{tx('导出', 'Export')}</button>
        <button type="button" class="wb-btn-ghost" onClick={handleClear}>{tx('清空', 'Clear')}</button>
      </div>

      <div class="wb-log-viewport" ref={viewportEl}>
        <Show
          when={entries().length > 0}
          fallback={
            <div class="wb-empty">
              <strong>{tx('暂无数据', 'No Data')}</strong>
              <span>
                {tx(
                  '连接串口、或在下方发送指令（如 AMP=3 / FREQ=5）即可在日志中实时交互查看并划选复制。',
                  'Connect a serial port or send a command below (e.g. AMP=3 / FREQ=5) to inspect live logs.',
                )}
              </span>
            </div>
          }
        >
          <For each={entries()}>
            {(entry) => (
              <div class={`wb-log-line ${entry.isError ? 'is-error' : ''}`} data-dir={entry.dir}>
                <Show when={cfg().showTimestamp}>
                  <span class="wb-log-ts">{entry.ts}</span>
                </Show>
                <span class={`wb-dir-tag dir-${entry.dir.toLowerCase()}`}>{entry.dir}</span>
                <span class="wb-log-text">{displayContent(entry)}</span>
              </div>
            )}
          </For>
        </Show>
      </div>

      <div class="wb-terminal-stats">
        <span><i class="wb-dot rx" /> RX <b>{rxBytes().toLocaleString()}</b> B</span>
        <span><i class="wb-dot tx" /> TX <b>{txBytes().toLocaleString()}</b> B</span>
        <span class="wb-muted">{tx(`缓存 ${totalStored()} 条`, `${totalStored()} buffered`)}</span>
        <div class="wb-spacer" />
        <button
          type="button"
          class="wb-route-chip"
          title={tx('点击管理该终端的全部 RX / TX 端口连线', 'Manage RX / TX port routing for this terminal')}
          onClick={() => props.ctx.ui.openNodeRouting(props.nodeId)}
        >
          ⇄ {routeLabel()}
        </button>
      </div>

      <form class="wb-send-box" onSubmit={handleSend}>
        <div class="wb-toolbar-row">
          <div class="wb-segmented">
            <button
              type="button"
              class={cfg().sendFormat === 'text' ? 'is-active' : ''}
              onClick={() => props.updateConfig({ sendFormat: 'text' })}
            >
              {tx('文本发送', 'Text TX')}
            </button>
            <button
              type="button"
              class={cfg().sendFormat === 'hex' ? 'is-active' : ''}
              onClick={() => props.updateConfig({ sendFormat: 'hex' })}
            >
              {tx('HEX发送', 'HEX TX')}
            </button>
          </div>
          <Show when={cfg().sendFormat === 'text'}>
            <StableSelect
              class="wb-mini-select"
              ariaLabel={tx('追加换行符', 'Append line ending')}
              value={cfg().lineEnding}
              options={lineEndingOptions()}
              onChange={(v) => props.updateConfig({ lineEnding: v as TerminalWidgetConfig['lineEnding'] })}
            />
          </Show>
        </div>

        <div class="wb-send-input-row">
          <textarea
            rows={2}
            value={sendText()}
            placeholder={
              cfg().sendFormat === 'hex'
                ? '48 65 6C 6C 6F'
                : tx('输入指令（如 AMP=2.5 或 FREQ=4），Ctrl+Enter 发送…', 'Enter command (e.g. AMP=2.5 or FREQ=4), Ctrl+Enter to send…')
            }
            onInput={(e) => {
              setSendText(e.currentTarget.value);
              setSendError('');
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') handleSend(e);
            }}
          />
          <button type="submit" class="wb-btn-primary">{tx('发送', 'Send')}</button>
        </div>
        <Show when={sendError()}>
          <div class="wb-inline-error">{sendError()}</div>
        </Show>
      </form>
    </div>
  );
}

export const terminalWidgetDefinition: WidgetDefinition<TerminalWidgetConfig> = {
  type: 'terminal',
  title: '数据日志 & 发送终端',
  description: 'rAF 节流防卡死的文本/HEX 日志与双向发送终端控件。',
  renderSurface: 'dom',
  ports: [
    { id: 'rx', label: '接收日志输入', description: '可接入字节、文本或 JSON 流；允许请求-响应合法回环', direction: 'in', kinds: ['bytes', 'text', 'json'], allowLoopback: true },
    { id: 'tx', label: '发送字节输出', description: '用户点击发送或按 Ctrl+Enter 时输出的字节流', direction: 'out', kinds: ['bytes'] },
  ],
  defaultConfig: {
    logFormat: 'text',
    sendFormat: 'text',
    showTimestamp: true,
    autoScroll: true,
    lineEnding: 'lf',
  },
  defaultSize: { colSpan: 12, rowSpan: 2, heightPx: 380 },
  mount: mountSolid(TerminalView),
};

export const widgetTerminalPlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.widget-terminal',
    name: '终端日志与发送器控件',
    version: '1.0.0',
    description: '支持文本/HEX 日志、导出和双向命令下发的终端控件插件。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    contributes: { widgets: [terminalWidgetDefinition.type] },
    docs: {
      summary: '高吞吐防卡死的文本 / HEX 双向收发终端，支持毫秒时间戳、划选保护、一键复制导出与快捷绑定任意数据源。',
      usage: [
        '### 核心功能',
        '- **rAF 节流视口**：高频数据按浏览器刷新帧合并渲染，内存缓冲保留最新 5,000 条、视口仅渲染最新 160 条，避免 DOM 爆炸。',
        '- **划选保护**：当你在日志区用鼠标划选文本时，终端会自动暂停滚动刷新，确保精准选中复制。',
        '- **双向绑定**：通过顶部 `RX源` 和底部 `TX →` 下拉框可一键建边，也可在拓扑视图里自由连向多个设备。',
      ].join('\n'),
      examples: [
        {
          title: '文本指令快捷发送',
          description: '在发送框输入文本后按 `Ctrl + Enter`（macOS 为 `⌘ + Enter`）立刻发送并记录 TX 日志：',
          snippet: 'AMP=2.5',
        },
        {
          title: 'HEX 原始字节发送',
          description: '切到「HEX发送」后支持空格、逗号或连续偶数字节输入：',
          snippet: 'A5 5A 01 00 00 00',
        },
      ],
      notes: [
        '不可见控制字符（如 `0x00`、`0x07`）在文本模式下会自动转义为 `\\x00` 形式显示，并保留 `CR`/`LF` 换行。',
        '若需查看二进制浮点流原始字节，请在顶栏将日志显示格式切换为 `HEX`。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'pluginName.wb.plugin.widget-terminal': '终端日志与发送器控件',
      'pluginSummary.wb.plugin.widget-terminal': '高吞吐防卡死的文本 / HEX 双向收发终端，支持毫秒时间戳、划选保护、一键复制导出。',
      'widgetDef.terminal': '数据日志 & 发送终端',
      'nodeDef.widget.terminal': '数据日志 & 发送终端',
      'port.widget.terminal.rx': '接收日志输入',
      'port.widget.terminal.tx': '发送字节输出',
      'portDesc.widget.terminal.rx': '可接入字节、文本或 JSON 流；允许请求-响应合法回环',
      'portDesc.widget.terminal.tx': '用户点击发送或按 Ctrl+Enter 时输出的字节流',
    });
    ctx.registerI18n('en-US', {
      'pluginName.wb.plugin.widget-terminal': 'Data Log & TX Terminal Widget',
      'pluginSummary.wb.plugin.widget-terminal': 'rAF-throttled text/HEX duplex terminal with timestamps, selection lock, copy, and export.',
      'widgetDef.terminal': 'Data Log & TX Terminal',
      'nodeDef.widget.terminal': 'Data Log & TX Terminal',
      'port.widget.terminal.rx': 'RX Log IN',
      'port.widget.terminal.tx': 'TX Bytes OUT',
      'portDesc.widget.terminal.rx': 'Accepts bytes, text, or JSON streams (supports request-response loopback)',
      'portDesc.widget.terminal.tx': 'Byte stream emitted on Send or Ctrl+Enter',
    });
    ctx.registerWidget(terminalWidgetDefinition);
  },
});

export default widgetTerminalPlugin;
