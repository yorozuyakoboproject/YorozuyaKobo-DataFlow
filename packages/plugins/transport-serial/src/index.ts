import {
  definePlugin,
  encodeText,
  isEnglishLang,
  type DataPacket,
  type Disposable,
  type NodeDefinition,
  type NodeRuntimeStatus,
  type PluginContext,
  type ReadonlySignal,
} from '@workbench/sdk';

export const MAX_BAUD_RATE = 4294967295;
export const BAUD_UNITS = [1, 1000, 1000000] as const;
export const SERIAL_OPERATION_TIMEOUT_MS = 2000;
export const SERIAL_STOP_TIMEOUT_MS = 1000;
export const SERIAL_TX_MAX_QUEUE_BYTES = 256 * 1024;
export const SERIAL_TX_MAX_QUEUE_CHUNKS = 256;

export function parseBaudRate(value: string | number, unit: string | number = '1'): number {
  const multiplier = Number(unit);
  const scaled = Number(value) * multiplier;
  const baudRate = Math.round(scaled);
  if (
    !(BAUD_UNITS as readonly number[]).includes(multiplier) ||
    !Number.isSafeInteger(baudRate) ||
    baudRate < 1 ||
    baudRate > MAX_BAUD_RATE ||
    Math.abs(scaled - baudRate) > Number.EPSILON * Math.max(1, Math.abs(scaled))
  ) {
    throw new Error('换算后的波特率须为 1 至 4,294,967,295 之间的整数。');
  }
  return baudRate;
}

export interface SerialOutputSignals {
  dataTerminalReady?: boolean;
  requestToSend?: boolean;
  break?: boolean;
}

export interface SerialInputSignals {
  dataCarrierDetect?: boolean;
  clearToSend?: boolean;
  ringIndicator?: boolean;
  dataSetReady?: boolean;
}

export interface SerialOpenOptions {
  baudRate: number;
  dataBits?: number;
  stopBits?: number;
  parity?: string;
  flowControl?: string;
  bufferSize?: number;
}

export interface SerialPortLike {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  open(options: SerialOpenOptions): Promise<void>;
  close(): Promise<void>;
  getInfo?(): { usbVendorId?: number; usbProductId?: number; bluetoothServiceClassId?: string };
  setSignals?(signals: SerialOutputSignals): Promise<void>;
  getSignals?(): Promise<SerialInputSignals>;
}

export interface SerialNodeConfig {
  baudRate: number;
  customBaud: string;
  customBaudUnit: string;
  dataBits: 7 | 8;
  stopBits: 1 | 2;
  parity: 'none' | 'even' | 'odd';
  flowControl: 'none' | 'hardware';
  bufferSize: number;
  batchMs: number;
  dtr: boolean;
  rts: boolean;
  breakSignal: boolean;
}

export function formatSerialFrameSummary(cfg: Pick<SerialNodeConfig, 'dataBits' | 'parity' | 'stopBits' | 'flowControl'>): string {
  const p = cfg.parity === 'even' ? 'E' : cfg.parity === 'odd' ? 'O' : 'N';
  const base = `${cfg.dataBits ?? 8}${p}${cfg.stopBits ?? 1}`;
  return cfg.flowControl === 'hardware' ? `${base} · HW` : base;
}

interface PortStateMachine {
  state: 'idle' | 'opening' | 'open' | 'closing';
  chain: Promise<void>;
  activeNonExpired: number;
}

const portStates = new WeakMap<SerialPortLike, PortStateMachine>();

function getPortState(port: SerialPortLike): PortStateMachine {
  let st = portStates.get(port);
  if (!st) {
    st = { state: 'idle', chain: Promise.resolve(), activeNonExpired: 0 };
    portStates.set(port, st);
  }
  return st;
}

function makeTimeoutError(operation: string): Error {
  const err = new Error(`${operation}超时，请重新连接设备；若仍无响应，请重新插拔设备。`);
  err.name = 'TimeoutError';
  return err;
}

