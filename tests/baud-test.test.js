import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';

const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8').replace(/^export \{.*\};\r?$/m, '');

async function waitUntil(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for serial activity');
    await delay(2);
  }
}

function setTestCeiling(app, value, unit = '1') {
  app.els.baudTestMax.value = value;
  app.els.baudTestMaxUnit.value = unit;
}

function deferred() {
  let resolve;
  const promise = new Promise(value => { resolve = value; });
  return { promise, resolve };
}

async function setup(t, { echoDelay = 40, writeDelay = 0, openDelay = 0, echo = true, splitEcho = false, transformEcho = frame => frame, maxSupportedBaud = Infinity, testWindowMs = null, savedSettings = {} } = {}) {
  const storage = new Map([['serial-workbench-settings', JSON.stringify(savedSettings)]]);
  const context = vm.createContext({
    TextEncoder, TextDecoder, Uint8Array, AbortController, setTimeout, clearTimeout, navigator: {}, window: new EventTarget(),
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  });
  vm.runInContext(source, context);
  // Keep serial streams, settings, controls and event handlers intact; skip log and toast DOM rendering.
  vm.runInContext('renderLog = () => {}; showToast = () => {};', context);
  if (testWindowMs !== null) {
    // Shorten only the observation window; keep real streams, frames, echo draining and cancellation.
    context.testWindowMs = testWindowMs;
    vm.runInContext('waitForTestWindow = test => sleep(testWindowMs, test.stopController.signal);', context);
  }
  const app = vm.runInContext('({ state, els, startLoopback, stopLoopback, startBaudTest, stopBaudTest, connect, disconnect, readLoop, wireEvents, loadSettings, setConnectionUi, sendData })', context);
  for (const key of Object.keys(app.els)) {
    app.els[key] = Object.assign(new EventTarget(), { textContent: '', value: '', checked: false, options: [], setAttribute() {}, removeAttribute() {}, focus() { this.focused = true; }, classList: { toggle() {}, add() {}, remove() {} } });
  }
  app.els.baudRate.options = [{ value: '115200' }, { value: 'custom' }];
  app.els.baudRate.value = '115200';
  app.els.customBaud.value = '115200';
  app.els.customBaudUnit.value = '1';
  app.els.baudTestMax.value = '100';
  app.els.baudTestMaxUnit.value = '1000000';
  const fields = Object.fromEntries(Object.entries({ 'data-bits': '8', 'stop-bits': '1', parity: 'none', 'flow-control': 'none', 'line-ending': 'none' }).map(([id, value]) => [id, Object.assign(new EventTarget(), { value, options: [{ value }] })]));
  context.document = { querySelector: selector => fields[selector.slice(1)] || null, querySelectorAll: () => [], getElementById: id => fields[id] || null };
  app.loadSettings();
  const timers = new Set();
  const schedule = (callback, milliseconds) => {
    const timer = setTimeout(() => { timers.delete(timer); callback(); }, milliseconds);
    timers.add(timer);
  };
  let controller;
  const port = {
    readable: null, writable: null, echo, opens: [], writes: [], closes: [], closeCalls: 0, cancels: 0,
    holds: { open: null, write: null, close: null, cancel: null },
    getInfo: () => ({ usbVendorId: 0x42bf, usbProductId: 1 }),
    failRead() { controller.error(new Error('Device read failed')); },
    async open(options) {
      this.opens.push(options.baudRate);
      await this.holds.open?.promise;
      if (options.baudRate > maxSupportedBaud) throw new Error('Unsupported baud rate');
      if (this.opens.length > 1) await delay(openDelay);
      this.baudRate = options.baudRate;
      assert.equal(this.readable, null, 'Previous serial stream must be closed before reopening');
      this.readable = new ReadableStream({
        start(value) { controller = value; },
        cancel() { controller = null; port.cancels += 1; return port.holds.cancel?.promise; },
      });
      this.writable = new WritableStream({
        async write(frame) {
          port.writes.push(frame.slice());
          const receiver = controller;
          await port.holds.write?.promise;
          if (writeDelay) await delay(writeDelay);
          if (!port.echo) return;
          frame = transformEcho(frame.slice(), port.writes.length - 1, port.baudRate);
          if (!frame) return;
          const enqueue = bytes => { if (receiver === controller && port.readable) receiver.enqueue(bytes); };
          if (splitEcho) {
            schedule(() => enqueue(frame.slice(0, 13)), echoDelay);
            schedule(() => enqueue(frame.slice(13)), echoDelay + 20);
          } else schedule(() => enqueue(frame.slice()), echoDelay);
        },
      });
    },
    async close() {
      this.closeCalls += 1;
      assert.equal(this.readable?.locked, false, 'Reader lock must be released before closing');
      assert.equal(this.writable?.locked, false, 'Writer lock must be released before closing');
      await this.holds.close?.promise;
      const session = app.state.lastSerialTool === 'baud-test' ? app.state.baudTest?.probe : app.state.loopback;
      this.closes.push({ baudRate: this.baudRate, sent: session?.sent || 0, received: session?.received || 0, errors: session?.errors || 0 });
      this.readable = null;
      this.writable = null;
      controller = null;
    },
  };
  const options = { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' };
  await port.open(options);
  Object.assign(app.state, { port, selectedPort: port, portOptions: options, reading: true });
  app.setConnectionUi(true);
  void app.readLoop();
  t.after(async () => {
    for (const hold of Object.values(port.holds)) hold?.resolve();
    await app.disconnect();
    for (const timer of timers) clearTimeout(timer);
  });
  return { app, port, options, storage };
}

for (const automatic of [false, true]) {
  test((automatic ? 'automatic' : 'manual') + ' connection leaves both tools stopped, including with legacy saved settings', async t => {
    const { app, port, options, storage } = await setup(t, { savedSettings: { operationMode: 'loopback', baudTestEnabled: true } });
    await app.disconnect();
    assert.equal(await app.connect(automatic, options), true);
    await delay(60);
    assert.equal(port.writes.length, 0);
    assert.equal(app.state.loopback, null);
    assert.equal(app.state.baudTest, null);
    assert.equal(app.els.loopbackButton.disabled, false);
    assert.equal(app.els.baudTestButton.disabled, false);
    assert.equal(app.els.loopbackStats.hidden, true);
    assert.equal(app.els.baudTestStats.hidden, true);
    const saved = JSON.parse(storage.get('serial-workbench-settings'));
    assert.equal(Object.hasOwn(saved, 'operationMode'), false);
    assert.equal(Object.hasOwn(saved, 'baudTestEnabled'), false);
  });
}

test('loopback buttons start at the current baud, block baud testing and stop after the final fragmented echo', async t => {
  const { app, port } = await setup(t, { writeDelay: 30, splitEcho: true });
  app.wireEvents();
  app.els.loopbackButton.dispatchEvent(new Event('click'));
  await waitUntil(() => port.writes.length === 1);
  const loopback = app.state.loopback;
  assert.equal(app.els.loopbackLabel.textContent, '停止回环模式');
  assert.equal(app.els.baudTestButton.disabled, true);
  assert.equal(app.els.sendButton.disabled, true);
  assert.equal(app.els.baudTestMax.disabled, true);
  assert.equal(app.els.baudTestMaxUnit.disabled, true);
  assert.equal(app.els.loopbackStats.hidden, false);
  assert.equal(app.els.baudTestStats.hidden, true);
  assert.equal(app.startBaudTest(), false);
  assert.equal(app.startLoopback(), false);
  assert.equal(app.state.baudTest, null);
  app.els.loopbackButton.dispatchEvent(new Event('click'));
  const finishing = loopback.stopTask;
  assert.equal(loopback.running, false);
  assert.equal(loopback.draining, true);
  assert.equal(app.startBaudTest(), false, 'Draining must retain exclusive access');
  assert.equal(app.startLoopback(), false);
  await finishing;
  await delay(60);
  assert.equal(port.writes.length, 1);
  assert.deepEqual(port.opens, [115200]);
  assert.equal(loopback.sent, 64);
  assert.equal(loopback.received, 64);
  assert.equal(loopback.errors, 0);
  assert.equal(loopback.buffer.length, 0);
  assert.equal(loopback.draining, false);
  assert.equal(app.els.loopbackButton.disabled, false);
  assert.equal(app.els.baudTestButton.disabled, false);
  assert.equal(app.els.sendButton.disabled, false);
  assert.equal(app.els.loopbackLabel.textContent, '开启回环模式');
  assert.equal(app.state.log.length, 0, 'Hardware echo belongs to the loopback statistics');
});

test('stopping loopback times out when the final echo is missing', { timeout: 5000 }, async t => {
  const { app } = await setup(t, { echo: false });
  app.startLoopback();
  await waitUntil(() => app.state.loopback.sent > 0);
  await app.stopLoopback();
  assert.ok(app.state.loopback.sent > 0);
  assert.equal(app.state.loopback.received, 0);
  assert.equal(app.state.loopback.running, false);
  assert.equal(app.state.loopback.draining, false);
  assert.equal(app.els.loopbackRate.textContent, '100.00%');
});

test('loopback does not count delayed echoes as errors while running or stopping', async t => {
  const { app } = await setup(t, { echoDelay: 120 });
  app.startLoopback();
  await waitUntil(() => app.state.loopback.sent >= 128);
  assert.equal(app.state.loopback.received, 0);
  assert.equal(app.els.loopbackErrors.textContent, '0 B');
  assert.equal(app.els.loopbackRate.textContent, '0.00%');
  await app.stopLoopback();
  assert.equal(app.state.loopback.received, app.state.loopback.sent);
  assert.equal(app.state.loopback.errors, 0);
  assert.equal(app.els.loopbackErrors.textContent, '0 B');
});

test('loopback accumulates dropped and damaged frames once and retains errors after healthy echoes', async t => {
  const { app, port } = await setup(t, { transformEcho(frame, index) {
    if (index === 0 || index === 8) return null;
    if (index === 1 || index === 6) frame[20] ^= 1;
    if (index === 4) frame[0] ^= 1;
    if (index === 10) frame[2] = 0xfe;
    return frame;
  } });
  app.startLoopback();
  await waitUntil(() => app.state.loopback.received >= 16 * 64);
  assert.equal(app.state.loopback.errors, 6 * 64);
  assert.equal(app.els.loopbackErrors.textContent, '384 B');
  const sent = app.state.loopback.sent;
  await waitUntil(() => app.state.loopback.sent >= sent + 5 * 64);
  assert.equal(app.state.loopback.errors, 6 * 64, 'Healthy data must retain confirmed errors');
  await app.stopLoopback();
  assert.equal(app.state.loopback.errors, 6 * 64, 'Stopping must not count missing frames twice');
  assert.equal(app.state.loopback.received, app.state.loopback.sent - 2 * 64);
  const expectedRate = (6 * 64 / app.state.loopback.sent * 100).toFixed(2) + '%';
  assert.equal(app.els.loopbackRate.textContent, expectedRate);
  assert.ok(port.writes.length > 16);
});

test('loopback counts echo timeouts during a run and retains them when reception resumes', { timeout: 5000 }, async t => {
  const { app, port } = await setup(t, { echo: false });
  app.startLoopback();
  await waitUntil(() => app.state.loopback.errors > 0);
  assert.equal(app.state.loopback.running, true);
  const missingFrames = port.writes.length;
  port.echo = true;
  await waitUntil(() => app.state.loopback.received >= 4 * 64);
  assert.equal(app.state.loopback.errors, missingFrames * 64);
  await app.stopLoopback();
  assert.equal(app.state.loopback.errors, missingFrames * 64);
});

test('loopback adds missing final echoes to earlier corruption after draining', async t => {
  const { app } = await setup(t, { transformEcho(frame, index) {
    if (index === 0) frame[20] ^= 1;
    return index < 2 ? frame : null;
  } });
  app.startLoopback();
  await waitUntil(() => app.state.loopback.received === 128 && app.state.loopback.sent > 128);
  await app.stopLoopback();
  assert.equal(app.state.loopback.errors, app.state.loopback.sent - 64, 'Only the one healthy frame should be excluded');
});

test('default baud search reaches 100M, reports the ceiling and restores the original baud without starting loopback', { timeout: 20000 }, async t => {
  const { app, port, storage } = await setup(t);
  app.startBaudTest();
  await app.state.baudTest.task;
  assert.equal(app.state.baudTest.running, false);
  assert.match(app.state.baudTest.result, /测速上限 100,000,000 已通过.*设备极限尚未确定/);
  assert.ok(port.opens.includes(100000000));
  assert.equal(app.els.baudTestMax.value, '100');
  assert.equal(app.els.baudTestMaxUnit.value, '1000000');
  assert.equal(app.els.baudTestMax.disabled, false);
  assert.equal(app.els.baudTestMaxUnit.disabled, false);
  assert.equal(JSON.parse(storage.get('serial-workbench-settings')).baudTestMax, '100');
  assert.equal(JSON.parse(storage.get('serial-workbench-settings')).baudTestMaxUnit, '1000000');
  assert.equal(app.state.portOptions.baudRate, 115200);
  assert.equal(app.els.baudRate.value, '115200');
  assert.equal(port.opens.at(-1), 115200);
  assert.equal(app.state.loopback, null);
  assert.equal(app.state.baudTest.probe.running, false);
  assert.equal(app.state.baudTest.probe.draining, false);
  assert.equal(app.els.loopbackButton.disabled, false);
  assert.equal(app.els.baudTestButton.disabled, false);
  assert.equal(app.els.baudTestResult.hidden, false);
  const trials = port.closes.filter(trial => trial.sent > 0);
  assert.equal(trials.length, 2, 'Passing both endpoints reaches the ceiling without extra probes');
  for (const trial of trials) {
    assert.equal(trial.received, trial.sent, 'Every trial must drain before switching baud');
    assert.equal(trial.errors, 0);
  }
  const writes = port.writes.length;
  await delay(60);
  assert.equal(port.writes.length, writes);
  assert.equal(app.state.log.some(entry => entry.direction === 'RX'), false);
});

test('baud test buttons block loopback, drain on stop and require another manual start', async t => {
  const { app, port } = await setup(t);
  app.wireEvents();
  app.els.baudTestButton.dispatchEvent(new Event('click'));
  await waitUntil(() => app.state.baudTest.probe?.sent > 0);
  const trial = app.state.baudTest.probe;
  assert.equal(app.els.loopbackButton.disabled, true);
  assert.equal(app.els.baudTestButton.disabled, false);
  assert.equal(app.els.baudTestLabel.textContent, '停止回环测速');
  assert.equal(app.els.baudTestMax.disabled, true);
  assert.equal(app.els.baudTestMaxUnit.disabled, true);
  assert.equal(app.els.baudTestStats.hidden, false);
  assert.equal(app.els.loopbackStats.hidden, true);
  assert.equal(app.startLoopback(), false);
  assert.equal(app.startBaudTest(), false);
  app.els.baudTestButton.dispatchEvent(new Event('click'));
  assert.equal(app.state.baudTest.stopRequested, true);
  assert.equal(app.startLoopback(), false);
  await app.state.baudTest.task;
  assert.equal(trial.received, trial.sent);
  assert.equal(trial.draining, false);
  assert.equal(trial.running, false);
  assert.equal(app.state.baudTest.running, false);
  assert.equal(app.state.baudTest.result, null);
  assert.equal(app.state.portOptions.baudRate, 115200);
  assert.equal(app.state.port, port);
  assert.equal(app.state.loopback, null);
  assert.deepEqual(port.opens, [115200, 9600, 115200]);
  const writes = port.writes.length;
  await delay(60);
  assert.equal(port.writes.length, writes, 'Stopping must leave both tools idle');
  assert.equal(app.startLoopback(), true);
  await waitUntil(() => app.state.loopback.sent > 0);
  await app.stopLoopback();
  assert.equal(app.state.loopback.received, app.state.loopback.sent);
  assert.equal(app.state.baudTest.probe, trial, 'Manual loopback must keep its own statistics');
  assert.equal(app.els.loopbackStats.hidden, false);
  assert.equal(app.els.baudTestStats.hidden, true);
});

for (const stage of ['sending', 'draining', 'opening']) {
  test('disconnecting while ' + stage + ' never restores or restarts the baud test', { timeout: 10000 }, async t => {
    const { app, port } = await setup(t, { echo: stage !== 'draining', openDelay: stage === 'opening' ? 100 : 0 });
    app.startBaudTest();
    if (stage === 'opening') await waitUntil(() => port.opens.length === 2);
    else if (stage === 'draining') await waitUntil(() => app.state.baudTest.probe?.draining);
    else await waitUntil(() => app.state.baudTest.probe?.sent > 0);
    const openCount = port.opens.length;
    await app.disconnect();
    const writeCount = port.writes.length;
    await delay(60);
    assert.equal(port.opens.length, openCount);
    assert.equal(port.writes.length, writeCount);
    assert.equal(app.state.port, null);
    assert.equal(app.state.reader, null);
    assert.equal(app.state.reading, false);
    assert.equal(app.state.portOptions, null);
    assert.equal(app.state.loopback, null);
    assert.equal(Boolean(app.state.baudTest.probe?.running), false);
    assert.equal(Boolean(app.state.baudTest.probe?.draining), false);
    assert.equal(app.state.baudTest.running, false);
    assert.equal(app.state.baudTest.result, null);
    assert.equal(app.els.loopbackButton.disabled, true);
    assert.equal(app.els.baudTestButton.disabled, true);
    assert.equal(port.readable, null, 'Serial stream must close with its locks released');
    assert.equal(port.writable, null);
    if (stage === 'opening') assert.equal(writeCount, 0);
  });
}

test('disconnect waits for the current loopback write and releases both stream locks', async t => {
  const { app, port, options } = await setup(t, { writeDelay: 30 });
  app.startLoopback();
  await waitUntil(() => port.writes.length > 0);
  await app.disconnect();
  assert.equal(port.writes.length, 1);
  assert.equal(port.readable, null);
  assert.equal(port.writable, null);
  assert.equal(app.state.port, null);
  assert.equal(app.state.loopback.running, false);
  assert.equal(await app.connect(true, options), true);
  await delay(60);
  assert.equal(port.writes.length, 1, 'Reconnecting must not resume loopback');
  assert.equal(app.state.loopback.running, false);
});

test('the disconnect button cancels a baud test while its port is reopening', async t => {
  const { app, port } = await setup(t, { openDelay: 100 });
  app.wireEvents();
  app.startBaudTest();
  await waitUntil(() => port.opens.length === 2);
  assert.equal(app.state.port, null);
  assert.equal(app.els.connectButton.disabled, false);
  assert.equal(app.els.connectLabel.textContent, '断开串口');
  const event = new Event('submit', { cancelable: true });
  app.els.connectionForm.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(app.state.disconnecting, true);
  await waitUntil(() => !app.state.baudTest.running && !app.state.disconnecting);
  assert.equal(app.state.port, null);
  assert.equal(port.readable, null);
  assert.equal(port.writable, null);
  assert.equal(port.writes.length, 0);
  assert.deepEqual(port.opens, [115200, 9600]);
});


for (const mode of ['loopback', 'baud-test']) {
  for (const action of ['stop', 'disconnect']) {
    test(`${action} recovers from a stalled ${mode} write on VID 42BF and ignores its late completion`, { timeout: 6000 }, async t => {
      const { app, port, options } = await setup(t);
      const hold = port.holds.write = deferred();
      if (mode === 'loopback') app.startLoopback();
      else app.startBaudTest();
      await waitUntil(() => port.writes.length === 1);
      const session = mode === 'loopback' ? app.state.loopback : app.state.baudTest.probe;
      const writable = port.writable;
      const started = Date.now();
      if (action === 'disconnect') await app.disconnect();
      else if (mode === 'loopback') await app.stopLoopback();
      else await app.stopBaudTest();
      assert.ok(Date.now() - started < 2500, 'A stuck write must not hold the stop UI indefinitely');
      assert.equal(session.running, false);
      assert.equal(session.draining, false);
      assert.equal(session.sent, 0, 'An unfinished write must not be reported as sent');
      assert.equal(session.errors, 0, 'An unfinished write must not be counted as a missing echo');
      assert.equal(writable.locked, false);
      assert.equal(app.state.port, null);
      assert.equal(app.state.reader, null);
      assert.equal(app.state.write, null);
      assert.equal(Boolean(app.state.baudTest?.running), false);
      assert.equal(app.state.disconnecting, false);
      assert.equal(app.els.serialToolStatus.textContent, '未运行');
      assert.equal(app.els.baudRate.value, '115200');
      assert.equal(port.opens.length, mode === 'loopback' ? 1 : 2, 'A failed test must not reopen an unresponsive device');
      assert.ok(app.state.log.some(entry => entry.isError && /串口发送超时/.test(entry.text)));
      port.holds.write = null;
      assert.equal(await app.connect(true, options), true);
      assert.equal(app.startLoopback(), true);
      await waitUntil(() => app.state.loopback.sent > 0);
      const replacement = app.state.loopback;
      hold.resolve();
      await delay(60);
      assert.equal(app.state.loopback, replacement);
      assert.equal(replacement.running, true, 'A late native completion must not stop the new session');
      assert.equal(session.sent, 0, 'Late completion must not change the old statistics');
      await app.stopLoopback();
      assert.equal(replacement.received, replacement.sent);
      assert.equal(replacement.errors, 0);
    });
  }
}

test('a stalled write also times out without a stop click', { timeout: 5000 }, async t => {
  const { app, port } = await setup(t);
  port.holds.write = deferred();
  app.startLoopback();
  await waitUntil(() => app.state.loopback.finished);
  assert.equal(app.state.port, null);
  assert.equal(app.state.loopback.sent, 0);
  assert.equal(app.els.serialToolStatus.textContent, '未运行');
  assert.ok(app.state.log.some(entry => /串口发送超时/.test(entry.text)));
});

test('a very low baud rate does not make the send interval block stopping', { timeout: 1000 }, async t => {
  const { app } = await setup(t);
  app.state.portOptions.baudRate = 1;
  app.startLoopback();
  await waitUntil(() => app.state.loopback.sent > 0);
  await app.stopLoopback();
  assert.equal(app.state.loopback.received, app.state.loopback.sent);
  assert.equal(app.state.loopback.errors, 0);
});

test('a reader cancellation that never resolves cannot block baud changes, stopping or disconnecting', { timeout: 3000 }, async t => {
  const { app, port } = await setup(t);
  port.holds.cancel = deferred();
  app.startBaudTest();
  await waitUntil(() => app.state.baudTest.probe?.sent > 0);
  await app.stopBaudTest();
  assert.equal(app.state.baudTest.running, false);
  assert.equal(app.state.portOptions.baudRate, 115200);
  assert.equal(app.state.baudTest.probe.errors, 0);
  await app.disconnect();
  assert.ok(port.cancels >= 3);
  assert.equal(app.state.port, null);
  assert.equal(app.state.reader, null);
  assert.equal(port.readable, null);
});

for (const operation of ['open', 'close']) {
  for (const action of ['stop', 'disconnect']) {
    test(`${action} during a baud test bounds a stalled ${operation} and quarantines the port until late cleanup`, { timeout: 6000 }, async t => {
      const { app, port, options } = await setup(t);
      const hold = port.holds[operation] = deferred();
      app.startBaudTest();
      await waitUntil(() => operation === 'open' ? port.opens.length === 2 : port.closeCalls === 1);
      if (action === 'stop') await app.stopBaudTest();
      else await app.disconnect();
      assert.equal(app.state.baudTest.running, false);
      assert.equal(app.state.disconnecting, false);
      assert.equal(app.state.baudTest.probe, null);
      assert.match(app.state.baudTest.result, /超时/);
      assert.equal(app.state.port, null);
      assert.equal(app.els.baudRate.value, '115200');
      assert.equal(app.els.serialToolStatus.textContent, '未运行');
      const openCount = port.opens.length;
      assert.equal(await app.connect(true, options), false, 'Reconnecting must not overlap a pending native operation');
      assert.equal(port.opens.length, openCount);
      assert.ok(app.state.log.some(entry => /上一次串口操作/.test(entry.text)));
      hold.resolve();
      port.holds[operation] = null;
      await waitUntil(() => port.closes.length === (operation === 'open' ? 2 : 1));
      assert.equal(port.readable, null, 'A late open must close itself instead of reconnecting');
      assert.equal(app.state.port, null);
      assert.equal(port.writes.length, 0);
      assert.equal(await app.connect(true, options), true);
      await delay(60);
      assert.equal(app.state.port, port);
      assert.equal(app.state.baudTest.running, false);
      assert.equal(port.writes.length, 0);
    });
  }
}

test('disconnecting bounds a stalled port close and recovers after it eventually completes', { timeout: 6000 }, async t => {
  const { app, port, options } = await setup(t);
  const hold = port.holds.close = deferred();
  app.startLoopback();
  await waitUntil(() => app.state.loopback.sent > 0);
  await app.disconnect();
  assert.equal(app.state.disconnecting, false);
  assert.equal(app.state.port, null);
  assert.equal(app.els.connectButton.disabled, false);
  assert.equal(app.els.serialToolStatus.textContent, '未运行');
  assert.ok(app.state.log.some(entry => /关闭串口超时/.test(entry.text)));
  assert.equal(await app.connect(true, options), false);
  hold.resolve();
  port.holds.close = null;
  await waitUntil(() => port.closes.length === 1);
  assert.equal(await app.connect(true, options), true);
  await delay(60);
  assert.equal(app.state.port, port);
  assert.equal(app.state.loopback.running, false);
});

test('connection opening has a timeout and a late success cannot silently reconnect', { timeout: 6000 }, async t => {
  const { app, port, options } = await setup(t);
  await app.disconnect();
  const hold = port.holds.open = deferred();
  assert.equal(await app.connect(true, options), false);
  assert.equal(app.state.connecting, false);
  assert.equal(app.state.port, null);
  assert.equal(app.els.connectButton.disabled, false);
  assert.equal(app.els.choosePort.disabled, false);
  assert.ok(app.state.log.some(entry => /打开串口超时/.test(entry.text)));
  const opens = port.opens.length;
  assert.equal(await app.connect(true, options), false);
  assert.equal(port.opens.length, opens);
  hold.resolve();
  port.holds.open = null;
  await waitUntil(() => port.closes.length === 2);
  assert.equal(app.state.port, null);
  assert.equal(port.readable, null);
  assert.equal(await app.connect(true, options), true);
});


test('ordinary sends retain their input and keep both tools away from an active writer', async t => {
  const { app, port } = await setup(t, { writeDelay: 100 });
  app.els.sendInput.value = 'hello';
  app.els.lineEnding.value = 'none';
  const sending = app.sendData();
  await waitUntil(() => port.writes.length === 1);
  assert.equal(app.els.sendButton.disabled, true);
  assert.equal(app.els.loopbackButton.disabled, true);
  assert.equal(app.els.baudTestButton.disabled, true);
  assert.equal(app.startLoopback(), false);
  assert.equal(app.startBaudTest(), false);
  await app.sendData();
  assert.equal(port.writes.length, 1, 'A repeated keyboard shortcut must not acquire a second writer');
  await sending;
  assert.equal(app.els.sendInput.value, 'hello');
  assert.equal(app.els.loopbackButton.disabled, false);
  assert.equal(app.els.baudTestButton.disabled, false);
  assert.equal(app.state.port, port);
});

test('ordinary stalled sends can be disconnected without leaving the controls disabled', { timeout: 3000 }, async t => {
  const { app, port } = await setup(t);
  port.holds.write = deferred();
  app.els.sendInput.value = 'hello';
  app.els.lineEnding.value = 'none';
  const sending = app.sendData();
  await waitUntil(() => port.writes.length === 1);
  await app.disconnect();
  await sending;
  assert.equal(app.els.sendInput.value, 'hello');
  assert.equal(app.state.port, null);
  assert.equal(app.state.write, null);
  assert.equal(app.state.disconnecting, false);
  assert.equal(app.els.connectButton.disabled, false);
});

test('a read failure ends baud testing and retains the original baud without reopening', { timeout: 3000 }, async t => {
  const { app, port } = await setup(t);
  app.startBaudTest();
  await waitUntil(() => app.state.baudTest.probe?.sent > 0);
  const task = app.state.baudTest.task;
  port.failRead();
  await task;
  assert.equal(app.state.baudTest.running, false);
  assert.match(app.state.baudTest.result, /Device read failed/);
  assert.match(app.state.baudTest.result, /本轮尚无波特率通过/);
  assert.equal(app.els.baudRate.value, '115200');
  assert.equal(app.state.port, null);
  assert.equal(port.opens.length, 2);
  assert.equal(app.state.baudTest.probe.running, false);
  assert.equal(app.state.baudTest.probe.draining, false);
});


test('custom baud ceiling reaches the unsigned 32-bit boundary and keeps original connection settings', { timeout: 20000 }, async t => {
  const { app, port, options, storage } = await setup(t);
  app.state.language = 'en';
  setTestCeiling(app, '4294967295');
  assert.equal(app.startBaudTest(), true);
  await app.state.baudTest.task;
  assert.ok(port.opens.includes(4294967295), 'The full configured ceiling must reach port.open without integer overflow');
  assert.match(app.state.baudTest.result, /Test ceiling 4,294,967,295 baud passed; the device limit has not been determined/);
  assert.deepEqual({ ...app.state.portOptions }, options);
  assert.equal(app.els.baudRate.value, '115200');
  assert.equal(JSON.parse(storage.get('serial-workbench-settings')).baudTestMax, '4294967295');
});

function assertRefinedBoundary(app, limit) {
  const { passed, failed } = app.state.baudTest.search;
  assert.ok(passed <= limit && failed > limit, 'Both measured bounds must surround the simulated device limit');
  assert.ok(failed - passed <= 9600, 'The final baud interval must be within 9600');
  assert.ok(limit - passed < 9600);
  assert.equal(app.state.baudTest.result, `最高通过波特率：${passed.toLocaleString('zh-CN')}`);
  assert.equal(app.state.portOptions.baudRate, 115200);
  return { passed, failed };
}

test('driver rejection refines a non-preset limit to within 9600 and restores the original baud', { timeout: 5000 }, async t => {
  const limit = 12345678;
  const { app, port } = await setup(t, { maxSupportedBaud: limit, testWindowMs: 40, echoDelay: 5 });
  setTestCeiling(app, '500000000');
  assert.equal(app.startBaudTest(), true);
  await app.state.baudTest.task;
  const { passed, failed } = assertRefinedBoundary(app, limit);
  assert.ok(passed > 12000000, 'Continue refining between the old 12M and 16M presets');
  assert.ok(port.opens.includes(passed) && port.opens.includes(failed));
  assert.equal(port.opens[1], 9600);
  assert.equal(port.opens[2], 500000000);
  assert.equal(port.opens.at(-1), 115200);
  assert.ok(port.opens.length <= 24);
  for (const trial of port.closes.filter(trial => trial.sent > 0)) {
    assert.equal(trial.received, trial.sent, 'Drain every successful probe before changing baud');
    assert.equal(trial.errors, 0);
  }
});

test('echo corruption refines the numeric interval rather than stopping at a preset baud', { timeout: 5000 }, async t => {
  const limit = 23145678;
  const { app, port } = await setup(t, { testWindowMs: 40, echoDelay: 5, transformEcho(frame, index, baudRate) {
    if (baudRate > limit) frame[20] ^= 1;
    return frame;
  } });
  app.startBaudTest();
  await app.state.baudTest.task;
  const { passed, failed } = assertRefinedBoundary(app, limit);
  const trials = port.closes.filter(trial => trial.sent > 0);
  assert.ok(trials.some(trial => trial.baudRate === passed && trial.errors === 0));
  assert.ok(trials.some(trial => trial.baudRate === failed && trial.errors === trial.sent));
  assert.ok(trials.every(trial => trial.received === trial.sent), 'Final echoes must be included in every pass/fail decision');
});

test('a passing minimum ceiling needs one probe and a failing minimum reports no passing baud', { timeout: 5000 }, async t => {
  for (const valid of [true, false]) {
    await t.test(valid ? 'minimum passes' : 'minimum fails', async inner => {
      const { app, port } = await setup(inner, { testWindowMs: 40, echoDelay: 5, transformEcho(frame) {
        if (!valid) frame[20] ^= 1;
        return frame;
      } });
      setTestCeiling(app, valid ? '9600' : '100000000');
      app.startBaudTest();
      await app.state.baudTest.task;
      assert.deepEqual(port.opens, [115200, 9600, 115200]);
      assert.equal(app.state.baudTest.search.passed, valid ? 9600 : null);
      assert.equal(app.state.baudTest.search.failed, valid ? null : 9600);
      assert.match(app.state.baudTest.result, valid ? /测速上限 9,600 已通过/ : /没有找到低误码波特率/);
    });
  }
});

for (const action of ['stop', 'disconnect']) {
  test(action + ' during numeric refinement ends all probes and keeps the original baud setting', { timeout: 5000 }, async t => {
    const { app, port } = await setup(t, { maxSupportedBaud: 12345678, testWindowMs: 200, echoDelay: 5 });
    app.startBaudTest();
    await waitUntil(() => app.state.baudTest.search.failed !== null && app.state.baudTest.current !== 9600 && app.state.baudTest.probe?.running);
    const opens = port.opens.length;
    if (action === 'stop') await app.stopBaudTest();
    else await app.disconnect();
    const writes = port.writes.length;
    await delay(60);
    assert.equal(port.writes.length, writes);
    assert.equal(port.opens.length, opens + (action === 'stop' ? 1 : 0));
    assert.equal(app.state.baudTest.running, false);
    assert.equal(app.state.baudTest.result, null);
    assert.equal(app.els.baudRate.value, '115200');
    if (action === 'stop') {
      assert.equal(app.state.portOptions.baudRate, 115200);
      assert.equal(port.opens.at(-1), 115200);
      assert.equal(app.state.baudTest.probe.received, app.state.baudTest.probe.sent);
    } else assert.equal(app.state.port, null);
  });
}

test('invalid ceilings leave the connection intact; editing persists and Enter does not submit the connection form', async t => {
  const { app, port, storage } = await setup(t);
  app.wireEvents();
  for (const value of ['', '9599', '9600.5', '4294967296']) {
    setTestCeiling(app, value);
    assert.equal(app.startBaudTest(), false);
    assert.equal(app.state.baudTest, null);
    assert.equal(app.state.port, port);
    assert.equal(app.els.baudTestMax.focused, true);
    assert.deepEqual(port.opens, [115200]);
  }
  setTestCeiling(app, '12345678');
  app.els.baudTestMax.dispatchEvent(new Event('change'));
  assert.equal(JSON.parse(storage.get('serial-workbench-settings')).baudTestMax, '12345678');
  const enter = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' });
  app.els.baudTestMax.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, true);
  assert.equal(app.state.port, port);
  assert.equal(app.startBaudTest(), true);
  assert.equal(app.state.baudTest.search.maximum, 12345678, 'Include an exact custom ceiling');
  setTestCeiling(app, '100000000');
  assert.equal(app.state.baudTest.search.maximum, 12345678, 'Keep the chosen range fixed for the active test');
  await app.stopBaudTest();
});

