import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBaudRate, createBaudSearch, nextBaudTestRate, bytesToHex, cleanText, formatTimestamp, parseHex, encodeLoopbackFrame, parseLoopbackFrames } from '../app.js';

test('parseHex accepts continuous and whitespace separated bytes', () => {
  assert.deepEqual([...parseHex('48 65 6C6C6F')], [0x48, 0x65, 0x6c, 0x6c, 0x6f]);
  assert.equal(bytesToHex(parseHex('00 ff, a5')), '00 FF A5');
});

test('parseHex rejects incomplete or invalid bytes', () => {
  assert.throws(() => parseHex('A'), /偶数/);
  assert.throws(() => parseHex('GG'), /只能包含/);
  assert.throws(() => parseHex(''), /请输入/);
});

test('cleanText makes control bytes visible while preserving line breaks', () => {
  assert.equal(cleanText('ok\u0001\r\n\u0007'), 'ok\\x01\r\n\\x07');
});

test('formatTimestamp is local HH:mm:ss.SSS', () => {
  assert.equal(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5, 6)), '03:04:05.006');
});

test('loopback frame round trips and detects corruption', () => {
  const frame = encodeLoopbackFrame(7);
  const parsed = parseLoopbackFrames(frame);
  assert.equal(parsed.frames.length, 1);
  assert.equal(parsed.frames[0].sequence, 7);
  assert.equal(parsed.frames[0].valid, true);
  assert.equal(parsed.remainder.length, 0);

  const damaged = frame.slice();
  damaged[20] ^= 1;
  assert.equal(parseLoopbackFrames(damaged).frames[0].valid, false);
});

test('loopback parser handles split frames and leading noise', () => {
  const frame = encodeLoopbackFrame(2);
  const first = parseLoopbackFrames(frame.subarray(0, 13));
  assert.equal(first.frames.length, 0);
  assert.equal(first.remainder.length, 13);

  const parsed = parseLoopbackFrames(new Uint8Array([0xff, ...frame]));
  assert.equal(parsed.frames.length, 1);
  assert.equal(parsed.frames[0].sequence, 2);
  assert.equal(parsed.discardedBytes, 1);
});


test('numeric baud search narrows arbitrary passing limits to a measured gap of at most 9600', () => {
  for (const [ceiling, limit] of [
    [9600, 9600], [19199, 9600], [19200, 9600], [19201, 9600],
    [4000000, 1999999], [100000000, 12345678], [500000000, 12000000],
    [4294967295, 4294967294], [4294967295, 1234567890],
    [4294967295, 4294967295], [100000000, 9599],
  ]) {
    const search = createBaudSearch(ceiling);
    const trials = [];
    for (let rate = nextBaudTestRate(search); rate !== null; rate = nextBaudTestRate(search)) {
      assert.ok(trials.length < 24, 'Bisection must converge even near the unsigned 32-bit limit');
      assert.ok(Number.isSafeInteger(rate) && rate >= 9600 && rate <= ceiling);
      assert.ok(!trials.includes(rate), 'Do not retry a previously measured baud rate');
      trials.push(rate);
      if (rate <= limit) search.passed = rate;
      else search.failed = rate;
    }
    assert.equal(trials[0], 9600, 'Verify the lower endpoint rather than assuming it passes');
    if (limit < 9600) {
      assert.equal(search.passed, null);
      assert.deepEqual(trials, [9600]);
    } else if (limit >= ceiling) {
      assert.equal(search.passed, ceiling);
      assert.equal(search.failed, null);
      assert.deepEqual(trials, ceiling === 9600 ? [9600] : [9600, ceiling]);
    } else {
      assert.equal(trials[1], ceiling);
      assert.ok(search.passed <= limit && search.failed > limit);
      assert.ok(search.failed - search.passed <= 9600);
      assert.ok(limit - search.passed < 9600);
      assert.ok(trials.includes(search.passed) && trials.includes(search.failed));
    }
  }
});

test('numeric baud search continues past a gap of 9600 but stops once the gap is within it', () => {
  assert.equal(nextBaudTestRate({ maximum: 100000000, passed: 12345678, failed: 12355278 }), null);
  assert.equal(nextBaudTestRate({ maximum: 100000000, passed: 12345678, failed: 12355279 }), 12350478);
});

test('baud test ceilings reject empty, fractional and out-of-range values', () => {
  for (const ceiling of [undefined, null, '', '100000000', NaN, Infinity, -1, 0, 9599, 9600.5, 4294967296]) {
    assert.throws(() => createBaudSearch(ceiling), /9,600.*4,294,967,295/);
  }
});


test('custom baud units convert decimal values and preserve whole-baud precision', () => {
  for (const [value, unit, expected] of [
    ['115200', '1', 115200], ['115.2', '1000', 115200], ['3.55', '1000', 3550],
    ['1.5', '1000000', 1500000], ['12.345678', '1000000', 12345678],
    ['0.000001', '1000000', 1], ['4294.967295', '1000000', 4294967295],
    ['4294967.295', '1000', 4294967295], ['1e2', '1000000', 100000000],
  ]) assert.equal(parseBaudRate(value, unit), expected);
});

test('custom baud conversion rejects fractional baud, invalid units and values outside the serial range', () => {
  for (const [value, unit] of [
    ['', '1'], ['0', '1000'], ['-1', '1000000'], ['1.5', '1'],
    ['0.0001', '1000'], ['0.0000001', '1000000'], ['1.0000001', '1000000'],
    ['4294.967296', '1000000'], ['4294967296', '1'], ['NaN', '1'], ['Infinity', '1'],
    ['1', ''], ['1', '10'], ['1', 'M'],
  ]) assert.throws(() => parseBaudRate(value, unit), /1.*4,294,967,295/);
});