async function withTimeout<T>(task: Promise<T>, ms: number, operation: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(makeTimeoutError(operation)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function operatePort(
  port: SerialPortLike,
  operation: 'open' | 'close',
  options?: Parameters<SerialPortLike['open']>[0],
  timeoutMs = SERIAL_OPERATION_TIMEOUT_MS,
): Promise<void> {
  const sm = getPortState(port);
  // Reject overlapping calls while an active (non-timed-out) operation is still in progress.
  // Once a prior operation has timed out, a retry queues sequentially behind its reconciliation
  // so physical port.open() / port.close() calls NEVER interleave concurrently.
  if (sm.activeNonExpired > 0) {
    throw new Error('设备仍在处理上一次串口操作，请稍后重试或重新插拔设备。');
  }

  let timedOut = false;
  sm.activeNonExpired += 1;

  const opTask = sm.chain.catch(() => {}).then(async () => {
    // If this queued retry already timed out waiting for a wedged predecessor, skip executing it.
    if (timedOut) return;
    if (operation === 'open') {
      sm.state = 'opening';
      try {
        await port.open(options!);
        if (timedOut) {
          // Caller already timed out: deterministically close stale open with bounded timeout so chain never deadlocks!
          sm.state = 'closing';
          try {
            await withTimeout(port.close(), timeoutMs, '关闭超时残留串口');
          } catch {
            /* ignore wedged hardware close after timeout bound */
          }
          sm.state = 'idle';
        } else {
          sm.state = 'open';
        }
      } catch (err) {
        sm.state = 'idle';
        throw err;
      }
    } else {
      sm.state = 'closing';
      try {
        await port.close();
      } finally {
        sm.state = 'idle';
      }
    }
  });

  sm.chain = opTask.catch(() => {});

  try {
    await withTimeout(opTask, timeoutMs, operation === 'open' ? '打开串口' : '关闭串口');
  } catch (error) {
    timedOut = true;
    throw error;
  } finally {
    sm.activeNonExpired = Math.max(0, sm.activeNonExpired - 1);
  }
}

export function formatPortLabel(port: SerialPortLike | null, index = 0): string {
  if (!port) return '未选择设备';
  const info = port.getInfo?.() ?? {};
  const vid = info.usbVendorId != null ? `VID ${info.usbVendorId.toString(16).padStart(4, '0').toUpperCase()}` : '';
  const pid = info.usbProductId != null ? `PID ${info.usbProductId.toString(16).padStart(4, '0').toUpperCase()}` : '';
  const ids = [vid, pid].filter(Boolean).join(' · ');
  return ids || `串口设备 #${index + 1}`;
}

const BAUD_PRESET_VALUES = [
  { value: '9600', label: '9600' },
  { value: '19200', label: '19200' },
  { value: '38400', label: '38400' },
  { value: '57600', label: '57600' },
  { value: '115200', label: '115200' },
  { value: '230400', label: '230400' },
  { value: '460800', label: '460800' },
  { value: '921600', label: '921600' },
  { value: '2000000', label: '2000000' },
  { value: 'custom', label: '自定义' },
];

const BAUD_UNIT_OPTIONS = [
  { value: '1', label: 'baud' },
  { value: '1000', label: 'k' },
  { value: '1000000', label: 'M' },
];

function mountSerialControlPanel(
  container: HTMLElement,
  props: {
    nodeId: string;
    config: ReadonlySignal<SerialNodeConfig>;
    status: ReadonlySignal<NodeRuntimeStatus>;
    updateConfig: (patch: Partial<SerialNodeConfig>) => void;
    invoke: (action: string, payload?: unknown) => Promise<unknown>;
    ctx: PluginContext;
  },
): Disposable {
  container.replaceChildren();
  const root = document.createElement('div');
  root.className = 'wb-transport-panel';

  const field = document.createElement('div');
  field.className = 'wb-field';
  const lbl = document.createElement('label');
  lbl.textContent = '波特率';
  const presetSel = document.createElement('select');
  presetSel.setAttribute('aria-label', '波特率');
  for (const opt of BAUD_PRESET_VALUES) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    presetSel.append(o);
  }
  field.append(lbl, presetSel);

  const customRow = document.createElement('div');
  customRow.className = 'wb-field-row';
  const customInput = document.createElement('input');
  customInput.type = 'number';
  customInput.setAttribute('aria-label', '自定义波特率数值');
  const unitSel = document.createElement('select');
  unitSel.setAttribute('aria-label', '自定义波特率单位');
  for (const opt of BAUD_UNIT_OPTIONS) {
    const o = document.createElement('option');
    o.value = opt.value;
    o.textContent = opt.label;
    unitSel.append(o);
  }
  customRow.append(customInput, unitSel);

  const btnRow = document.createElement('div');
  btnRow.className = 'wb-side-btns';
  const chooseBtn = document.createElement('button');
  chooseBtn.type = 'button';
  chooseBtn.className = 'wb-btn-secondary';
  chooseBtn.textContent = '选择设备';
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'wb-btn-primary';
  toggleBtn.textContent = '连接';
  btnRow.append(chooseBtn, toggleBtn);

  // Collapsible Serial Frame Params & Modem Control Signals (8N1 + DTR/RTS/Break + CTS/DSR/DCD/RI)
  const advDetails = document.createElement('details');
  advDetails.className = 'wb-nested-tool wb-serial-adv';

  const advSummary = document.createElement('summary');
  advSummary.className = 'wb-nested-tool-summary';
  const advTitle = document.createElement('span');
  advTitle.textContent = '串口参数 & 控制线';
  const advBadge = document.createElement('span');
  advBadge.className = 'wb-badge wb-mono';
  advBadge.textContent = '8N1';
  advSummary.append(advTitle, advBadge);

  const advBody = document.createElement('div');
  advBody.className = 'wb-nested-tool-body';

  const frameGrid = document.createElement('div');
  frameGrid.className = 'wb-serial-param-grid';

  const makeParamSelect = (
    labelText: string,
    ariaLabel: string,
    options: readonly { value: string; label: string }[],
  ) => {
    const wrap = document.createElement('label');
    wrap.className = 'wb-field';
    const sp = document.createElement('span');
    sp.textContent = labelText;
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', ariaLabel);
    for (const opt of options) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      sel.append(o);
    }
    wrap.append(sp, sel);
    return { wrap, sel };
  };

  const dataBitsCtrl = makeParamSelect('数据位', '数据位', [
    { value: '8', label: '8 位' },
    { value: '7', label: '7 位' },
  ]);
  const parityCtrl = makeParamSelect('校验位', '校验位', [
    { value: 'none', label: '无 (N)' },
    { value: 'even', label: '偶 (E)' },
    { value: 'odd', label: '奇 (O)' },
  ]);
  const stopBitsCtrl = makeParamSelect('停止位', '停止位', [
    { value: '1', label: '1 位' },
    { value: '2', label: '2 位' },
  ]);
  const flowCtrl = makeParamSelect('硬件流控', '硬件流控', [
    { value: 'none', label: '无' },
    { value: 'hardware', label: 'RTS/CTS' },
  ]);
  frameGrid.append(dataBitsCtrl.wrap, parityCtrl.wrap, stopBitsCtrl.wrap, flowCtrl.wrap);

  const reopenBtn = document.createElement('button');
  reopenBtn.type = 'button';
  reopenBtn.className = 'wb-btn-secondary wb-full';
  reopenBtn.textContent = '重连以应用新帧参数';
  reopenBtn.style.display = 'none';

  // Modem output signals: DTR / RTS / Break
  const sigOutWrap = document.createElement('div');
  sigOutWrap.className = 'wb-serial-sig-group';
  const sigOutLbl = document.createElement('small');
  sigOutLbl.className = 'wb-muted';
  sigOutLbl.textContent = '控制线输出 (DTR / RTS / Break)';
  const sigOutRow = document.createElement('div');
  sigOutRow.className = 'wb-serial-sig-row';

  const makeSigBtn = (label: string, title: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'wb-btn-ghost wb-sig-btn';
    b.textContent = label;
    b.title = title;
    return b;
  };
  const dtrBtn = makeSigBtn('DTR', '切换 Data Terminal Ready 电平（常用于 MCU 复位 / Boot）');
  const rtsBtn = makeSigBtn('RTS', '切换 Request To Send 电平（常用于复位 / RS485 方向）');
  const brkBtn = makeSigBtn('Break', '拉低 TX 产生串行 Break 信号');
  sigOutRow.append(dtrBtn, rtsBtn, brkBtn);
  sigOutWrap.append(sigOutLbl, sigOutRow);

  // Modem input signals: CTS / DSR / DCD / RI
  const sigInWrap = document.createElement('div');
  sigInWrap.className = 'wb-serial-sig-group';
  const sigInHead = document.createElement('div');
  sigInHead.className = 'wb-cfg-row-between';
  const sigInLbl = document.createElement('small');
  sigInLbl.className = 'wb-muted';
  sigInLbl.textContent = '输入引脚状态';
  const refreshSigBtn = document.createElement('button');
  refreshSigBtn.type = 'button';
  refreshSigBtn.className = 'wb-icon-btn';
  refreshSigBtn.textContent = '刷新';
  refreshSigBtn.title = '立即读取 CTS / DSR / DCD / RI 引脚状态';
  sigInHead.append(sigInLbl, refreshSigBtn);

  const sigInRow = document.createElement('div');
  sigInRow.className = 'wb-serial-pins';
  const makePinBadge = (name: string) => {
    const el = document.createElement('span');
    el.className = 'wb-pin-badge wb-mono';
    el.textContent = name;
    return el;
  };
  const pinCts = makePinBadge('CTS');
  const pinDsr = makePinBadge('DSR');
  const pinDcd = makePinBadge('DCD');
  const pinRi = makePinBadge('RI');
  sigInRow.append(pinCts, pinDsr, pinDcd, pinRi);
  sigInWrap.append(sigInHead, sigInRow);

  advBody.append(frameGrid, reopenBtn, sigOutWrap, sigInWrap);
  advDetails.append(advSummary, advBody);

  root.append(field, customRow, btnRow, advDetails);
  container.append(root);

  let isCustomMode = false;
  let frameDirtyWhileOpen = false;
  let pinPollTimer: ReturnType<typeof setInterval> | null = null;

  const updatePinBadges = (signals?: SerialInputSignals) => {
    pinCts.classList.toggle('is-high', Boolean(signals?.clearToSend));
    pinDsr.classList.toggle('is-high', Boolean(signals?.dataSetReady));
    pinDcd.classList.toggle('is-high', Boolean(signals?.dataCarrierDetect));
    pinRi.classList.toggle('is-high', Boolean(signals?.ringIndicator));
  };

  const pollInputSignals = () => {
    if (props.status().state !== 'running') {
      updatePinBadges(undefined);
      return;
    }
    void props.invoke('getSignals')
      .then((res) => updatePinBadges(res as SerialInputSignals))
      .catch(() => updatePinBadges(undefined));
  };

  const syncPinPolling = () => {
    const shouldPoll = advDetails.open && props.status().state === 'running';
    if (shouldPoll && !pinPollTimer) {
      pollInputSignals();
      pinPollTimer = setInterval(pollInputSignals, 1000);
    } else if (!shouldPoll && pinPollTimer) {
      clearInterval(pinPollTimer);
      pinPollTimer = null;
      if (props.status().state !== 'running') updatePinBadges(undefined);
    }
  };

  advDetails.addEventListener('toggle', syncPinPolling);
  refreshSigBtn.addEventListener('click', pollInputSignals);

  const onFrameParamChange = (patch: Partial<SerialNodeConfig>) => {
    props.updateConfig(patch);
    if (props.status().state === 'running') {
      frameDirtyWhileOpen = true;
      reopenBtn.style.display = 'block';
    }
  };

  dataBitsCtrl.sel.addEventListener('change', () => {
    onFrameParamChange({ dataBits: Number(dataBitsCtrl.sel.value) as 7 | 8 });
  });
  parityCtrl.sel.addEventListener('change', () => {
    onFrameParamChange({ parity: parityCtrl.sel.value as SerialNodeConfig['parity'] });
  });
  stopBitsCtrl.sel.addEventListener('change', () => {
    onFrameParamChange({ stopBits: Number(stopBitsCtrl.sel.value) as 1 | 2 });
  });
  flowCtrl.sel.addEventListener('change', () => {
    onFrameParamChange({ flowControl: flowCtrl.sel.value as SerialNodeConfig['flowControl'] });
  });

  const syncLang = () => {
    const en = isEnglishLang(props.ctx.ui.language());
    lbl.textContent = en ? 'Baud Rate' : '波特率';
    presetSel.setAttribute('aria-label', en ? 'Baud Rate' : '波特率');
    const customOpt = presetSel.querySelector<HTMLOptionElement>('option[value="custom"]');
    if (customOpt) customOpt.textContent = en ? 'Custom' : '自定义';
    customInput.setAttribute('aria-label', en ? 'Custom baud rate value' : '自定义波特率数值');
    unitSel.setAttribute('aria-label', en ? 'Custom baud rate unit' : '自定义波特率单位');
    chooseBtn.textContent = en ? 'Select Port' : '选择设备';
    advTitle.textContent = en ? 'Frame & Signals' : '串口参数 & 控制线';
    dataBitsCtrl.wrap.querySelector('span')!.textContent = en ? 'Data Bits' : '数据位';
    dataBitsCtrl.sel.options[0].textContent = en ? '8 bits' : '8 位';
    dataBitsCtrl.sel.options[1].textContent = en ? '7 bits' : '7 位';
    parityCtrl.wrap.querySelector('span')!.textContent = en ? 'Parity' : '校验位';
    parityCtrl.sel.options[0].textContent = en ? 'None (N)' : '无 (N)';
    parityCtrl.sel.options[1].textContent = en ? 'Even (E)' : '偶 (E)';
    parityCtrl.sel.options[2].textContent = en ? 'Odd (O)' : '奇 (O)';
    stopBitsCtrl.wrap.querySelector('span')!.textContent = en ? 'Stop Bits' : '停止位';
    stopBitsCtrl.sel.options[0].textContent = en ? '1 bit' : '1 位';
    stopBitsCtrl.sel.options[1].textContent = en ? '2 bits' : '2 位';
    flowCtrl.wrap.querySelector('span')!.textContent = en ? 'Flow Control' : '硬件流控';
    flowCtrl.sel.options[0].textContent = en ? 'None' : '无';
    reopenBtn.textContent = en ? 'Reopen to Apply Frame Params' : '重连以应用新帧参数';
    sigOutLbl.textContent = en ? 'Output Signals (DTR / RTS / Break)' : '控制线输出 (DTR / RTS / Break)';
    dtrBtn.title = en ? 'Toggle Data Terminal Ready (MCU reset / boot)' : '切换 Data Terminal Ready 电平（常用于 MCU 复位 / Boot）';
    rtsBtn.title = en ? 'Toggle Request To Send (reset / RS485 direction)' : '切换 Request To Send 电平（常用于复位 / RS485 方向）';
    brkBtn.title = en ? 'Assert serial TX Break signal' : '拉低 TX 产生串行 Break 信号';
    sigInLbl.textContent = en ? 'Input Pin Status' : '输入引脚状态';
    refreshSigBtn.textContent = en ? 'Refresh' : '刷新';
    refreshSigBtn.title = en ? 'Read CTS / DSR / DCD / RI pin states now' : '立即读取 CTS / DSR / DCD / RI 引脚状态';
  };

  reopenBtn.addEventListener('click', () => {
    void props.invoke('reopen')
      .then(() => {
        frameDirtyWhileOpen = false;
        reopenBtn.style.display = 'none';
        const en = isEnglishLang(props.ctx.ui.language());
        const summary = formatSerialFrameSummary(props.config());
        props.ctx.ui.showToast(en ? `Reopened serial port (${summary})` : `串口已按 ${summary} 重新打开`);
      })
      .catch((err) => props.ctx.ui.showToast(err instanceof Error ? err.message : String(err), true));
  });

  const toggleOutputSignal = (key: 'dtr' | 'rts' | 'breakSignal') => {
    const cfg = props.config();
    const nextVal = !cfg[key];
    const sigPayload: SerialOutputSignals =
      key === 'dtr'
        ? { dataTerminalReady: nextVal }
        : key === 'rts'
          ? { requestToSend: nextVal }
          : { break: nextVal };
    void props.invoke('setSignals', sigPayload)
      .then((applied) => {
        if (!applied) {
          const en = isEnglishLang(props.ctx.ui.language());
          props.ctx.ui.showToast(
            en ? 'Signal preset saved; will apply on connect' : '已记录电平预设，连接串口后将自动下发',
          );
        }
      })
      .catch((err) => props.ctx.ui.showToast(err instanceof Error ? err.message : String(err), true));
  };

  dtrBtn.addEventListener('click', () => toggleOutputSignal('dtr'));
  rtsBtn.addEventListener('click', () => toggleOutputSignal('rts'));
  brkBtn.addEventListener('click', () => toggleOutputSignal('breakSignal'));

  const applyBaud = () => {
    try {
      const rate = isCustomMode
        ? parseBaudRate(customInput.value, unitSel.value)
        : Number(presetSel.value);
      props.updateConfig({
        baudRate: rate,
        customBaud: customInput.value,
        customBaudUnit: unitSel.value,
      });
    } catch {
      /* ignore invalid intermediate typing */
    }
  };

  presetSel.addEventListener('change', () => {
    isCustomMode = presetSel.value === 'custom';
    customRow.style.display = isCustomMode ? 'grid' : 'none';
    applyBaud();
  });

  customInput.addEventListener('input', applyBaud);
  unitSel.addEventListener('change', applyBaud);

  chooseBtn.addEventListener('click', () => {
    applyBaud();
    void props.invoke('choosePort')
      .then(() => props.ctx.ui.showToast(isEnglishLang(props.ctx.ui.language()) ? 'Serial port connected' : '串口已连接'))
      .catch((err) => props.ctx.ui.showToast(err instanceof Error ? err.message : String(err), true));
  });

  toggleBtn.addEventListener('click', () => {
    applyBaud();
    const running = props.status().state === 'running';
    const action = running ? props.ctx.flow.stopNode(props.nodeId) : props.ctx.flow.startNode(props.nodeId);
    void action
      .then(() => {
        const en = isEnglishLang(props.ctx.ui.language());
        props.ctx.ui.showToast(running ? (en ? 'Serial port disconnected' : '串口已断开') : (en ? 'Serial port connected' : '串口已连接'));
      })
      .catch((err) => props.ctx.ui.showToast(err instanceof Error ? err.message : String(err), true));
  });

  const syncUi = () => {
    syncLang();
    const en = isEnglishLang(props.ctx.ui.language());
    const cfg = props.config();
    const st = props.status();
    const rateStr = String(cfg.baudRate ?? 115200);
    const hasPreset = BAUD_PRESET_VALUES.some((o) => o.value === rateStr && o.value !== 'custom');
    if (!isCustomMode && hasPreset) {
      presetSel.value = rateStr;
    } else if (!hasPreset) {
      isCustomMode = true;
      presetSel.value = 'custom';
    }
    customRow.style.display = isCustomMode ? 'grid' : 'none';
    if (document.activeElement !== customInput) {
      customInput.value = cfg.customBaud || rateStr;
    }
    unitSel.value = cfg.customBaudUnit || '1';
    toggleBtn.textContent = st.state === 'running' ? (en ? 'Disconnect' : '断开') : (en ? 'Connect' : '连接');

    dataBitsCtrl.sel.value = String(cfg.dataBits ?? 8);
    parityCtrl.sel.value = cfg.parity ?? 'none';
    stopBitsCtrl.sel.value = String(cfg.stopBits ?? 1);
    flowCtrl.sel.value = cfg.flowControl ?? 'none';
    advBadge.textContent = formatSerialFrameSummary(cfg);

    if (st.state !== 'running') {
      frameDirtyWhileOpen = false;
    }
    reopenBtn.style.display = frameDirtyWhileOpen && st.state === 'running' ? 'block' : 'none';

    dtrBtn.classList.toggle('is-active', Boolean(cfg.dtr));
    rtsBtn.classList.toggle('is-active', Boolean(cfg.rts));
    brkBtn.classList.toggle('is-warn', Boolean(cfg.breakSignal));
    syncPinPolling();
  };

  syncUi();
  const u1 = props.config.subscribe(syncUi);
  const u2 = props.status.subscribe(syncUi);
  const u3 = props.ctx.ui.language.subscribe(syncUi);

  return () => {
    if (pinPollTimer) {
      clearInterval(pinPollTimer);
      pinPollTimer = null;
    }
    u1();
    u2();
    u3();
    container.replaceChildren();
  };
}

