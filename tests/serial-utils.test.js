import test from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex, cleanText, formatTimestamp, parseHex } from '../app.js';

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