test('saved test ceilings restore only valid values and never start a tool', async t => {
  for (const [saved, expected, unit] of [[256000000, '256000000', '1'], ['4294967295', '4294967295', '1'], [4294967296, '100', '1000000'], [9600.5, '100', '1000000'], [null, '100', '1000000']]) {
    await t.test(String(saved), async inner => {
      const { app, port } = await setup(inner, { savedSettings: { baudTestMax: saved } });
      assert.equal(app.els.baudTestMax.value, expected);
      assert.equal(app.els.baudTestMaxUnit.value, unit);
      assert.equal(app.state.baudTest, null);
      assert.equal(port.writes.length, 0);
    });
  }
});


for (const language of ['zh-CN', 'en']) {
  test(`a failed refinement displays this run's highest confirmed pass in ${language}`, { timeout: 5000 }, async t => {
    const { app, port, options } = await setup(t, { maxSupportedBaud: 12345678, testWindowMs: 200, echoDelay: 5 });
    app.state.language = language;
    app.startBaudTest();
    await waitUntil(() => app.state.baudTest.search.passed > 9600 && app.state.baudTest.current > app.state.baudTest.search.passed && app.state.baudTest.probe?.running && app.state.baudTest.probe.sent > 0);
    const testRun = app.state.baudTest;
    const highest = testRun.search.passed;
    const unconfirmed = testRun.current;
    const task = testRun.task;
    port.failRead();
    await task;
    const prefix = language === 'en' ? 'Highest passing baud before failure: ' : '失败前最高通过波特率：';
    assert.ok(testRun.result.startsWith(prefix + highest.toLocaleString('en-US')));
    assert.match(testRun.result, /Device read failed/);
    assert.ok(!testRun.result.includes(unconfirmed.toLocaleString('en-US')), 'The unfinished probe must not be presented as passing');
    assert.equal(app.els.baudTestResult.textContent, testRun.result);
    assert.equal(app.els.baudTestResult.hidden, false);
    assert.ok(app.state.log.some(entry => entry.isError && entry.text === testRun.result));
    assert.equal(app.els.baudRate.value, '115200');
    assert.equal(app.state.port, null);
    assert.equal(await app.connect(true, options), true);
    app.startBaudTest();
    assert.equal(app.els.baudTestResult.hidden, true, 'Starting another run clears the previous result');
    await waitUntil(() => app.state.baudTest.probe?.sent > 0);
    const nextTask = app.state.baudTest.task;
    port.failRead();
    await nextTask;
    assert.equal(app.state.baudTest.search.passed, null);
    assert.match(app.state.baudTest.result, language === 'en' ? /No baud rate passed in this run/ : /本轮尚无波特率通过/);
    assert.ok(!app.state.baudTest.result.includes(highest.toLocaleString('en-US')), 'A new failed run must not reuse the previous highest baud');
  });
}