export const webSerialNodeDefinition: NodeDefinition<SerialNodeConfig> = {
  type: 'transport.web-serial',
  category: 'transport',
  title: 'Web Serial 串口',
  description: '支持大缓冲(256KiB)、BYOB 优先读取、微批聚合与操作超时隔离的双工串口数据源。',
  preferredRuntime: 'main',
  ports: [
    { id: 'rx', label: 'RX 字节流', description: '串口硬件接收到的原始二进制字节流（经微批合并）', direction: 'out', kinds: ['bytes'] },
    { id: 'tx', label: 'TX 下发', description: '写入串口发送队列的字节或文本数据（带超时保护）', direction: 'in', kinds: ['bytes', 'text'] },
  ],
  defaultConfig: {
    baudRate: 115200,
    customBaud: '115200',
    customBaudUnit: '1',
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    flowControl: 'none',
    bufferSize: 262144,
    batchMs: 2,
    dtr: false,
    rts: false,
    breakSignal: false,
  },
  createInstance(ctx) {
    let selectedPort: SerialPortLike | null = null;
    let activePort: SerialPortLike | null = null;
    let reading = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | ReadableStreamBYOBReader | null = null;
    const txQueue: Array<{
      bytes: Uint8Array;
      resolve: () => void;
      reject: (err: Error) => void;
    }> = [];
    let txQueuedBytes = 0;
    let txDraining = false;
    let batchChunks: Uint8Array[] = [];
    let batchBytes = 0;
    let batchTimer: ReturnType<typeof setTimeout> | null = null;
    let pooledRxBuffers: ArrayBuffer[] = [];

    const flushBatch = () => {
      if (batchTimer) {
        clearTimeout(batchTimer);
        batchTimer = null;
      }
      const chunks = batchChunks;
      const toRelease = pooledRxBuffers;
      const totalBytes = batchBytes;
      batchChunks = [];
      pooledRxBuffers = [];
      batchBytes = 0;

      if (totalBytes === 0) {
        for (const buf of toRelease) {
          if (buf.byteLength > 0) ctx.sdk.memory.releaseBuffer(buf);
        }
        return;
      }

      let merged: Uint8Array;
      try {
        // Always copy out of pooled 32 KiB BYOB backing buffers so:
        // 1) pooled buffers are unconditionally returned to ArrayBufferPool (even for single chunks), and
        // 2) downstream log/history consumers never accidentally pin 32 KiB per small packet.
        if (chunks.length === 1 && toRelease.length === 0) {
          merged = chunks[0];
        } else {
          merged = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
        }
      } finally {
        for (const buf of toRelease) {
          if (buf.byteLength > 0) ctx.sdk.memory.releaseBuffer(buf);
        }
      }
      ctx.emit('rx', 'bytes', merged);
    };

    const enqueueRx = (chunk: Uint8Array, pooledBuf?: ArrayBuffer) => {
      batchChunks.push(chunk);
      if (pooledBuf) pooledRxBuffers.push(pooledBuf);
      batchBytes += chunk.byteLength;
      const batchMs = ctx.config().batchMs;
      if (batchBytes >= 16384 || batchMs <= 0) {
        flushBatch();
      } else if (!batchTimer) {
        batchTimer = setTimeout(flushBatch, batchMs);
      }
    };

    const runReadLoop = async (port: SerialPortLike) => {
      let hitNormalEof = false;
      try {
        while (reading && activePort === port && port.readable) {
          let isByob = false;
          try {
            reader = port.readable.getReader({ mode: 'byob' });
            isByob = true;
          } catch {
            reader = port.readable.getReader();
            isByob = false;
          }

          try {
            if (isByob) {
              const byobReader = reader as ReadableStreamBYOBReader;
              while (reading && activePort === port) {
                // Acquire pooled 32 KiB buffer for BYOB read and close ownership via try/finally
                const backing = ctx.sdk.memory.acquireBuffer(32768);
                let returnedBuf: ArrayBuffer | null = backing;
                let handedToBatch = false;
                try {
                  const { value, done } = await byobReader.read(new Uint8Array(backing));
                  returnedBuf = value?.buffer instanceof ArrayBuffer ? value.buffer : backing;
                  if (done) {
                    if (reading && activePort === port) hitNormalEof = true;
                    break;
                  }
                  if (!reading) break;
                  if (value && value.byteLength > 0) {
                    handedToBatch = true;
                    enqueueRx(value, returnedBuf);
                  }
                } finally {
                  if (!handedToBatch && returnedBuf && returnedBuf.byteLength > 0) {
                    ctx.sdk.memory.releaseBuffer(returnedBuf);
                  }
                }
              }
            } else {
              const defaultReader = reader as ReadableStreamDefaultReader<Uint8Array>;
              while (reading && activePort === port) {
                const { value, done } = await defaultReader.read();
                if (done) {
                  if (reading && activePort === port) hitNormalEof = true;
                  break;
                }
                if (!reading) break;
                if (value && value.byteLength > 0) {
                  enqueueRx(value);
                }
              }
            }
          } finally {
            try { reader?.releaseLock(); } catch { /* ignore */ }
            reader = null;
          }
          break;
        }
      } catch (err) {
        if (reading) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.setStatus({ state: 'error', label: '读取异常', detail: msg });
          ctx.sdk.ui.showToast(`串口读取异常：${msg}`, true);
          await disconnect();
        }
      } finally {
        flushBatch();
      }
      // Treat clean stream EOF while still marked running as a disconnect event so UI & activePort stay accurate
      if (hitNormalEof && reading && activePort === port) {
        ctx.sdk.ui.showToast('串口读取流已结束，连接已自动断开');
        await disconnect('对端已关闭连接');
      }
    };

    const clearTxQueue = (reason: string) => {
      while (txQueue.length > 0) {
        const item = txQueue.shift()!;
        txQueuedBytes = Math.max(0, txQueuedBytes - item.bytes.byteLength);
        item.reject(new Error(reason));
      }
      txQueuedBytes = 0;
    };

    const drainTxQueue = async (port: SerialPortLike) => {
      if (txDraining) return;
      txDraining = true;
      try {
        while (txQueue.length > 0) {
          const writable = activePort?.writable;
          if (!writable || activePort !== port) {
            clearTxQueue('串口连接已断开');
            break;
          }
          const item = txQueue.shift()!;
          txQueuedBytes = Math.max(0, txQueuedBytes - item.bytes.byteLength);
          const writer = writable.getWriter();
          try {
            const wireTime = (item.bytes.byteLength * 12 * 1000) / Math.max(300, ctx.config().baudRate);
            await withTimeout(
              writer.write(item.bytes),
              Math.max(SERIAL_OPERATION_TIMEOUT_MS, wireTime + SERIAL_STOP_TIMEOUT_MS),
              '串口发送',
            );
            item.resolve();
          } catch (err) {
            void writer.abort(err).catch(() => {});
            item.reject(err instanceof Error ? err : new Error(String(err)));
          } finally {
            writer.releaseLock();
          }
        }
      } finally {
        txDraining = false;
      }
    };

    const writeBytes = (bytes: Uint8Array): Promise<void> => {
      const port = activePort;
      if (!port?.writable) {
        return Promise.reject(new Error('串口尚未连接'));
      }
      if (txQueue.length >= SERIAL_TX_MAX_QUEUE_CHUNKS || txQueuedBytes + bytes.byteLength > SERIAL_TX_MAX_QUEUE_BYTES) {
        return Promise.reject(
          new Error(`串口发送队列已满（上限 ${SERIAL_TX_MAX_QUEUE_CHUNKS} 条 / ${Math.round(SERIAL_TX_MAX_QUEUE_BYTES / 1024)} KiB），请降低发送速率。`),
        );
      }
      // Defensively copy bytes before queuing so caller/ring buffer reuse can never corrupt pending UART writes
      const owned = bytes.slice();
      return new Promise<void>((resolve, reject) => {
        txQueue.push({ bytes: owned, resolve, reject });
        txQueuedBytes += owned.byteLength;
        void drainTxQueue(port);
      });
    };

    const connect = async (portOverride?: SerialPortLike) => {
      const target = portOverride ?? selectedPort;
      if (!target) throw new Error('请先选择串口设备');
      if (activePort) await disconnect();

      const cfg = ctx.config();
      ctx.setStatus({ state: 'connecting', label: '正在打开…' });
      try {
        await operatePort(target, 'open', {
          baudRate: cfg.baudRate,
          dataBits: cfg.dataBits,
          stopBits: cfg.stopBits,
          parity: cfg.parity,
          flowControl: cfg.flowControl,
          bufferSize: cfg.bufferSize,
        });
        activePort = target;
        selectedPort = target;
        reading = true;
        if ((cfg.dtr || cfg.rts || cfg.breakSignal) && target.setSignals) {
          try {
            await withTimeout(
              target.setSignals({
                dataTerminalReady: cfg.dtr,
                requestToSend: cfg.rts,
                break: cfg.breakSignal,
              }),
              SERIAL_OPERATION_TIMEOUT_MS,
              '应用串口控制线',
            );
          } catch {
            /* ignore unsupported hardware signal drivers */
          }
        }
        ctx.setStatus({
          state: 'running',
          label: `${cfg.baudRate.toLocaleString()} · ${formatSerialFrameSummary(cfg)}`,
          detail: formatPortLabel(target),
        });
        void runReadLoop(target);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.setStatus({ state: 'error', label: '打开失败', detail: msg });
        throw err;
      }
    };

    const disconnect = async (reason?: string) => {
      reading = false;
      flushBatch();
      clearTxQueue('串口已断开');
      const port = activePort;
      activePort = null;
      if (reader) {
        try { await withTimeout(reader.cancel(), SERIAL_STOP_TIMEOUT_MS, '停止读取'); } catch { /* ignore */ }
        try { reader.releaseLock(); } catch { /* ignore */ }
        reader = null;
      }
      let closeError: string | null = null;
      if (port) {
        try {
          await operatePort(port, 'close');
        } catch (err) {
          closeError = err instanceof Error ? err.message : String(err);
        }
      }
      if (closeError) {
        ctx.setStatus({
          state: 'error',
          label: '关闭异常',
          detail: '端口关闭超时或失败，请重新插拔或重新选择设备',
        });
      } else {
        ctx.setStatus({
          state: 'idle',
          label: reason ? '已断开' : '未连接',
          detail: reason ?? formatPortLabel(selectedPort),
        });
      }
    };

    const choosePort = async () => {
      const nav = navigator as Navigator & { serial?: { requestPort(): Promise<SerialPortLike> } };
      if (!nav.serial?.requestPort) {
        throw new Error('当前浏览器不支持 Web Serial（请使用桌面版 Chrome / Edge）');
      }
      const port = await nav.serial.requestPort();
      selectedPort = port;
      await connect(port);
      return formatPortLabel(port);
    };

    return {
      onInput(portId: string, packet: DataPacket): boolean {
        if (portId !== 'tx') return false;
        if (!activePort?.writable) return false;
        const bytes = packet.kind === 'bytes' && packet.payload instanceof Uint8Array
          ? packet.payload
          : packet.kind === 'text' && typeof packet.payload === 'string'
            ? encodeText(packet.payload)
            : null;
        if (!bytes || bytes.byteLength === 0) return true;
        // Synchronously reject when bounded TX queue is saturated so DispatchResult reports failed/backpressured
        if (txQueue.length >= SERIAL_TX_MAX_QUEUE_CHUNKS || txQueuedBytes + bytes.byteLength > SERIAL_TX_MAX_QUEUE_BYTES) {
          ctx.sdk.ui.showToast(
            `串口发送失败：串口发送队列已满（上限 ${SERIAL_TX_MAX_QUEUE_CHUNKS} 条 / ${Math.round(SERIAL_TX_MAX_QUEUE_BYTES / 1024)} KiB）`,
            true,
          );
          return false;
        }
        void writeBytes(bytes).catch((err) => {
          ctx.sdk.ui.showToast(`串口发送失败：${err instanceof Error ? err.message : String(err)}`, true);
        });
        return true;
      },
      async start() {
        if (selectedPort) await connect();
        else await choosePort();
      },
      async stop() {
        await disconnect();
      },
      async dispose() {
        await disconnect();
      },
      async invoke(action: string, payload?: unknown) {
        if (action === 'choosePort') return choosePort();
        if (action === 'connect') return connect(payload as SerialPortLike | undefined);
        if (action === 'disconnect') return disconnect();
        if (action === 'reopen') {
          if (!selectedPort) throw new Error('请先选择串口设备');
          await disconnect();
          await connect(selectedPort);
          return true;
        }
        if (action === 'reopenAtBaud') {
          const nextBaud = Number(payload);
          ctx.updateConfig({ baudRate: nextBaud });
          if (selectedPort) {
            await disconnect();
            await connect(selectedPort);
          }
          return true;
        }
        if (action === 'setSignals') {
          const sig = (payload ?? {}) as SerialOutputSignals;
          const patch: Partial<SerialNodeConfig> = {};
          if (typeof sig.dataTerminalReady === 'boolean') patch.dtr = sig.dataTerminalReady;
          if (typeof sig.requestToSend === 'boolean') patch.rts = sig.requestToSend;
          if (typeof sig.break === 'boolean') patch.breakSignal = sig.break;
          if (Object.keys(patch).length > 0) ctx.updateConfig(patch);
          if (!activePort) return false;
          if (!activePort.setSignals) {
            throw new Error('当前浏览器或驱动不支持 setSignals 控制线操作');
          }
          await withTimeout(activePort.setSignals(sig), SERIAL_OPERATION_TIMEOUT_MS, '设置串口控制线');
          return true;
        }
        if (action === 'getSignals') {
          if (!activePort?.getSignals) {
            return { dataCarrierDetect: false, clearToSend: false, ringIndicator: false, dataSetReady: false };
          }
          return withTimeout(activePort.getSignals(), SERIAL_OPERATION_TIMEOUT_MS, '读取串口引脚状态');
        }
        if (action === 'getPortLabel') return formatPortLabel(selectedPort);
        if (action === 'isConnected') return Boolean(activePort);
        if (action === 'getTxQueueStats') return { chunks: txQueue.length, bytes: txQueuedBytes };
        if (action === 'write') {
          const raw = payload instanceof Uint8Array
            ? payload
            : typeof payload === 'string'
              ? encodeText(payload)
              : null;
          if (!raw) throw new Error('Invalid write payload');
          return writeBytes(raw);
        }
        throw new Error(`Unsupported serial action: ${action}`);
    },
  };
  },
  mountConfigPanel: mountSerialControlPanel,
};

