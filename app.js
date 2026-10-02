const MAX_LOG_ENTRIES = 10000;
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const STORAGE_KEY = 'serial-workbench-settings';
const LANGUAGE_KEY = 'serial-workbench-language';
const APP_CONFIG = Object.freeze({
  githubUrl: 'https://github.com/xizeyoupan/web-serial',
});

const translations = {
  'zh-CN': {
    appName: '串口工作台', appSubtitle: 'Web Serial', githubProject: 'GitHub 项目', language: '语言', themeSystem: '跟随系统', themeLight: '浅色主题', themeDark: '深色主题', themeGroup: '页面主题', serialWorkspace: '串口收发工作区', logViewport: '串口日志，可使用方向键滚动', logEntries: '串口日志记录', logFormat: '日志显示格式', sendFormat: '发送数据格式', languageSelect: '语言', appNameTitle: '串口工作台', live: '实时', pageTitle: '串口调试', pageSubtitle: '选择设备、配置参数并收发数据。', notConnected: '尚未连接', connected: '已连接', connectDevice: '连接设备', connectHint: '选择并配置串口', noDevice: '还没有选择设备', authorizeHint: '授权后即可访问你的串口', choosePort: '选择串口', serialOptions: '串口连接参数', authorizedPort: '已授权设备', chooseAuthorized: '选择已授权设备', serialSettings: '串口参数', baudRate: '波特率', custom: '自定义', customBaud: '自定义波特率', dataBits: '数据位', stopBits: '停止位', parity: '校验位', flowControl: '流控制', none: '无校验', noneLineEnding: '无', even: '偶校验', odd: '奇校验', noneFlow: '无流控', hardwareFlow: '硬件流控', connectPort: '连接串口', disconnectPort: '断开串口', selectFirst: '选择设备后，点击连接串口', listening: '串口已连接，正在监听数据', opening: '正在打开串口…', openFailed: '串口打开失败，请检查设备和参数', dataLog: '数据日志', text: '文本', hex: 'HEX', showTimestamp: '时间戳', autoScroll: '自动滚动', copy: '复制', export: '导出', clear: '清空', timestamp: '时间戳', direction: '方向', content: '数据内容', emptyTitle: '暂无数据', emptyDescription: '连接串口后，接收和发送的数据会显示在这里。', sendData: '发送数据', sendInput: '要发送的数据', sendPlaceholder: '输入要发送的内容…', sendHexPlaceholder: '输入十六进制字节，例如：48 65 6C 6C 6F', lineEnding: '追加换行', sendShortcut: 'Ctrl / ⌘ + Enter 发送', connectToSend: '连接后发送', send: '发送', footerText: '数据仅在本地处理。', recordCount: count => `${count.toLocaleString('zh-CN')} 条记录`, rxCount: count => `RX ${count.toLocaleString('zh-CN')} 字节`, txCount: count => `TX ${count.toLocaleString('zh-CN')} 字节`, timestampFormat: 'HH:mm:ss.SSS · UTF-8', retention: '已移除最早记录以控制容量', retentionTitle: '最多保留 10,000 条记录 / 10 MiB 原始数据', selectSuccess: '已选择串口，可以连接。', connectedToast: '串口已连接', disconnected: '串口已断开', streamEnded: '串口读取已结束', unplugged: '设备已拔出', readFailed: '读取失败，请重新连接', chooseFailed: message => `选择串口失败：${message}`, connectFailed: message => `连接失败：${message}`, readError: message => `读取失败：${message}`, sendError: message => `发送失败：${message}`, copied: count => `已复制 ${count.toLocaleString('zh-CN')} 条日志。`, exported: '日志已导出为 TXT 文件。', cleared: '日志已清空。', inputRequired: '请输入要发送的内容。', noBytes: '没有可发送的数据。', invalidBaud: '请输入有效的波特率。', invalidHexEmpty: '请输入要发送的 HEX 字节。', invalidHexChars: 'HEX 只能包含 0-9、A-F 字符，并以完整字节分隔。', invalidHexLength: 'HEX 字符数必须为偶数，每两个字符代表一个字节。', unsupported: '当前浏览器不支持 Web Serial。请使用桌面版 Chrome 或 Edge，并通过 HTTPS 或 localhost 打开本页面。', insecure: 'Web Serial 需要安全上下文。请通过 HTTPS 或 localhost 访问本页面。', copyFailed: message => `复制失败：${message}`
  },
  en: {
    appName: 'Serial Workbench', appSubtitle: 'Web Serial', githubProject: 'GitHub project', language: 'Language', themeSystem: 'System theme', themeLight: 'Light theme', themeDark: 'Dark theme', themeGroup: 'Theme', serialWorkspace: 'Serial workspace', logViewport: 'Serial log, use arrow keys to scroll', logEntries: 'Serial log entries', logFormat: 'Log format', sendFormat: 'Send format', languageSelect: 'Language', appNameTitle: 'Serial Workbench', live: 'LIVE', pageTitle: 'Serial debugging', pageSubtitle: 'Choose a device, configure it, then send and receive data.', notConnected: 'Not connected', connected: 'Connected', connectDevice: 'Connect device', connectHint: 'Choose and configure a port', noDevice: 'No device selected', authorizeHint: 'Authorize a serial port to begin', choosePort: 'Choose port', serialOptions: 'Serial connection options', authorizedPort: 'Authorized devices', chooseAuthorized: 'Choose an authorized device', serialSettings: 'Serial parameters', baudRate: 'Baud rate', custom: 'Custom', customBaud: 'Custom baud rate', dataBits: 'Data bits', stopBits: 'Stop bits', parity: 'Parity', flowControl: 'Flow control', none: 'None', noneLineEnding: 'None', even: 'Even', odd: 'Odd', noneFlow: 'None', hardwareFlow: 'Hardware', connectPort: 'Connect port', disconnectPort: 'Disconnect', selectFirst: 'Choose a device, then connect', listening: 'Connected and listening', opening: 'Opening port…', openFailed: 'Could not open the port. Check the device and parameters.', dataLog: 'Data log', text: 'Text', hex: 'HEX', showTimestamp: 'Timestamp', autoScroll: 'Auto-scroll', copy: 'Copy', export: 'Export', clear: 'Clear', timestamp: 'Timestamp', direction: 'Direction', content: 'Data', emptyTitle: 'No data yet', emptyDescription: 'Received and sent data will appear here after connection.', sendData: 'Send data', sendInput: 'Data to send', sendHexPlaceholder: 'Enter HEX bytes, e.g. 48 65 6C 6C 6F', sendPlaceholder: 'Enter data to send…', lineEnding: 'Line ending', sendShortcut: 'Ctrl / ⌘ + Enter to send', connectToSend: 'Connect to send', send: 'Send', footerText: 'Data is processed locally.', recordCount: count => `${count.toLocaleString('en-US')} records`, rxCount: count => `RX ${count.toLocaleString('en-US')} bytes`, txCount: count => `TX ${count.toLocaleString('en-US')} bytes`, timestampFormat: 'HH:mm:ss.SSS · UTF-8', retention: 'Oldest records removed to stay within the limit', retentionTitle: 'Up to 10,000 records / 10 MiB raw data', selectSuccess: 'Port selected. You can connect now.', connectedToast: 'Port connected', disconnected: 'Port disconnected', streamEnded: 'Serial stream ended', unplugged: 'Device unplugged', readFailed: 'Read failed. Reconnect the device.', chooseFailed: message => `Could not choose port: ${message}`, connectFailed: message => `Connection failed: ${message}`, readError: message => `Read failed: ${message}`, sendError: message => `Send failed: ${message}`, copied: count => `Copied ${count.toLocaleString('en-US')} records.`, exported: 'Log exported as a TXT file.', cleared: 'Log cleared.', inputRequired: 'Enter data to send.', noBytes: 'There is no data to send.', invalidBaud: 'Enter a valid baud rate.', invalidHexEmpty: 'Enter HEX bytes to send.', invalidHexChars: 'HEX may contain only 0-9 and A-F characters, separated into complete bytes.', invalidHexLength: 'HEX must contain an even number of characters.', unsupported: 'Web Serial is not supported. Use desktop Chrome or Edge over HTTPS or localhost.', insecure: 'Web Serial requires a secure context. Open this page over HTTPS or localhost.', copyFailed: message => `Copy failed: ${message}`
  }
};