test('a timed-out write while stopping preserves the highest earlier passing baud', { timeout: 5000 }, async t => {
  const { app, port } = await setup(t, { maxSupportedBaud: 12345678, testWindowMs: 200, echoDelay: 5 });
  app.startBaudTest();
  await waitUntil(() => app.state.baudTest.search.passed > 9600 && app.state.baudTest.probe?.running && app.state.baudTest.current > app.state.baudTest.search.passed);
  const highest = app.state.baudTest.search.passed;
  const writes = port.writes.length;
  port.holds.write = deferred();
  await waitUntil(() => port.writes.length > writes && app.state.write === app.state.baudTest.probe.write);
  await app.stopBaudTest();
  assert.ok(app.state.baudTest.result.startsWith(`失败前最高通过波特率：${highest.toLocaleString('zh-CN')}`));
  assert.match(app.state.baudTest.result, /串口发送超时/);
  assert.equal(app.els.serialToolStatus.textContent, '未运行');
  assert.equal(app.state.port, null);
});

test('failure to restore the original baud still displays the confirmed passing ceiling and failure cause', { timeout: 3000 }, async t => {
  const { app, port } = await setup(t, { testWindowMs: 40, echoDelay: 5 });
  const open = port.open;
  port.open = async function (options) {
    if (options.baudRate === 115200) throw new Error('Original baud restore rejected');
    return open.call(this, options);
  };
  app.startBaudTest();
  await app.state.baudTest.task;
  assert.match(app.state.baudTest.result, /失败前最高通过波特率：100,000,000/);
  assert.match(app.state.baudTest.result, /Original baud restore rejected/);
  assert.equal(app.els.baudRate.value, '115200');
  assert.equal(app.state.port, null);
});

