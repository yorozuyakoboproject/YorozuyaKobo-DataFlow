const MAX_LOG_ENTRIES = 10000;
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const STORAGE_KEY = 'serial-workbench-settings';
const LANGUAGE_KEY = 'serial-workbench-language';
const LAST_PORT_KEY = 'serial-workbench-last-port';
const LOOPBACK_FRAME_SIZE = 64;
const LOOPBACK_INTERVAL_MS = 1;
const BAUD_TEST_MIN = 9600;
const BAUD_TEST_RESOLUTION = 9600;
const MAX_BAUD_RATE = 4294967295;
const BAUD_UNITS = [1, 1000, 1000000];
const BAUD_TEST_THRESHOLD = 0.001;
const BAUD_TEST_DURATION_MS = 2000;
const LOOPBACK_ECHO_TIMEOUT_MS = 1000;
const SERIAL_OPERATION_TIMEOUT_MS = 2000;
const SERIAL_STOP_TIMEOUT_MS = 1000;
const portOperations = new WeakMap();
const APP_CONFIG = Object.freeze({
  githubUrl: 'https://github.com/xizeyoupan/web-serial',
});

const translations = {
  'zh-CN': {
    appName: '串口工作台', appSubtitle: 'Web Serial', githubProject: 'GitHub 项目', language: '语言', themeSystem: '跟随系统', themeLight: '浅色主题', themeDark: '深色主题', themeGroup: '页面主题', serialWorkspace: '串口收发工作区', logViewport: '串口日志，可使用方向键滚动', logEntries: '串口日志记录', logFormat: '日志显示格式', sendFormat: '发送数据格式', languageSelect: '语言', appNameTitle: '串口工作台', live: '实时', pageTitle: '串口调试', pageSubtitle: '选择设备、配置参数并收发数据。', notConnected: '尚未连接', connected: '已连接', connectDevice: '连接设备', connectHint: '选择并配置串口', noDevice: '还没有选择设备', authorizeHint: '授权后即可访问你的串口', choosePort: '选择串口', serialOptions: '串口连接参数', authorizedPort: '已授权设备', chooseAuthorized: '选择已授权设备', serialSettings: '串口参数', baudRate: '波特率', custom: '自定义', customBaud: '自定义波特率', customBaudUnit: '波特率单位', dataBits: '数据位', stopBits: '停止位', parity: '校验位', flowControl: '流控制', none: '无校验', noneLineEnding: '无', even: '偶校验', odd: '奇校验', noneFlow: '无流控', hardwareFlow: '硬件流控', connectPort: '连接串口', disconnectPort: '断开串口', selectFirst: '选择设备后，点击连接串口', serialTools: '串口工具', serialToolsHint: '两项功能互斥，请手动开启或停止。', loopbackIdle: '未运行', startLoopback: '开启回环模式', stopLoopback: '停止回环模式', stoppingOperation: '正在停止…', loopbackStats: '回环统计', baudTestStats: '测速统计', baudTestMax: '测速上限（波特率）', baudTestMaxUnit: '测速上限单位', invalidBaudTestMax: '换算后的测速上限须为 9,600 至 4,294,967,295 之间的整数。', baudTestCeilingPassed: rate => `测速上限 ${rate.toLocaleString('zh-CN')} 已通过；设备极限尚未确定。`, startBaudTest: '开始回环测速', stopBaudTest: '停止回环测速', loopbackRate: '误码率', loopbackSent: '发送', loopbackReceived: '接收', loopbackErrors: '错误', baudTesting: rate => `正在测试 ${rate.toLocaleString('zh-CN')} 波特率`, baudTestPassed: rate => `最高通过波特率：${rate.toLocaleString('zh-CN')}`, baudTestUnavailable: '没有找到低误码波特率', baudTestFailed: message => `测速失败：${message}`, baudTestFailedHighest: rate => `失败前最高通过波特率：${rate.toLocaleString('zh-CN')}`, baudTestFailedNone: '本轮尚无波特率通过。', loopbackStarted: '回环模式已启动', loopbackStopped: '回环模式已停止', serialTimeout: operation => `${operation}超时，请重新连接设备；若仍无响应，请重新插拔设备。`, serialWriting: '串口发送', serialOpening: '打开串口', serialClosing: '关闭串口', serialBusy: '设备仍在处理上一次串口操作，请稍后重试或重新插拔设备。', autoConnectFailed: message => `自动连接失败：${message}`, listening: '串口已连接，正在监听数据', opening: '正在打开串口…', openFailed: '串口打开失败，请检查设备和参数', dataLog: '数据日志', text: '文本', hex: 'HEX', showTimestamp: '时间戳', autoScroll: '自动滚动', copy: '复制', export: '导出', clear: '清空', timestamp: '时间戳', direction: '方向', content: '数据内容', emptyTitle: '暂无数据', emptyDescription: '连接串口后，接收和发送的数据会显示在这里。', sendData: '发送数据', sendInput: '要发送的数据', sendPlaceholder: '输入要发送的内容…', sendHexPlaceholder: '输入十六进制字节，例如：48 65 6C 6C 6F', lineEnding: '追加换行', sendShortcut: 'Ctrl / ⌘ + Enter 发送', connectToSend: '连接后发送', send: '发送', footerText: '数据仅在本地处理。', recordCount: count => `${count.toLocaleString('zh-CN')} 条记录`, rxCount: count => `RX ${count.toLocaleString('zh-CN')} 字节`, txCount: count => `TX ${count.toLocaleString('zh-CN')} 字节`, timestampFormat: 'HH:mm:ss.SSS · UTF-8', retention: '已移除最早记录以控制容量', retentionTitle: '最多保留 10,000 条记录 / 10 MiB 原始数据', selectSuccess: '已选择串口，可以连接。', connectedToast: '串口已连接', disconnected: '串口已断开', streamEnded: '串口读取已结束', unplugged: '设备已拔出', readFailed: '读取失败，请重新连接', chooseFailed: message => `选择串口失败：${message}`, connectFailed: message => `连接失败：${message}`, readError: message => `读取失败：${message}`, sendError: message => `发送失败：${message}`, copied: count => `已复制 ${count.toLocaleString('zh-CN')} 条日志。`, exported: '日志已导出为 TXT 文件。', cleared: '日志已清空。', inputRequired: '请输入要发送的数据。', noBytes: '没有可发送的数据。', invalidBaud: '换算后的波特率须为 1 至 4,294,967,295 之间的整数。', invalidHexEmpty: '请输入要发送的 HEX 字节。', invalidHexChars: 'HEX 只能包含 0-9、A-F 字符，并以完整字节分隔。', invalidHexLength: 'HEX 字符数必须为偶数，每两个字符代表一个字节。', unsupported: '当前浏览器不支持 Web Serial。请使用桌面版 Chrome 或 Edge，并通过 HTTPS 或 localhost 打开本页面。', insecure: 'Web Serial 需要安全上下文。请通过 HTTPS 或 localhost 访问本页面。', copyFailed: message => `复制失败：${message}`
  },
  en: {
    appName: 'Serial Workbench', appSubtitle: 'Web Serial', githubProject: 'GitHub project', language: 'Language', themeSystem: 'System theme', themeLight: 'Light theme', themeDark: 'Dark theme', themeGroup: 'Theme', serialWorkspace: 'Serial workspace', logViewport: 'Serial log, use arrow keys to scroll', logEntries: 'Serial log entries', logFormat: 'Log format', sendFormat: 'Send format', languageSelect: 'Language', appNameTitle: 'Serial Workbench', live: 'LIVE', pageTitle: 'Serial debugging', pageSubtitle: 'Choose a device, configure it, then send and receive data.', notConnected: 'Not connected', connected: 'Connected', connectDevice: 'Connect device', connectHint: 'Choose and configure a port', noDevice: 'No device selected', authorizeHint: 'Authorize a serial port to begin', choosePort: 'Choose port', serialOptions: 'Serial connection options', authorizedPort: 'Authorized devices', chooseAuthorized: 'Choose an authorized device', serialSettings: 'Serial parameters', baudRate: 'Baud rate', custom: 'Custom', customBaud: 'Custom baud rate', customBaudUnit: 'Baud rate unit', dataBits: 'Data bits', stopBits: 'Stop bits', parity: 'Parity', flowControl: 'Flow control', none: 'None', noneLineEnding: 'None', even: 'Even', odd: 'Odd', noneFlow: 'None', hardwareFlow: 'Hardware', connectPort: 'Connect port', disconnectPort: 'Disconnect', selectFirst: 'Choose a device, then connect', serialTools: 'Serial tools', serialToolsHint: 'Run one tool at a time. Start and stop each manually.', loopbackIdle: 'Idle', startLoopback: 'Start loopback mode', stopLoopback: 'Stop loopback mode', stoppingOperation: 'Stopping…', loopbackStats: 'Loopback statistics', baudTestStats: 'Baud test statistics', baudTestMax: 'Baud test ceiling', baudTestMaxUnit: 'Baud test ceiling unit', invalidBaudTestMax: 'The converted test ceiling must be a whole number from 9,600 to 4,294,967,295.', baudTestCeilingPassed: rate => `Test ceiling ${rate.toLocaleString('en-US')} baud passed; the device limit has not been determined.`, startBaudTest: 'Start loopback baud test', stopBaudTest: 'Stop loopback baud test', loopbackRate: 'Error rate', loopbackSent: 'Sent', loopbackReceived: 'Received', loopbackErrors: 'Errors', baudTesting: rate => `Testing ${rate.toLocaleString('en-US')} baud`, baudTestPassed: rate => `Highest passing baud: ${rate.toLocaleString('en-US')}`, baudTestUnavailable: 'No baud rate passed the low-error threshold', baudTestFailed: message => `Baud test failed: ${message}`, baudTestFailedHighest: rate => `Highest passing baud before failure: ${rate.toLocaleString('en-US')}`, baudTestFailedNone: 'No baud rate passed in this run.', loopbackStarted: 'Loopback mode started', loopbackStopped: 'Loopback mode stopped', serialTimeout: operation => `${operation} timed out. Reconnect the device; unplug and reattach it if it remains unresponsive.`, serialWriting: 'Serial write', serialOpening: 'Opening the port', serialClosing: 'Closing the port', serialBusy: 'The previous serial operation is still pending. Try again later or unplug and reattach the device.', autoConnectFailed: message => `Automatic connection failed: ${message}`, listening: 'Connected and listening', opening: 'Opening port…', openFailed: 'Could not open the port. Check the device and parameters.', dataLog: 'Data log', text: 'Text', hex: 'HEX', showTimestamp: 'Timestamp', autoScroll: 'Auto-scroll', copy: 'Copy', export: 'Export', clear: 'Clear', timestamp: 'Timestamp', direction: 'Direction', content: 'Data', emptyTitle: 'No data yet', emptyDescription: 'Received and sent data will appear here after connection.', sendData: 'Send data', sendInput: 'Data to send', sendHexPlaceholder: 'Enter HEX bytes, e.g. 48 65 6C 6C 6F', sendPlaceholder: 'Enter data to send…', lineEnding: 'Line ending', sendShortcut: 'Ctrl / ⌘ + Enter to send', connectToSend: 'Connect to send', send: 'Send', footerText: 'Data is processed locally.', recordCount: count => `${count.toLocaleString('en-US')} records`, rxCount: count => `RX ${count.toLocaleString('en-US')} bytes`, txCount: count => `TX ${count.toLocaleString('en-US')} bytes`, timestampFormat: 'HH:mm:ss.SSS · UTF-8', retention: 'Oldest records removed to stay within the limit', retentionTitle: 'Up to 10,000 records / 10 MiB raw data', selectSuccess: 'Port selected. You can connect now.', connectedToast: 'Port connected', disconnected: 'Port disconnected', streamEnded: 'Serial stream ended', unplugged: 'Device unplugged', readFailed: 'Read failed. Reconnect the device.', chooseFailed: message => `Could not choose port: ${message}`, connectFailed: message => `Connection failed: ${message}`, readError: message => `Read failed: ${message}`, sendError: message => `Send failed: ${message}`, copied: count => `Copied ${count.toLocaleString('en-US')} records.`, exported: 'Log exported as a TXT file.', cleared: 'Log cleared.', inputRequired: 'Enter data to send.', noBytes: 'There is no data to send.', invalidBaud: 'The converted baud rate must be a whole number from 1 to 4,294,967,295.', invalidHexEmpty: 'Enter HEX bytes to send.', invalidHexChars: 'HEX may contain only 0-9 and A-F characters, separated into complete bytes.', invalidHexLength: 'HEX must contain an even number of characters.', unsupported: 'Web Serial is not supported. Use desktop Chrome or Edge over HTTPS or localhost.', insecure: 'Web Serial requires a secure context. Open this page over HTTPS or localhost.', copyFailed: message => `Copy failed: ${message}`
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
  loopback: null,
  lastSerialTool: null,
  baudTest: null,
  portOptions: null,
  connecting: false,
  disconnecting: false,
  disconnectTask: null,
  connectionId: 0,
  write: null,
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
  customBaudUnit: $('#custom-baud-unit'),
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
  serialTools: $('#serial-tools'),
  serialToolStatus: $('#serial-tool-status'),
  loopbackButton: $('#loopback-button'),
  loopbackLabel: $('#loopback-label'),
  loopbackStats: $('#loopback-stats'),
  baudTestStats: $('#baud-test-stats'),
  baudTestRate: $('#baud-test-rate'),
  baudTestSent: $('#baud-test-sent'),
  baudTestReceived: $('#baud-test-received'),
  baudTestErrors: $('#baud-test-errors'),
  baudTestMax: $('#baud-test-max'),
  baudTestMaxUnit: $('#baud-test-max-unit'),
  baudTestButton: $('#baud-test-button'),
  baudTestLabel: $('#baud-test-label'),
  baudTestResult: $('#baud-test-result'),
  loopbackRate: $('#loopback-rate'),
  loopbackSent: $('#loopback-sent'),
  loopbackReceived: $('#loopback-received'),
  loopbackErrors: $('#loopback-errors'),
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
    els.customBaudUnit.value = BAUD_UNITS.includes(Number(saved.customBaudUnit)) ? String(saved.customBaudUnit) : '1';
    updateBaudInputLimits(els.customBaud, els.customBaudUnit);
    if (saved.baudTestMax != null) {
      const unit = BAUD_UNITS.includes(Number(saved.baudTestMaxUnit)) ? String(saved.baudTestMaxUnit) : '1';
      try {
        createBaudSearch(parseBaudRate(saved.baudTestMax, unit));
        els.baudTestMax.value = String(saved.baudTestMax);
        els.baudTestMaxUnit.value = unit;
      } catch { /* Keep the default ceiling if saved values are invalid. */ }
    }
    updateBaudInputLimits(els.baudTestMax, els.baudTestMaxUnit, BAUD_TEST_MIN);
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
      customBaudUnit: els.customBaudUnit.value,
      baudTestMax: els.baudTestMax.value,
      baudTestMaxUnit: els.baudTestMaxUnit.value,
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

function parseBaudRate(value, unit = '1') {
  const multiplier = Number(unit);
  const scaled = Number(value) * multiplier;
  const baudRate = Math.round(scaled);
  // Allow binary floating-point noise when a decimal input scales to a whole baud.
  if (!BAUD_UNITS.includes(multiplier) || !Number.isSafeInteger(baudRate) || baudRate < 1 || baudRate > MAX_BAUD_RATE || Math.abs(scaled - baudRate) > Number.EPSILON * Math.max(1, Math.abs(scaled))) throw new Error(t('invalidBaud'));
  return baudRate;
}

function updateBaudInputLimits(input, unit, minimum = 1) {
  const multiplier = Number(unit.value);
  input.min = String(minimum / multiplier);
  input.max = String(MAX_BAUD_RATE / multiplier);
}

function createBaudSearch(maximum) {
  if (!Number.isSafeInteger(maximum) || maximum < BAUD_TEST_MIN || maximum > MAX_BAUD_RATE) throw new Error(t('invalidBaudTestMax'));
  return { maximum, passed: null, failed: null };
}

function nextBaudTestRate(search) {
  if (search.passed === search.maximum || search.failed === BAUD_TEST_MIN) return null;
  // Establish measured endpoints before narrowing the interval.
  if (search.passed === null) return BAUD_TEST_MIN;
  if (search.failed === null) return search.maximum;
  const gap = search.failed - search.passed;
  if (gap <= BAUD_TEST_RESOLUTION) return null;
  return search.passed + Math.floor(gap / 2);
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

function portIdentity(port) {
  const info = port?.getInfo?.() || {};
  return {
    usbVendorId: info.usbVendorId ?? null,
    usbProductId: info.usbProductId ?? null,
    bluetoothServiceClassId: info.bluetoothServiceClassId ?? null,
  };
}

function samePortIdentity(port, identity) {
  if (!identity) return false;
  const current = portIdentity(port);
  const keys = Object.keys(identity).filter(key => identity[key] != null);
  return keys.length > 0 && keys.every(key => current[key] === identity[key]);
}

function rememberPort(port) {
  const identity = portIdentity(port);
  if (!Object.values(identity).some(value => value != null)) return;
  try { localStorage.setItem(LAST_PORT_KEY, JSON.stringify(identity)); } catch { /* Optional persistence. */ }
}

function loadRememberedPort() {
  try { return JSON.parse(localStorage.getItem(LAST_PORT_KEY) || 'null'); } catch { return null; }
}

function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function encodeLoopbackFrame(sequence, frameSize = LOOPBACK_FRAME_SIZE) {
  const payloadLength = Math.max(1, frameSize - 9);
  const frame = new Uint8Array(frameSize);
  frame[0] = 0xa5; frame[1] = 0x5a;
  frame[2] = sequence & 0xff; frame[3] = (sequence >>> 8) & 0xff; frame[4] = (sequence >>> 16) & 0xff; frame[5] = (sequence >>> 24) & 0xff;
  frame[6] = payloadLength;
  for (let index = 0; index < payloadLength; index += 1) frame[7 + index] = (sequence + index) & 0xff;
  const checksum = crc16(frame.subarray(2, 7 + payloadLength));
  frame[7 + payloadLength] = checksum & 0xff;
  frame[8 + payloadLength] = checksum >>> 8;
  return frame;
}

function readUint32(bytes, offset) { return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0; }

function parseLoopbackFrames(buffer, frameSize = LOOPBACK_FRAME_SIZE) {
  const frames = [];
  let offset = 0;
  let discardedBytes = 0;
  while (buffer.length - offset >= 2) {
    if (buffer[offset] !== 0xa5 || buffer[offset + 1] !== 0x5a) { offset += 1; discardedBytes += 1; continue; }
    if (buffer.length - offset < frameSize) break;
    const frame = buffer.subarray(offset, offset + frameSize);
    const payloadLength = frame[6];
    if (payloadLength !== frameSize - 9) { offset += 2; discardedBytes += 2; continue; }
    const expected = frame[7 + payloadLength] | (frame[8 + payloadLength] << 8);
    const actual = crc16(frame.subarray(2, 7 + payloadLength));
    const sequence = readUint32(frame, 2);
    let payloadValid = true;
    for (let index = 0; index < payloadLength; index += 1) if (frame[7 + index] !== ((sequence + index) & 0xff)) { payloadValid = false; break; }
    frames.push({ sequence, bytes: frameSize, valid: expected === actual && payloadValid });
    offset += frameSize;
  }
  return { frames, remainder: buffer.slice(offset), discardedBytes };
}

function createLoopbackSession() {
  return {
    running: false, draining: false, sequence: 0, buffer: new Uint8Array(), pendingFrames: new Map(),
    sent: 0, received: 0, errors: 0, task: null, stopTask: null, finished: false, failure: null, write: null,
    stopController: new AbortController(),
  };
}

function isLoopbackActive() {
  return Boolean(state.loopback?.running || state.loopback?.draining);
}

function isSerialToolActive() {
  return isLoopbackActive() || Boolean(state.baudTest?.running);
}

function updateLoopbackStats() {
  const groups = [
    [state.loopback, els.loopbackSent, els.loopbackReceived, els.loopbackErrors, els.loopbackRate],
    [state.baudTest?.probe, els.baudTestSent, els.baudTestReceived, els.baudTestErrors, els.baudTestRate],
  ];
  for (const [session, sentElement, receivedElement, errorsElement, rateElement] of groups) {
    const sent = session?.sent || 0;
    const received = session?.received || 0;
    const errors = session?.errors || 0;
    const rate = sent ? errors / sent : 0;
    const locale = state.language === 'en' ? 'en-US' : 'zh-CN';
    if (sentElement) sentElement.textContent = sent.toLocaleString(locale) + ' B';
    if (receivedElement) receivedElement.textContent = received.toLocaleString(locale) + ' B';
    if (errorsElement) errorsElement.textContent = errors.toLocaleString(locale) + ' B';
    const percent = rate * 100;
    if (rateElement) rateElement.textContent = (percent > 0 && percent < 0.01 ? percent.toPrecision(2) : percent.toFixed(2)) + '%';
  }
}

function expireLoopbackFrames(loopback) {
  const cutoff = Date.now() - LOOPBACK_ECHO_TIMEOUT_MS;
  for (const [sequence, sentAt] of loopback.pendingFrames) {
    if (sentAt > cutoff) break;
    loopback.pendingFrames.delete(sequence);
    loopback.errors += LOOPBACK_FRAME_SIZE;
  }
}

function loopbackReceive(loopback, value) {
  const bytes = normalizedBytes(value);
  loopback.received += bytes.length;
  const merged = new Uint8Array(loopback.buffer.length + bytes.length);
  merged.set(loopback.buffer); merged.set(bytes, loopback.buffer.length);
  const parsed = parseLoopbackFrames(merged);
  loopback.buffer = parsed.remainder;
  expireLoopbackFrames(loopback);
  for (const frame of parsed.frames) {
    if (!loopback.pendingFrames.has(frame.sequence)) continue;
    if (!frame.valid) {
      // A damaged sequence cannot establish a gap. Only reject the next pending frame.
      if (frame.sequence === loopback.pendingFrames.keys().next().value) {
        loopback.pendingFrames.delete(frame.sequence);
        loopback.errors += frame.bytes;
      }
      continue;
    }
    // Serial echoes are ordered: a verified frame confirms that earlier pending frames were lost.
    for (const sequence of loopback.pendingFrames.keys()) {
      loopback.pendingFrames.delete(sequence);
      if (sequence === frame.sequence) break;
      loopback.errors += LOOPBACK_FRAME_SIZE;
    }
  }
  updateLoopbackStats();
}

function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function serialTimeout(operation) {
  const error = new Error(t('serialTimeout', t(operation)));
  error.name = 'TimeoutError';
  return error;
}

async function withSerialTimeout(task, milliseconds, operation) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => { timer = setTimeout(() => reject(serialTimeout(operation)), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function operatePort(port, operation, options) {
  // Keep ownership until the native operation settles, including cleanup after a late open.
  if (portOperations.has(port)) throw new Error(t('serialBusy'));
  const pending = { expired: false, task: null };
  portOperations.set(port, pending);
  pending.task = (async () => {
    try {
      if (operation === 'serialOpening') {
        await port.open(options);
        if (pending.expired) await port.close();
      } else await port.close();
    } finally {
      if (portOperations.get(port) === pending) portOperations.delete(port);
    }
  })();
  try {
    await withSerialTimeout(pending.task, SERIAL_OPERATION_TIMEOUT_MS, operation);
  } catch (error) {
    pending.expired = true;
    throw error;
  }
}

function writeSerial(bytes, loopback = null) {
  const port = state.port;
  const connectionId = state.connectionId;
  const writer = port.writable.getWriter();
  let cancel;
  const cancelled = new Promise((_, reject) => { cancel = reject; });
  const write = { port, cancel, task: null };
  state.write = write;
  if (loopback) loopback.write = write;
  else setConnectionUi(Boolean(state.port));
  write.task = (async () => {
    try {
      // Allow slow baud rates to finish a frame, but bound a stalled native write.
      const wireTime = bytes.length * 12 * 1000 / (state.portOptions?.baudRate || 115200);
      await withSerialTimeout(Promise.race([writer.write(bytes), cancelled]), Math.max(SERIAL_OPERATION_TIMEOUT_MS, wireTime + SERIAL_STOP_TIMEOUT_MS), 'serialWriting');
      if (state.port !== port || state.connectionId !== connectionId) throw new Error(t('disconnected'));
    } catch (error) {
      // abort itself can wait on a stuck driver; do not make UI recovery depend on it.
      void writer.abort(error).catch(() => {});
      throw error;
    } finally {
      writer.releaseLock();
      if (state.write === write) state.write = null;
      if (loopback?.write === write) loopback.write = null;
      if (!loopback) setConnectionUi(Boolean(state.port));
    }
  })();
  return write.task;
}

function requestLoopbackStop(loopback) {
  if (!loopback) return;
  loopback.running = false;
  loopback.stopController.abort();
}

function loopbackFrameInterval() {
  const baudRate = state.portOptions?.baudRate;
  if (!Number.isFinite(baudRate) || baudRate <= 0) return LOOPBACK_INTERVAL_MS;
  const wireTime = (LOOPBACK_FRAME_SIZE * 10 * 1000) / baudRate;
  return Math.max(LOOPBACK_INTERVAL_MS, Math.ceil(wireTime));
}

async function loopbackSendLoop(loopback) {
  while (loopback?.running && state.port?.writable) {
    expireLoopbackFrames(loopback);
    const sequence = loopback.sequence++ >>> 0;
    const frame = encodeLoopbackFrame(sequence);
    // An echo can arrive before writer.write resolves; start its timeout after that write completes.
    loopback.pendingFrames.set(sequence, Infinity);
    try {
      await writeSerial(frame, loopback);
      loopback.sent += frame.length;
      if (loopback.pendingFrames.has(sequence)) loopback.pendingFrames.set(sequence, Date.now());
      updateLoopbackStats();
    } catch (error) {
      loopback.pendingFrames.delete(sequence);
      loopback.failure = error;
      break;
    }
    await sleep(loopbackFrameInterval(), loopback.stopController.signal);
  }
}

function startLoopbackSession(loopback) {
  loopback.running = true;
  loopback.task = loopbackSendLoop(loopback).finally(() => {
    loopback.task = null;
    requestLoopbackStop(loopback);
    if (loopback === state.loopback) {
      if (loopback.failure && !loopback.draining && !state.disconnecting) void stopLoopback();
      setConnectionUi(Boolean(state.port));
    }
  });
}

async function stopLoopbackSession(loopback) {
  if (!loopback) return;
  requestLoopbackStop(loopback);
  try {
    await withSerialTimeout(loopback.task, SERIAL_STOP_TIMEOUT_MS, 'serialWriting');
  } catch (error) {
    loopback.failure = error;
    loopback.write?.cancel(error);
    await loopback.task;
  }
}

async function finishLoopbackSession(loopback) {
  if (!loopback) return;
  // Keep receiving while the current write and its final echo finish.
  loopback.draining = true;
  try {
    await stopLoopbackSession(loopback);
    const deadline = Date.now() + LOOPBACK_ECHO_TIMEOUT_MS;
    while (!loopback.failure && state.port && state.reading && !state.disconnecting && loopback.pendingFrames.size && Date.now() < deadline) {
      expireLoopbackFrames(loopback);
      await sleep(Math.min(10, Math.max(0, deadline - Date.now())));
    }
    loopback.errors += loopback.pendingFrames.size * LOOPBACK_FRAME_SIZE;
    loopback.pendingFrames.clear();
    if (loopback.failure) throw loopback.failure;
  } finally {
    loopback.draining = false;
    updateLoopbackStats();
  }
}

function startLoopback() {
  if (!state.port?.writable || state.write || state.connecting || state.disconnecting || isSerialToolActive()) return false;
  state.loopback = createLoopbackSession();
  state.lastSerialTool = 'loopback';
  startLoopbackSession(state.loopback);
  setConnectionUi(true);
  return true;
}

async function stopLoopback() {
  const loopback = state.loopback;
  if (!loopback || loopback.finished) return;
  if (loopback.stopTask) return loopback.stopTask;
  if (!isLoopbackActive() && !loopback.failure) return;
  loopback.stopTask = finishLoopbackSession(loopback).catch(async error => {
    addSystemLog(t('sendError', error.message || error), true);
    try { await closeActivePort(); } catch (closeError) { addSystemLog(closeError.message, true); }
    state.portOptions = null;
  }).finally(() => {
    loopback.finished = true;
    loopback.stopTask = null;
    setConnectionUi(Boolean(state.port));
  });
  setConnectionUi(Boolean(state.port));
  await loopback.stopTask;
}

function renderSerialTools() {
  if (!els.serialTools) return;
  const testing = Boolean(state.baudTest?.running);
  const looping = isLoopbackActive();
  const sending = Boolean(state.write && !testing && !looping);
  const stopping = Boolean(state.loopback?.draining || (testing && state.baudTest.stopRequested));
  if (els.serialToolStatus) {
    els.serialToolStatus.textContent = stopping ? t('stoppingOperation')
      : testing ? t('baudTesting', state.baudTest.current || BAUD_TEST_MIN)
      : looping ? t('loopbackStarted') : t('loopbackIdle');
  }
  if (els.loopbackLabel) els.loopbackLabel.textContent = state.loopback?.draining ? t('stoppingOperation') : t(looping ? 'stopLoopback' : 'startLoopback');
  if (els.loopbackButton) els.loopbackButton.disabled = state.connecting || state.disconnecting || sending || testing || Boolean(state.loopback?.draining) || (!state.port && !looping);
  const disableTestLimit = state.connecting || state.disconnecting || sending || looping || testing;
  if (els.baudTestMax) els.baudTestMax.disabled = disableTestLimit;
  if (els.baudTestMaxUnit) els.baudTestMaxUnit.disabled = disableTestLimit;
  if (els.baudTestLabel) els.baudTestLabel.textContent = testing && state.baudTest.stopRequested ? t('stoppingOperation') : t(testing ? 'stopBaudTest' : 'startBaudTest');
  if (els.baudTestButton) els.baudTestButton.disabled = state.connecting || state.disconnecting || sending || looping || (testing ? state.baudTest.stopRequested : !state.port);
  if (els.loopbackStats) els.loopbackStats.hidden = state.lastSerialTool !== 'loopback';
  if (els.baudTestStats) els.baudTestStats.hidden = state.lastSerialTool !== 'baud-test';
  if (els.baudTestResult) {
    els.baudTestResult.hidden = state.lastSerialTool !== 'baud-test' || !state.baudTest?.result;
    els.baudTestResult.textContent = state.baudTest?.result || '';
  }
  updateLoopbackStats();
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

async function listAuthorizedPorts() {
  if (!supportsSerial()) return [];
  const serial = navigator.serial;
  if (typeof serial.getPorts === 'function') return serial.getPorts();
  if (typeof serial.getDevices === 'function') return serial.getDevices();
  return [];
}

async function refreshAuthorizedPorts({ autoOpen = false } = {}) {
  if (!supportsSerial()) return;
  try {
    const ports = await listAuthorizedPorts();
    state.ports = ports;
    els.authorizedPorts.replaceChildren(new Option(t('chooseAuthorized'), ''));
    ports.forEach((port, index) => {
      const label = getPortLabel(port, index);
      els.authorizedPorts.add(new Option(label.name, String(index)));
    });
    els.authorizedField.hidden = ports.length === 0;
    const remembered = loadRememberedPort();
    const rememberedPort = ports.find(port => samePortIdentity(port, remembered));
    if (rememberedPort) state.selectedPort = rememberedPort;
    else if (ports.length === 1) state.selectedPort = ports[0];
    else if (state.selectedPort && !ports.includes(state.selectedPort)) state.selectedPort = ports.length === 1 ? ports[0] : null;
    const selectedIndex = state.selectedPort ? ports.indexOf(state.selectedPort) : -1;
    els.authorizedPorts.value = selectedIndex >= 0 ? String(selectedIndex) : '';
    updateDeviceCard();
    setConnectionUi(Boolean(state.port));
    if (autoOpen && !state.port && state.selectedPort && (ports.length === 1 || rememberedPort)) void connect(true);
  } catch { /* Permission or browser support errors are handled by the visible controls. */ }
}

function setConnectionUi(connected, message = null) {
  const active = connected || Boolean(state.baudTest?.running);
  els.sessionBadge.classList.toggle('is-connected', active);
  els.sessionLabel.textContent = active ? t('connected') : t('notConnected');
  els.liveBadge.classList.toggle('is-connected', active);
  els.connectionDot.classList.toggle('is-connected', active);
  els.connectionNote.textContent = message || t(active ? 'listening' : 'selectFirst');
  els.connectLabel.textContent = active ? t('disconnectPort') : t('connectPort');
  els.connectButton.classList.toggle('is-disconnect', active);
  els.connectButton.disabled = state.disconnecting || Boolean(state.connecting) || (!active && !state.selectedPort);
  els.choosePort.disabled = active || state.connecting || state.disconnecting;
  els.connectionFields.disabled = active || state.connecting || state.disconnecting;
  els.sendButton.disabled = state.disconnecting || !connected || Boolean(state.write) || isSerialToolActive();
  els.sendLabel.textContent = connected ? t('send') : t('connectToSend');
  renderSerialTools();
}

function connectionOptions() {
  const baudRate = els.baudRate.value === 'custom'
    ? parseBaudRate(els.customBaud.value, els.customBaudUnit.value)
    : parseBaudRate(els.baudRate.value);
  return { baudRate, dataBits: Number($('#data-bits').value), stopBits: Number($('#stop-bits').value), parity: $('#parity').value, flowControl: $('#flow-control').value };
}

async function closeActivePort() {
  state.reading = false;
  state.connectionId += 1;
  const port = state.port;
  state.port = null;
  const reader = state.reader;
  state.reader = null;
  if (reader) {
    // Release the lock even if the device never acknowledges cancellation.
    void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch {}
  }
  const write = state.write;
  if (write && write.port === port) {
    write.cancel(new Error(t('disconnected')));
    await write.task.catch(() => {});
  }
  if (port) await operatePort(port, 'serialClosing');
}

async function reopenAtBaud(baudRate, requireOpen = false) {
  if (state.disconnecting) return false;
  const port = state.selectedPort;
  const base = state.portOptions || connectionOptions();
  await closeActivePort();
  if (!port || state.disconnecting) return false;
  const options = { ...base, baudRate };
  try {
    await operatePort(port, 'serialOpening', options);
    state.port = port;
    state.portOptions = options;
    if (state.disconnecting) return false;
    state.reading = true;
    state.decoder = new TextDecoder('utf-8', { fatal: false });
    void readLoop();
    return true;
  } catch (error) {
    if (requireOpen || error.name === 'TimeoutError' || portOperations.has(port)) throw error;
    return false;
  }
}

async function waitForTestWindow(test) {
  await sleep(BAUD_TEST_DURATION_MS, test.stopController.signal);
}

function setBaudRateUi(rate) {
  if (els.baudRate.value === 'custom') {
    try {
      if (parseBaudRate(els.customBaud.value, els.customBaudUnit.value) === rate) { saveSettings(); return; }
    } catch { /* Fall back to displaying the actual connection baud. */ }
  }
  const option = [...els.baudRate.options].find(option => option.value === String(rate));
  if (option) {
    els.baudRate.value = String(rate);
    els.customBaudField.hidden = true;
  } else {
    els.baudRate.value = 'custom';
    els.customBaud.value = String(rate);
    els.customBaudUnit.value = '1';
    updateBaudInputLimits(els.customBaud, els.customBaudUnit);
    els.customBaudField.hidden = false;
  }
  saveSettings();
}

async function runBaudTest(test) {
  const search = test.search;
  for (let rate = nextBaudTestRate(search); rate !== null && !test.stopRequested && !state.disconnecting; rate = nextBaudTestRate(search)) {
    test.current = rate;
    renderSerialTools();
    const opened = await reopenAtBaud(rate);
    if (!opened) { search.failed = rate; continue; }
    if (test.stopRequested || state.disconnecting) break;
    const loopback = createLoopbackSession();
    test.probe = loopback;
    startLoopbackSession(loopback);
    const onFailure = () => { if (loopback.failure) test.stopController.abort(); };
    loopback.stopController.signal.addEventListener('abort', onFailure, { once: true });
    await waitForTestWindow(test);
    loopback.stopController.signal.removeEventListener('abort', onFailure);
    await finishLoopbackSession(loopback);
    if (test.failure) throw test.failure;
    if (test.stopRequested || state.disconnecting) break;
    const errorRate = loopback.sent ? loopback.errors / loopback.sent : 1;
    if (errorRate <= BAUD_TEST_THRESHOLD) search.passed = rate;
    else search.failed = rate;
  }
  if (state.disconnecting) return;
  const restored = await reopenAtBaud(test.initialBaud, true);
  if (state.disconnecting) return;
  if (!restored) throw new Error(t('openFailed'));
  if (!test.stopRequested) test.result = search.passed !== null ? t(search.passed === search.maximum ? 'baudTestCeilingPassed' : 'baudTestPassed', search.passed) : t('baudTestUnavailable');
}

function startBaudTest() {
  if (!state.port?.writable || state.write || state.connecting || state.disconnecting || isSerialToolActive()) return false;
  let search;
  try { search = createBaudSearch(parseBaudRate(els.baudTestMax.value, els.baudTestMaxUnit.value)); }
  catch { showToast(t('invalidBaudTestMax'), true); els.baudTestMax.focus(); return false; }
  saveSettings();
  const test = {
    running: true, stopRequested: false, current: null, result: null, task: null, probe: null, search,
    initialBaud: state.portOptions?.baudRate || connectionOptions().baudRate, stopController: new AbortController(), failure: null,
  };
  state.baudTest = test;
  state.lastSerialTool = 'baud-test';
  setConnectionUi(Boolean(state.port));
  test.task = runBaudTest(test)
    .catch(async error => {
      const best = test.search.passed;
      const passedResult = best !== null ? t('baudTestFailedHighest', best) : t('baudTestFailedNone');
      test.result = `${passedResult} ${t('baudTestFailed', error.message || error)}`;
      addSystemLog(test.result, true);
      try { await closeActivePort(); } catch (closeError) { addSystemLog(closeError.message, true); }
      state.portOptions = null;
    })
    .finally(async () => {
      await stopLoopbackSession(test.probe);
      setBaudRateUi(test.initialBaud);
      test.running = false;
      test.current = null;
      test.task = null;
      setConnectionUi(Boolean(state.port));
    });
  return true;
}

async function stopBaudTest() {
  const test = state.baudTest;
  if (!test?.running) return;
  test.stopRequested = true;
  if (test.probe?.running) {
    test.probe.draining = true;
    requestLoopbackStop(test.probe);
  }
  test.stopController.abort();
  renderSerialTools();
  await test.task;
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
    rememberPort(port);
    updateDeviceCard();
    void refreshAuthorizedPorts();
    await connect();
  } catch (error) {
    if (error?.name !== 'NotFoundError') showToast(t('chooseFailed', error.message || error), true);
  }
}

async function connect(isAutomatic = false, optionsOverride = null) {
  if (!state.selectedPort || state.connecting || state.disconnecting || state.port || state.baudTest?.running) return false;
  let options;
  try { options = optionsOverride || connectionOptions(); } catch (error) { if (!isAutomatic) showToast(error.message, true); return false; }
  state.connecting = true;
  const port = state.selectedPort;
  const connectionId = state.connectionId;
  saveSettings();
  setConnectionUi(false, t('opening'));
  els.connectionNote.textContent = t('opening');
  try {
    await operatePort(port, 'serialOpening', options);
    if (state.disconnecting || state.connectionId !== connectionId) {
      await operatePort(port, 'serialClosing');
      return false;
    }
    state.port = port;
    state.portOptions = options;
    rememberPort(port);
    state.reading = true;
    state.decoder = new TextDecoder('utf-8', { fatal: false });
    setConnectionUi(true);
    addSystemLog(t('connectedToast'));
    readLoop();
    return true;
  } catch (error) {
    setConnectionUi(false, t('openFailed'));
    if (isAutomatic) addSystemLog(t('autoConnectFailed', error.message || error), true);
    else showToast(t('connectFailed', error.message || error), true);
    return false;
  } finally {
    state.connecting = false;
    setConnectionUi(Boolean(state.port), state.port ? t('listening') : t('selectFirst'));
  }
}

async function disconnect(reason = t('disconnected')) {
  if (state.disconnectTask) return state.disconnectTask;
  state.disconnecting = true;
  setConnectionUi(Boolean(state.port));
  state.disconnectTask = (async () => {
    try {
      await stopBaudTest();
      await stopLoopback();
      await closeActivePort();
    } catch (error) {
      addSystemLog(error.message || String(error), true);
    } finally {
      state.portOptions = null;
      state.disconnecting = false;
      state.disconnectTask = null;
      setConnectionUi(false, reason);
    }
    addSystemLog(reason);
    void refreshAuthorizedPorts();
  })();
  return state.disconnectTask;
}

async function readLoop() {
  if (!state.selectedPort) return;
  const port = state.port || state.selectedPort;
  state.port = port;
  const connectionId = state.connectionId;
  const isCurrent = () => state.reading && state.port === port && state.connectionId === connectionId;
  let streamEnded = false;
  try {
    while (isCurrent() && port.readable) {
      const reader = port.readable.getReader();
      state.reader = reader;
      try {
        while (isCurrent()) {
          const { value, done } = await reader.read();
          if (!isCurrent()) break;
          if (done) { streamEnded = true; break; }
          if (value?.length) handleReceived(value);
        }
      } catch (error) {
        if (isCurrent() && error?.name !== 'AbortError') throw error;
      } finally {
        try { reader.releaseLock(); } catch {}
        if (state.reader === reader) state.reader = null;
      }
      break;
    }
    if (streamEnded && isCurrent() && !state.baudTest?.running) await disconnect(t('streamEnded'));
  } catch (error) {
    if (isCurrent()) {
      state.reading = false;
      if (state.baudTest?.running) {
        state.baudTest.failure = error;
        requestLoopbackStop(state.baudTest.probe);
        state.baudTest.stopController.abort();
        return;
      }
      addSystemLog(t('readError', error.message || error), true);
      showToast(t('readError', error.message || error), true);
      await disconnect(t('readFailed'));
    }
  }
}

function handleReceived(value) {
  const bytes = normalizedBytes(value);
  const probe = state.baudTest?.probe;
  const loopback = probe?.running || probe?.draining ? probe : state.loopback;
  if (loopback?.running || loopback?.draining) {
    loopbackReceive(loopback, bytes);
    return;
  }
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
  if (!state.port?.writable || state.write || state.disconnecting || isSerialToolActive()) return;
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
    await writeSerial(bytes);
    const text = state.sendFormat === 'hex' ? bytesToHex(bytes) : cleanText(new TextDecoder().decode(bytes));
    addLog('TX', bytes, text);
  } catch (error) {
    showSendError(t('sendError', error.message || error));
    addSystemLog(t('sendError', error.message || error), true);
    if (error.name === 'TimeoutError') await disconnect();
  } finally { els.sendButton.disabled = state.disconnecting || !state.port?.writable || isSerialToolActive(); }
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

function applyLanguage({ autoOpen = false } = {}) {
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
  void refreshAuthorizedPorts({ autoOpen });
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
    setConnectionUi(Boolean(state.port));
  });
  els.connectionForm.addEventListener('submit', event => { event.preventDefault(); state.port || state.baudTest?.running ? disconnect() : connect(); });
  els.baudRate.addEventListener('change', () => { els.customBaudField.hidden = els.baudRate.value !== 'custom'; saveSettings(); });
  els.customBaudUnit.addEventListener('change', () => { updateBaudInputLimits(els.customBaud, els.customBaudUnit); saveSettings(); });
  els.baudTestMaxUnit.addEventListener('change', () => { updateBaudInputLimits(els.baudTestMax, els.baudTestMaxUnit, BAUD_TEST_MIN); saveSettings(); });
  [els.customBaud, els.baudTestMax, $('#data-bits'), $('#stop-bits'), $('#parity'), $('#flow-control'), els.lineEnding].forEach(input => input?.addEventListener('change', saveSettings));
  els.baudTestMax.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
  els.autoScroll.addEventListener('change', saveSettings);
  els.showTimestamp.addEventListener('change', () => { state.showTimestamp = els.showTimestamp.checked; saveSettings(); renderLog(); });
  els.loopbackButton.addEventListener('click', () => isLoopbackActive() ? void stopLoopback() : startLoopback());

  els.baudTestButton.addEventListener('click', () => state.baudTest?.running ? void stopBaudTest() : startBaudTest());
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
    navigator.serial.addEventListener?.('connect', () => void refreshAuthorizedPorts());
    navigator.serial.addEventListener?.('disconnect', event => { if (state.selectedPort === event.port) void disconnect(t('unplugged')); else void refreshAuthorizedPorts(); });
  }
  window.addEventListener('beforeunload', () => { if (state.port) state.port.close().catch(() => {}); });
}

function init() {
  loadSettings();
  updateLoopbackStats();
  els.customBaudField.hidden = els.baudRate.value !== 'custom';
  showCompatibility();
  wireEvents();
  setTheme(document.documentElement.dataset.theme || 'system');
  applyAppConfig();
  applyLanguage({ autoOpen: true });
  setConnectionUi(false);
  renderLog();
}

if (typeof document !== 'undefined') init();

export { parseBaudRate, createBaudSearch, nextBaudTestRate, bytesToHex, cleanText, formatTimestamp, parseHex, crc16, encodeLoopbackFrame, parseLoopbackFrames };