const $ = (selector, root = typeof document !== 'undefined' ? document : null) => root?.querySelector(selector) || null;
const $$ = (selector, root = typeof document !== 'undefined' ? document : null) => root ? [...root.querySelectorAll(selector)] : [];
const encoder = new TextEncoder();

function t(key, ...args) {
  const value = translations[state.language]?.[key] ?? translations['zh-CN'][key] ?? key;
  return typeof value === 'function' ? value(...args) : value;
}

const state = {
  port: null,
  ports: [],
  reader: null,
  reading: false,
  log: [],
  totalBytes: 0,
  rxBytes: 0,
  txBytes: 0,
  logFormat: 'text',
  sendFormat: 'text',
  showTimestamp: true,
  language: 'zh-CN',
  decoder: null,
  selectedPort: null,
  toastTimer: null,
};

const els = {
  choosePort: $('#choose-port'),
  deviceCard: $('#device-card'),
  deviceName: $('#device-name'),
  deviceDescription: $('#device-description'),
  authorizedField: $('#authorized-field'),
  authorizedPorts: $('#authorized-ports'),
  connectionForm: $('#connection-form'),
  connectionFields: $('#connection-fields'),
  baudRate: $('#baud-rate'),
  customBaudField: $('#custom-baud-field'),
  customBaud: $('#custom-baud'),
  connectButton: $('#connect-button'),
  connectLabel: $('#connect-label'),
  connectionDot: $('#connection-dot'),
  connectionNote: $('#connection-note'),
  sessionBadge: $('#session-badge'),
  sessionLabel: $('#session-label'),
  languageSelect: $('#language-select'),
  githubLink: $('#github-link'),
  liveBadge: $('#live-badge'),
  compatibility: $('#compatibility-banner'),
  compatibilityMessage: $('#compatibility-message'),
  logEntries: $('#log-entries'),
  logPanel: $('#log-panel'),
  logViewport: $('#log-viewport'),
  emptyState: $('#empty-state'),
  emptyTitle: $('#empty-title'),
  emptyDescription: $('#empty-description'),
  logCount: $('#log-count'),
  rxCount: $('#rx-count'),
  txCount: $('#tx-count'),
  retentionNote: $('#retention-note'),
  autoScroll: $('#auto-scroll'),
  showTimestamp: $('#show-timestamp'),
  copyLog: $('#copy-log'),
  exportLog: $('#export-log'),
  clearLog: $('#clear-log'),
  sendForm: $('#send-form'),
  sendInput: $('#send-input'),
  lineEnding: $('#line-ending'),
  sendButton: $('#send-button'),
  sendLabel: $('#send-label'),
  sendError: $('#send-error'),
  toastRegion: $('#toast-region'),
};

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    const fields = ['baudRate', 'dataBits', 'stopBits', 'parity', 'flowControl', 'lineEnding'];
    for (const field of fields) {
      const element = field === 'baudRate' ? els.baudRate : document.getElementById(field.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`));
      if (element && saved[field] != null && [...element.options].some(option => option.value === String(saved[field]))) element.value = saved[field];
    }
    if (saved.customBaud && els.customBaud) els.customBaud.value = saved.customBaud;
    if (saved.autoScroll != null) els.autoScroll.checked = Boolean(saved.autoScroll);
    if (saved.showTimestamp != null) els.showTimestamp.checked = Boolean(saved.showTimestamp);
    state.showTimestamp = els.showTimestamp.checked;
    const preferredLanguage = localStorage.getItem(LANGUAGE_KEY);
    if (preferredLanguage && translations[preferredLanguage]) state.language = preferredLanguage;
    else if (navigator.language?.toLowerCase().startsWith('en')) state.language = 'en';
  } catch { /* Settings are optional. */ }
}

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      baudRate: els.baudRate.value,
      customBaud: els.customBaud.value,
      dataBits: $('#data-bits').value,
      stopBits: $('#stop-bits').value,
      parity: $('#parity').value,
      flowControl: $('#flow-control').value,
      lineEnding: els.lineEnding.value,
      autoScroll: els.autoScroll.checked,
      showTimestamp: els.showTimestamp.checked,
    }));
  } catch { /* Private browsing may reject localStorage. */ }
}

function supportsSerial() {
  return 'serial' in navigator;
}

function showCompatibility() {
  if (!supportsSerial()) {
    els.compatibilityMessage.textContent = t('unsupported');
    els.compatibility.hidden = false;
    return;
  }
  if (!window.isSecureContext && location.protocol !== 'file:') {
    els.compatibilityMessage.textContent = t('insecure');
    els.compatibility.hidden = false;
    return;
  }
  els.compatibility.hidden = true;
}

function formatTimestamp(date = new Date()) {
  const pad = (value, length = 2) => String(value).padStart(length, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function bytesToHex(bytes) {
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

function cleanText(text) {
  return String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, char => {
    const code = char.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase();
    return `\\x${code}`;
  });
}

function decodeBytes(bytes) {
  try { return cleanText(new TextDecoder('utf-8', { fatal: false }).decode(bytes)); } catch { return bytesToHex(bytes); }
}

function normalizedBytes(value) {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function parseHex(value) {
  const compact = value.trim().replace(/[\s,]+/g, '');
  if (!compact) throw new Error(t('invalidHexEmpty'));
  if (!/^[0-9a-f]+$/i.test(compact)) throw new Error(t('invalidHexChars'));
  if (compact.length % 2 !== 0) throw new Error(t('invalidHexLength'));
  const bytes = new Uint8Array(compact.length / 2);
  for (let index = 0; index < compact.length; index += 2) bytes[index / 2] = Number.parseInt(compact.slice(index, index + 2), 16);
  return bytes;
}

function lineEndingBytes(value) {
  return value === 'lf' ? '\n' : value === 'cr' ? '\r' : value === 'crlf' ? '\r\n' : '';
}

function getPortLabel(port, index = 0) {
  const info = port?.getInfo?.() || {};
  const vendor = info.usbVendorId != null ? `VID ${info.usbVendorId.toString(16).padStart(4, '0').toUpperCase()}` : '';
  const product = info.usbProductId != null ? `PID ${info.usbProductId.toString(16).padStart(4, '0').toUpperCase()}` : '';
  const ids = [vendor, product].filter(Boolean).join(' · ');
  return { name: ids || `${t('choosePort')} ${index + 1}`, detail: ids ? 'USB Serial' : t('authorizedPort') };
}

function updateDeviceCard() {
  if (!state.selectedPort) {
    els.deviceName.textContent = t('noDevice');
    els.deviceDescription.textContent = t('authorizeHint');
    els.deviceCard.classList.remove('has-device');
    return;
  }
  const index = state.ports.indexOf(state.selectedPort);
  const label = getPortLabel(state.selectedPort, index < 0 ? 0 : index);
  els.deviceName.textContent = label.name;
  els.deviceDescription.textContent = label.detail;
  els.deviceCard.classList.add('has-device');
}

function refreshAuthorizedPorts() {
  if (!supportsSerial() || typeof navigator.serial.getPorts !== 'function') return;
  navigator.serial.getPorts().then(ports => {
    state.ports = ports;
    els.authorizedPorts.replaceChildren(new Option(t('chooseAuthorized'), ''));
    ports.forEach((port, index) => {
      const label = getPortLabel(port, index);
      els.authorizedPorts.add(new Option(label.name, String(index)));
    });
    els.authorizedField.hidden = ports.length === 0;
    updateDeviceCard();
  }).catch(() => {});
}

function setConnectionUi(connected, message = connected ? t('listening') : t('selectFirst')) {
  els.sessionBadge.classList.toggle('is-connected', connected);
  els.sessionLabel.textContent = connected ? t('connected') : t('notConnected');
  els.liveBadge.classList.toggle('is-connected', connected);
  els.connectionDot.classList.toggle('is-connected', connected);
  els.connectionNote.textContent = message;
  els.connectLabel.textContent = connected ? t('disconnectPort') : t('connectPort');
  els.connectButton.classList.toggle('is-disconnect', connected);
  els.connectButton.disabled = !connected && !state.selectedPort;
  els.choosePort.disabled = connected;
  els.connectionFields.disabled = connected;
  els.sendButton.disabled = !connected;
  els.sendLabel.textContent = connected ? t('send') : t('connectToSend');
}

function connectionOptions() {
  const baudValue = els.baudRate.value === 'custom' ? els.customBaud.value : els.baudRate.value;
  const baudRate = Number(baudValue);
  if (!Number.isSafeInteger(baudRate) || baudRate < 1 || baudRate > 4294967295) throw new Error(t('invalidBaud'));
  return { baudRate, dataBits: Number($('#data-bits').value), stopBits: Number($('#stop-bits').value), parity: $('#parity').value, flowControl: $('#flow-control').value };
}

async function choosePort() {
  if (!supportsSerial() || typeof navigator.serial.requestPort !== 'function') {
    showToast(t('unsupported'), true);
    return;
  }
  try {
    const port = await navigator.serial.requestPort();
    state.selectedPort = port;
    if (!state.ports.includes(port)) state.ports.push(port);
    updateDeviceCard();
    els.connectButton.disabled = false;
    refreshAuthorizedPorts();
    showToast(t('selectSuccess'));
  } catch (error) {
    if (error?.name !== 'NotFoundError') showToast(t('chooseFailed', error.message || error), true);
  }
}

async function connect() {
  if (!state.selectedPort) return;
  let options;
  try { options = connectionOptions(); } catch (error) { showToast(error.message, true); return; }
  saveSettings();
  els.connectButton.disabled = true;
  els.connectionNote.textContent = t('opening');
  try {
    await state.selectedPort.open(options);
    state.port = state.selectedPort;
    state.reading = true;
    state.decoder = new TextDecoder('utf-8', { fatal: false });
    setConnectionUi(true);
    addSystemLog(t('connectedToast'));
    readLoop();
  } catch (error) {
    setConnectionUi(false, t('openFailed'));
    showToast(t('connectFailed', error.message || error), true);
    els.connectButton.disabled = false;
  }
}

async function disconnect(reason = t('disconnected')) {
  state.reading = false;
  const reader = state.reader;
  state.reader = null;
  if (reader) await reader.cancel().catch(() => {});
  if (state.port?.readable) {
    try { await state.port.close(); } catch { /* A detached device may already be closed. */ }
  }
  state.port = null;
  setConnectionUi(false, reason);
  addSystemLog(reason);
  refreshAuthorizedPorts();
}

async function readLoop() {
  if (!state.selectedPort) return;
  state.port = state.selectedPort;
  let streamEnded = false;
  try {
    while (state.reading && state.port?.readable) {
      state.reader = state.port.readable.getReader();
      try {
        while (state.reading) {
          const { value, done } = await state.reader.read();
          if (done) { streamEnded = true; break; }
          if (value?.length) handleReceived(value);
        }
      } catch (error) {
        if (state.reading && error?.name !== 'AbortError') throw error;
      } finally {
        state.reader.releaseLock();
        state.reader = null;
      }
      break;
    }
    if (streamEnded && state.reading) await disconnect(t('streamEnded'));
  } catch (error) {
    if (state.reading) {
      state.reading = false;
      setConnectionUi(false, t('readFailed'));
      addSystemLog(t('readError', error.message || error), true);
      showToast(t('readError', error.message || error), true);
      try { await state.port?.close(); } catch {}
      state.port = null;
      refreshAuthorizedPorts();
    }
  }
}

function handleReceived(value) {
  const bytes = normalizedBytes(value);
  let text = '';
  try { text = cleanText(state.decoder?.decode(bytes, { stream: true }) || decodeBytes(bytes)); } catch { text = bytesToHex(bytes); }
  addLog('RX', bytes, text);
}

function addSystemLog(text, isError = false) {
  addLog('SYS', new Uint8Array(), text, isError);
}

function addLog(direction, value, text = '', isError = false) {
  const bytes = normalizedBytes(value);
  const entry = { timestamp: formatTimestamp(), direction, bytes: new Uint8Array(bytes), text: direction === 'SYS' ? cleanText(text) : text, isError };
  state.log.push(entry);
  if (direction === 'RX') { state.rxBytes += bytes.byteLength; state.totalBytes += bytes.byteLength; }
  if (direction === 'TX') { state.txBytes += bytes.byteLength; state.totalBytes += bytes.byteLength; }
  let removed = false;
  while (state.log.length > MAX_LOG_ENTRIES || state.totalBytes > MAX_LOG_BYTES) {
    const old = state.log.shift();
    if (old.direction === 'RX') { state.rxBytes -= old.bytes.byteLength; state.totalBytes -= old.bytes.byteLength; }
    if (old.direction === 'TX') { state.txBytes -= old.bytes.byteLength; state.totalBytes -= old.bytes.byteLength; }
    removed = true;
  }
  if (removed) {
    els.retentionNote.classList.add('has-dropped');
    els.retentionNote.textContent = t('retention');
  }
  renderLog();
}

function displayValue(entry) {
  if (entry.direction === 'SYS') return entry.text;
  return state.logFormat === 'hex' ? bytesToHex(entry.bytes) : entry.text || (entry.bytes.length ? '…' : '');
}

function renderContinuousLog() {
  const stream = document.createElement('div');
  stream.className = 'log-stream';
  stream.setAttribute('role', 'listitem');
  let currentPart = null;
  let currentDirection = null;

  for (const entry of state.log) {
    const value = displayValue(entry);
    if (entry.direction === 'SYS') {
      currentPart = null;
      currentDirection = null;
      const systemLine = document.createElement('div');
      systemLine.className = `log-stream-system${entry.isError ? ' is-error' : ''}`;
      const direction = document.createElement('span');
      direction.className = 'log-direction';
      const directionTag = document.createElement('span');
      directionTag.textContent = entry.direction;
      direction.append(directionTag);
      const data = document.createElement('span');
      data.className = 'log-stream-data';
      data.textContent = value;
      systemLine.append(direction, data);
      stream.append(systemLine);
      continue;
    }

    if (!currentPart || currentDirection !== entry.direction) {
      currentDirection = entry.direction;
      currentPart = document.createElement('span');
      currentPart.className = 'log-stream-part';
      const direction = document.createElement('span');
      direction.className = 'log-direction';
      const directionTag = document.createElement('span');
      directionTag.textContent = entry.direction;
      direction.append(directionTag);
      currentPart.append(direction);
      stream.append(currentPart);
    }
    const data = document.createElement('span');
    data.className = 'log-stream-data';
    data.textContent = value;
    currentPart.append(data);
  }
  return stream;
}

function renderLog() {
  els.logPanel.classList.toggle('timestamp-hidden', !state.showTimestamp);
  if (!state.showTimestamp) {
    els.logEntries.replaceChildren(renderContinuousLog());
  } else {
    const fragment = document.createDocumentFragment();
    state.log.forEach(entry => {
      const row = document.createElement('div');
      row.className = 'log-row';
      row.dataset.direction = entry.direction;
      row.setAttribute('role', 'listitem');
      if (entry.isError) row.classList.add('is-error');
      const time = document.createElement('time');
      time.className = 'log-time';
      time.textContent = entry.timestamp;
      const direction = document.createElement('span');
      direction.className = 'log-direction';
      const directionTag = document.createElement('span');
      directionTag.textContent = entry.direction;
      direction.append(directionTag);
      const data = document.createElement('pre');
      data.className = 'log-data';
      data.textContent = displayValue(entry);
      if (!data.textContent) data.classList.add('is-pending');
      row.append(time, direction, data);
      fragment.append(row);
    });
    els.logEntries.replaceChildren(fragment);
  }
  els.emptyState.hidden = state.log.length > 0;
  els.logCount.textContent = t('recordCount', state.log.length);
  els.rxCount.textContent = state.rxBytes.toLocaleString(state.language === 'en' ? 'en-US' : 'zh-CN');
  els.txCount.textContent = state.txBytes.toLocaleString(state.language === 'en' ? 'en-US' : 'zh-CN');
  const hasData = state.log.some(entry => entry.direction !== 'SYS');
  els.copyLog.disabled = !state.log.length;
  els.exportLog.disabled = !state.log.length;
  els.clearLog.disabled = !state.log.length;
  if (state.log.length === 0) {
    els.emptyTitle.textContent = t('emptyTitle');
    els.emptyDescription.textContent = t('emptyDescription');
  } else if (!hasData) {
    els.emptyTitle.textContent = '';
  }
  if (els.autoScroll.checked) els.logViewport.scrollTop = els.logViewport.scrollHeight;
}

function exportText() {
  if (state.showTimestamp) return state.log.map(entry => `${entry.timestamp}  ${entry.direction.padEnd(3, ' ')}  ${displayValue(entry)}`).join('\n');
  let lastDirection = null;
  return state.log.map(entry => {
    const value = displayValue(entry);
    if (entry.direction === 'SYS') {
      lastDirection = null;
      return `${entry.direction.padEnd(3, ' ')}  ${value}\n`;
    }
    const prefix = entry.direction === lastDirection ? '' : `${entry.direction.padEnd(3, ' ')}  `;
    lastDirection = entry.direction;
    return prefix + value;
  }).join('');
}

async function copyLog() {
  const value = exportText();
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
    else {
      const area = document.createElement('textarea'); area.value = value; area.style.position = 'fixed'; area.style.opacity = '0'; document.body.append(area); area.select(); document.execCommand('copy'); area.remove();
    }
    showToast(t('copied', state.log.length));
  } catch (error) { showToast(t('copyFailed', error.message || error), true); }
}

function downloadLog() {
  const blob = new Blob([`${t('dataLog')}\n${exportText()}\n`], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  link.href = url; link.download = `serial-log-${stamp}.txt`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 500);
  showToast(t('exported'));
}

function clearLog() {
  state.log = []; state.totalBytes = 0; state.rxBytes = 0; state.txBytes = 0;
  els.retentionNote.classList.remove('has-dropped');
  els.retentionNote.innerHTML = `${t('timestampFormat').replace(' · ', '<span class="footer-dot">·</span>')}`;
  renderLog();
  showToast(t('cleared'));
}

async function sendData() {
  if (!state.port?.writable) return;
  els.sendError.hidden = true;
  els.sendInput.removeAttribute('aria-invalid');
  const raw = els.sendInput.value;
  if (!raw.trim()) { showSendError(t('inputRequired')); return; }
  let bytes;
  try {
    if (state.sendFormat === 'hex') bytes = parseHex(raw);
    else bytes = encoder.encode(raw + lineEndingBytes(els.lineEnding.value));
  } catch (error) { showSendError(error.message); return; }
  if (!bytes.length) { showSendError(t('noBytes')); return; }
  els.sendButton.disabled = true;
  try {
    const writer = state.port.writable.getWriter();
    try { await writer.write(bytes); } finally { writer.releaseLock(); }
    const text = state.sendFormat === 'hex' ? bytesToHex(bytes) : cleanText(new TextDecoder().decode(bytes));
    addLog('TX', bytes, text);
    els.sendInput.value = '';
  } catch (error) {
    showSendError(t('sendError', error.message || error));
    addSystemLog(t('sendError', error.message || error), true);
  } finally { els.sendButton.disabled = !state.port?.writable; }
}

function showSendError(message) {
  els.sendError.textContent = message;
  els.sendError.hidden = false;
  els.sendInput.setAttribute('aria-invalid', 'true');
}

function showToast(message, error = false) {
  clearTimeout(state.toastTimer);
  const toast = document.createElement('div');
  toast.className = `toast${error ? ' is-error' : ''}`;
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', 'icon');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', error ? '#i-info' : '#i-check');
  icon.append(use); toast.append(icon, document.createTextNode(message));
  els.toastRegion.replaceChildren(toast);
  state.toastTimer = setTimeout(() => { toast.remove(); }, 3600);
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('serial-workbench-theme', theme); } catch {}
  $$('.theme-control [data-theme]').forEach(button => {
    const active = button.dataset.theme === theme;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function applyAppConfig() {
  if (!els.githubLink) return;
  const configuredUrl = String(APP_CONFIG.githubUrl || '').trim();
  if (!configuredUrl) {
    els.githubLink.hidden = true;
    return;
  }
  try {
    const url = new URL(configuredUrl, document.baseURI);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported URL protocol');
    els.githubLink.href = url.href;
    els.githubLink.hidden = false;
  } catch {
    els.githubLink.hidden = true;
  }
}

function applyLanguage() {
  document.documentElement.lang = state.language === 'en' ? 'en' : 'zh-CN';
  document.title = t('appNameTitle');
  els.languageSelect.value = state.language;
  $$('[data-i18n]').forEach(element => { element.textContent = t(element.dataset.i18n); });
  $$('[data-i18n-placeholder]').forEach(element => { element.placeholder = t(element.dataset.i18nPlaceholder); });
  $$('[data-i18n-title]').forEach(element => { element.title = t(element.dataset.i18nTitle); });
  $$('[data-i18n-aria-label]').forEach(element => { element.setAttribute('aria-label', t(element.dataset.i18nAriaLabel)); });
  const themeLabels = { system: 'themeSystem', light: 'themeLight', dark: 'themeDark' };
  $$('.theme-control [data-theme]').forEach(button => { button.title = t(themeLabels[button.dataset.theme]); button.setAttribute('aria-label', button.title); });
  $('.theme-control')?.setAttribute('aria-label', t('themeGroup'));
  $$('.format-switch[data-format]')?.forEach(group => group.setAttribute('aria-label', t('logFormat')));
  $$('.format-switch[data-send]')?.forEach(group => group.setAttribute('aria-label', t('sendFormat')));
  els.sendInput.placeholder = state.sendFormat === 'hex' ? t('sendHexPlaceholder') : t('sendPlaceholder');
  els.retentionNote.title = t('retentionTitle');
  els.retentionNote.innerHTML = els.retentionNote.classList.contains('has-dropped')
    ? t('retention')
    : `${t('timestampFormat').replace(' · ', '<span class="footer-dot">·</span>')}`;
  updateDeviceCard();
  setConnectionUi(Boolean(state.port));
  showCompatibility();
  refreshAuthorizedPorts();
  renderLog();
}

function switchFormat(buttons, key, value) {
  buttons.forEach(button => {
    const active = button.dataset[key] === value;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function wireEvents() {
  els.choosePort.addEventListener('click', choosePort);
  els.authorizedPorts.addEventListener('change', () => {
    const index = Number(els.authorizedPorts.value);
    state.selectedPort = Number.isInteger(index) && index >= 0 ? state.ports[index] || null : null;
    updateDeviceCard();
    els.connectButton.disabled = !state.selectedPort;
  });
  els.connectionForm.addEventListener('submit', event => { event.preventDefault(); state.port ? disconnect() : connect(); });
  els.baudRate.addEventListener('change', () => { els.customBaudField.hidden = els.baudRate.value !== 'custom'; saveSettings(); });
  [els.customBaud, $('#data-bits'), $('#stop-bits'), $('#parity'), $('#flow-control'), els.lineEnding].forEach(input => input?.addEventListener('change', saveSettings));
  els.autoScroll.addEventListener('change', saveSettings);
  els.showTimestamp.addEventListener('change', () => { state.showTimestamp = els.showTimestamp.checked; saveSettings(); renderLog(); });
  els.languageSelect.addEventListener('change', () => {
    state.language = translations[els.languageSelect.value] ? els.languageSelect.value : 'zh-CN';
    try { localStorage.setItem(LANGUAGE_KEY, state.language); } catch {}
    applyLanguage();
  });
  $$('.theme-control [data-theme]').forEach(button => button.addEventListener('click', () => setTheme(button.dataset.theme)));
  $$('.format-switch [data-log-format]').forEach(button => button.addEventListener('click', () => { state.logFormat = button.dataset.logFormat; switchFormat($$('.format-switch [data-log-format]'), 'logFormat', state.logFormat); renderLog(); }));
  $$('.format-switch [data-send-format]').forEach(button => button.addEventListener('click', () => { state.sendFormat = button.dataset.sendFormat; switchFormat($$('.format-switch [data-send-format]'), 'sendFormat', state.sendFormat); els.lineEnding.closest('.line-ending-control').hidden = state.sendFormat === 'hex'; els.sendInput.placeholder = state.sendFormat === 'hex' ? t('sendHexPlaceholder') : t('sendPlaceholder'); els.sendInput.value = ''; els.sendError.hidden = true; }));
  els.copyLog.addEventListener('click', copyLog);
  els.exportLog.addEventListener('click', downloadLog);
  els.clearLog.addEventListener('click', clearLog);
  els.sendForm.addEventListener('submit', event => { event.preventDefault(); sendData(); });
  els.sendInput.addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); sendData(); } });
  els.sendInput.addEventListener('input', () => { els.sendError.hidden = true; els.sendInput.removeAttribute('aria-invalid'); });
  if (supportsSerial()) {
    navigator.serial.addEventListener?.('connect', refreshAuthorizedPorts);
    navigator.serial.addEventListener?.('disconnect', event => { if (state.selectedPort === event.port) disconnect(t('unplugged')); else refreshAuthorizedPorts(); });
  }
  window.addEventListener('beforeunload', () => { if (state.port) state.port.close().catch(() => {}); });
}

function init() {
  loadSettings();
  els.customBaudField.hidden = els.baudRate.value !== 'custom';
  showCompatibility();
  wireEvents();
  setTheme(document.documentElement.dataset.theme || 'system');
  applyAppConfig();
  applyLanguage();
  setConnectionUi(false);
  refreshAuthorizedPorts();
  renderLog();
}

if (typeof document !== 'undefined') init();

export { bytesToHex, cleanText, formatTimestamp, parseHex };