test('custom baud value and unit reach port.open and persist independently', async t => {
  const { app, port, storage } = await setup(t);
  app.wireEvents();
  await app.disconnect();
  for (const [value, unit, expected] of [['115.2', '1000', 115200], ['1.5', '1000000', 1500000]]) {
    app.els.baudRate.value = 'custom';
    app.els.baudRate.dispatchEvent(new Event('change'));
    app.els.customBaud.value = value;
    app.els.customBaudUnit.value = unit;
    app.els.customBaudUnit.dispatchEvent(new Event('change'));
    app.els.customBaud.dispatchEvent(new Event('change'));
    assert.equal(app.els.customBaudField.hidden, false);
    assert.equal(Number(app.els.customBaud.min), 1 / Number(unit));
    assert.equal(Number(app.els.customBaud.max), 4294967295 / Number(unit));
    assert.equal(await app.connect(), true);
    assert.equal(port.opens.at(-1), expected);
    assert.equal(app.state.portOptions.baudRate, expected);
    const saved = JSON.parse(storage.get('serial-workbench-settings'));
    assert.equal(saved.customBaud, value);
    assert.equal(saved.customBaudUnit, unit);
    await app.disconnect();
    app.els.baudRate.value = '115200';
    app.els.customBaud.value = '0';
    app.els.customBaudUnit.value = '1';
    app.loadSettings();
    assert.equal(app.els.baudRate.value, 'custom');
    assert.equal(app.els.customBaud.value, value);
    assert.equal(app.els.customBaudUnit.value, unit);
  }
});