export const transportSerialPlugin = definePlugin({
  manifest: {
    id: 'wb.plugin.transport-serial',
    name: 'Web Serial 串口数据源',
    version: '1.0.0',
    description: '高可靠 Web Serial 双工传输节点（大缓冲、BYOB 读取、微批聚合、超时隔离）。',
    sdkVersion: '^1.0.0',
    runtime: 'main',
    capabilities: { webSerial: true, sharedArrayBuffer: 'optional' },
    contributes: { nodes: [webSerialNodeDefinition.type] },
    docs: {
      summary: '基于浏览器原生 Web Serial API 的双工硬件串口数据源，内置大接收缓冲、零分配 BYOB 读取、微批聚合与驱动卡死超时隔离保护。',
      usage: [
        '### 连接步骤',
        '1. 在左侧「数据源」抽屉的 **Web Serial 串口** 卡片中选择波特率（支持预设或 **自定义**，自定义支持 `baud`、`k`、`M` 单位换算）。',
        '2. 展开 **▸ 串口参数 & 控制线** 可配置数据位（`7/8`）、校验位（`无/偶/奇`）、停止位（`1/2`）与硬件流控（`无/RTS-CTS`），并实时控制 `DTR / RTS / Break` 电平及监测 `CTS / DSR / DCD / RI` 引脚状态。',
        '3. 点击 **选择设备** 授权物理串口，授权后会自动按当前参数打开并开始监听；点击标题栏 `⇄` 可一键将 `rx/tx` 扇出/接入任意控件。',
      ].join('\n'),
      protocol: '底层打开参数默认配置 bufferSize = 262,144 B (256 KiB)，接收端优先启用 BYOB reader 并按 2ms 或 16 KiB 水位微批合并后推入数据流。',
      examples: [
        {
          title: '自定义高波特率换算',
          description: '选择波特率「自定义」，输入 `1.5` 并选单位 `M`，会自动精确换算为 `1,500,000` baud（合法范围 1 ~ 4,294,967,295）。',
          snippet: '1.5 M  →  1,500,000 baud',
        },
        {
          title: '一源多用（日志 + 实时示波器）',
          description: '在拓扑视图把 `Web Serial 串口.RX 字节流` 同时连到 `数据日志 & 发送终端.接收日志输入` 和 `二进制帧解析器.字节流输入`，即可一边看原始日志一边绘实时波形。',
        },
      ],
      notes: [
        '需要桌面版 Chrome / Edge，且页面运行在 `localhost` 或 `HTTPS` 安全上下文。',
        '若硬件或串口驱动在打开/写入/关闭时无响应，超过 2 秒会自动触发超时隔离并释放前端状态；设备仍忙时请重新插拔 USB。',
      ],
    },
  },
  setup(ctx) {
    ctx.registerI18n('zh-CN', {
      'pluginName.wb.plugin.transport-serial': 'Web Serial 串口数据源',
      'pluginSummary.wb.plugin.transport-serial': '基于浏览器原生 Web Serial API 的双工硬件串口数据源，内置大接收缓冲、零分配 BYOB 读取、微批聚合与驱动卡死超时隔离保护。',
      'nodeDef.transport.web-serial': 'Web Serial 串口',
      'nodeDesc.transport.web-serial': '支持大缓冲(256KiB)、BYOB 优先读取、微批聚合与操作超时隔离的双工串口数据源。',
      'port.transport.web-serial.rx': 'RX 字节流',
      'port.transport.web-serial.tx': 'TX 下发',
      'portDesc.transport.web-serial.rx': '串口硬件接收到的原始二进制字节流（经微批合并）',
      'portDesc.transport.web-serial.tx': '写入串口发送队列的字节或文本数据（带超时保护）',
    });
    ctx.registerI18n('en-US', {
      'pluginName.wb.plugin.transport-serial': 'Web Serial Transport',
      'pluginSummary.wb.plugin.transport-serial': 'Duplex hardware serial source powered by Web Serial API with 256 KiB buffers, BYOB pooling, micro-batching, and operation timeouts.',
      'nodeDef.transport.web-serial': 'Web Serial Port',
      'nodeDesc.transport.web-serial': 'Duplex hardware serial source with 256 KiB buffering, BYOB pooling, micro-batching, and timeout isolation.',
      'port.transport.web-serial.rx': 'RX Bytes',
      'port.transport.web-serial.tx': 'TX Write',
      'portDesc.transport.web-serial.rx': 'Raw binary byte stream received from hardware serial (micro-batched)',
      'portDesc.transport.web-serial.tx': 'Bytes or text queued for serial transmission with timeout protection',
    });
    ctx.registerNode(webSerialNodeDefinition);
  },
});

export default transportSerialPlugin;