test('legacy custom baud settings use raw baud and invalid saved units do not multiply the value', async t => {
  for (const unit of [undefined, 'bad']) {
    await t.test(String(unit), async inner => {
      const { app, port } = await setup(inner, { savedSettings: { baudRate: 'custom', customBaud: '12345678', customBaudUnit: unit } });
      assert.equal(app.els.customBaudUnit.value, '1');
      await app.disconnect();
      assert.equal(await app.connect(), true);
      assert.equal(port.opens.at(-1), 12345678);
      assert.equal(app.state.loopback, null);
      assert.equal(app.state.baudTest, null);
    });
  }
});

for (const action of ['complete', 'stop', 'fail', 'disconnect']) {
  test(`baud test ${action} preserves the original custom value and unit`, { timeout: 3000 }, async t => {
    const { app, port, storage } = await setup(t, { testWindowMs: 40, echoDelay: 5 });
    await app.disconnect();
    app.els.baudRate.value = 'custom';
    app.els.customBaud.value = action === 'complete' ? '115.2' : '1.5';
    app.els.customBaudUnit.value = action === 'complete' ? '1000' : '1000000';
    const value = app.els.customBaud.value;
    const unit = app.els.customBaudUnit.value;
    assert.equal(await app.connect(), true);
    app.startBaudTest();
    const task = app.state.baudTest.task;
    if (action !== 'complete') {
      await waitUntil(() => app.state.baudTest.probe?.sent > 0);
      if (action === 'stop') await app.stopBaudTest();
      else if (action === 'disconnect') await app.disconnect();
      else port.failRead();
    }
    await task;
    assert.equal(app.els.baudRate.value, 'custom');
    assert.equal(app.els.customBaud.value, value);
    assert.equal(app.els.customBaudUnit.value, unit);
    const saved = JSON.parse(storage.get('serial-workbench-settings'));
    assert.equal(saved.baudRate, 'custom');
    assert.equal(saved.customBaud, value);
    assert.equal(saved.customBaudUnit, unit);
    if (action === 'complete' || action === 'stop') assert.equal(port.baudRate, Number(value) * Number(unit));
  });
}

test('invalid converted custom baud values do not open a serial port', async t => {
  const { app, port } = await setup(t);
  await app.disconnect();
  app.els.baudRate.value = 'custom';
  const attempts = port.opens.length;
  for (const [value, unit] of [['1.5', '1'], ['0.0000001', '1000000'], ['4294.967296', '1000000'], ['', '1000']]) {
    app.els.customBaud.value = value;
    app.els.customBaudUnit.value = unit;
    assert.equal(await app.connect(), false);
    assert.equal(port.opens.length, attempts);
    assert.equal(app.state.port, null);
  }
});


test('test ceiling units convert to exact probe rates, save and restore decimal values', { timeout: 5000 }, async t => {
  const { app, port, storage } = await setup(t, { testWindowMs: 40, echoDelay: 5 });
  app.wireEvents();
  for (const [value, unit, expected] of [
    ['9600', '1', 9600], ['9.6', '1000', 9600], ['12.345678', '1000000', 12345678],
    ['4294.967295', '1000000', 4294967295],
  ]) {
    setTestCeiling(app, value, unit);
    app.els.baudTestMaxUnit.dispatchEvent(new Event('change'));
    assert.equal(Number(app.els.baudTestMax.min), 9600 / Number(unit));
    assert.equal(Number(app.els.baudTestMax.max), 4294967295 / Number(unit));
    assert.equal(app.startBaudTest(), true);
    assert.equal(app.state.baudTest.search.maximum, expected);
    assert.equal(app.els.baudTestMax.disabled, true);
    assert.equal(app.els.baudTestMaxUnit.disabled, true);
    await app.state.baudTest.task;
    assert.ok(port.opens.includes(expected));
    assert.equal(app.els.baudTestMax.disabled, false);
    assert.equal(app.els.baudTestMaxUnit.disabled, false);
    assert.equal(app.els.baudTestMax.value, value);
    assert.equal(app.els.baudTestMaxUnit.value, unit);
    const saved = JSON.parse(storage.get('serial-workbench-settings'));
    assert.equal(saved.baudTestMax, value);
    assert.equal(saved.baudTestMaxUnit, unit);
    setTestCeiling(app, '100', '1000000');
    app.loadSettings();
    assert.equal(app.els.baudTestMax.value, value);
    assert.equal(app.els.baudTestMaxUnit.value, unit);
    assert.equal(app.state.portOptions.baudRate, 115200);
  }
});

test('invalid converted test ceilings leave both the connection and tools intact', async t => {
  const { app, port } = await setup(t);
  for (const [value, unit] of [
    ['', '1000000'], ['9.599', '1000'], ['0.009599', '1000000'],
    ['9.6005', '1000'], ['1.0000001', '1000000'], ['4294.967296', '1000000'],
    ['4294967.296', '1000'], ['100', 'bad'],
  ]) {
    setTestCeiling(app, value, unit);
    assert.equal(app.startBaudTest(), false);
    assert.equal(app.state.baudTest, null);
    assert.equal(app.state.port, port);
    assert.deepEqual(port.opens, [115200]);
  }
});

test('saved test ceiling units handle new settings, legacy baud and invalid values', async t => {
  for (const [saved, value, unit] of [
    [{ baudTestMax: '12.345678', baudTestMaxUnit: '1000000' }, '12.345678', '1000000'],
    [{ baudTestMax: '9.6', baudTestMaxUnit: '1000' }, '9.6', '1000'],
    [{ baudTestMax: '12345678' }, '12345678', '1'],
    [{ baudTestMax: '12345678', baudTestMaxUnit: 'bad' }, '12345678', '1'],
    [{ baudTestMax: '1.5', baudTestMaxUnit: 'bad' }, '100', '1000000'],
    [{ baudTestMax: '4294.967296', baudTestMaxUnit: '1000000' }, '100', '1000000'],
    [{ baudTestMax: '9.6005', baudTestMaxUnit: '1000' }, '100', '1000000'],
  ]) {
    await t.test(JSON.stringify(saved), async inner => {
      const { app, port } = await setup(inner, { savedSettings: saved });
      assert.equal(app.els.baudTestMax.value, value);
      assert.equal(app.els.baudTestMaxUnit.value, unit);
      assert.equal(Number(app.els.baudTestMax.min), 9600 / Number(unit));
      assert.equal(Number(app.els.baudTestMax.max), 4294967295 / Number(unit));
      assert.equal(app.state.baudTest, null);
      assert.equal(port.writes.length, 0);
    });
  }
});
