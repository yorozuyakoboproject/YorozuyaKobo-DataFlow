import { describe, expect, it } from 'vitest';
import { bytesToHex, cleanText, formatTimestamp, parseHex } from '@workbench/sdk';
import { parseBaudRate } from '@workbench/plugin-transport-serial';
import {
  createBaudSearch,
  encodeLoopbackFrame,
  nextBaudTestRate,
  parseLoopbackFrames,
} from '@workbench/plugin-tool-loopback';
import { CsvTextStreamParser, CustomBinaryFrameParser, type BinaryFrameConfig } from '@workbench/plugin-codec-streams';

describe('Legacy Web-Serial Regression Suite', () => {
  it('parseHex accepts continuous and whitespace separated bytes', () => {
    expect([...parseHex('48 65 6C6C6F')]).toEqual([0x48, 0x65, 0x6c, 0x6c, 0x6f]);
    expect(bytesToHex(parseHex('00 ff, a5'))).toBe('00 FF A5');
  });

  it('parseHex rejects incomplete or invalid bytes', () => {
    expect(() => parseHex('A')).toThrow(/偶数/);
    expect(() => parseHex('GG')).toThrow(/只能包含/);
    expect(() => parseHex('')).toThrow(/请输入/);
  });

  it('cleanText makes control bytes visible while preserving line breaks', () => {
    expect(cleanText('ok\u0001\r\n\u0007')).toBe('ok\\x01\r\n\\x07');
  });

  it('formatTimestamp is local HH:mm:ss.SSS', () => {
    expect(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5, 6))).toBe('03:04:05.006');
  });

  it('loopback frame round trips and detects corruption', () => {
    const frame = encodeLoopbackFrame(7);
    const parsed = parseLoopbackFrames(frame);
    expect(parsed.frames.length).toBe(1);
    expect(parsed.frames[0].sequence).toBe(7);
    expect(parsed.frames[0].valid).toBe(true);
    expect(parsed.remainder.length).toBe(0);

    const damaged = frame.slice();
    damaged[20] ^= 1;
    expect(parseLoopbackFrames(damaged).frames[0].valid).toBe(false);
  });

  it('loopback parser handles split frames and leading noise', () => {
    const frame = encodeLoopbackFrame(2);
    const first = parseLoopbackFrames(frame.subarray(0, 13));
    expect(first.frames.length).toBe(0);
    expect(first.remainder.length).toBe(13);

    const parsed = parseLoopbackFrames(new Uint8Array([0xff, ...frame]));
    expect(parsed.frames.length).toBe(1);
    expect(parsed.frames[0].sequence).toBe(2);
    expect(parsed.discardedBytes).toBe(1);
  });

  it('numeric baud search narrows arbitrary passing limits to <= 9600 gap', () => {
    for (const [ceiling, limit] of [
      [9600, 9600],
      [19199, 9600],
      [19200, 9600],
      [19201, 9600],
      [4000000, 1999999],
      [100000000, 12345678],
      [4294967295, 4294967294],
      [4294967295, 4294967295],
      [100000000, 9599],
    ]) {
      const search = createBaudSearch(ceiling);
      const trials: number[] = [];
      for (let rate = nextBaudTestRate(search); rate !== null; rate = nextBaudTestRate(search)) {
        expect(trials.length).toBeLessThan(24);
        expect(Number.isSafeInteger(rate) && rate >= 9600 && rate <= ceiling).toBe(true);
        expect(trials.includes(rate)).toBe(false);
        trials.push(rate);
        if (rate <= limit) search.passed = rate;
        else search.failed = rate;
      }
      expect(trials[0]).toBe(9600);
      if (limit < 9600) {
        expect(search.passed).toBeNull();
        expect(trials).toEqual([9600]);
      } else if (limit >= ceiling) {
        expect(search.passed).toBe(ceiling);
        expect(search.failed).toBeNull();
      } else {
        expect(search.failed! - search.passed!).toBeLessThanOrEqual(9600);
      }
    }
  });

  it('custom baud units convert decimal values and reject out-of-range inputs', () => {
    expect(parseBaudRate('115.2', '1000')).toBe(115200);
    expect(parseBaudRate('1.5', '1000000')).toBe(1500000);
    expect(parseBaudRate('4294.967295', '1000000')).toBe(4294967295);
    expect(() => parseBaudRate('0', '1000')).toThrow(/1.*4,294,967,295/);
    expect(() => parseBaudRate('4294967296', '1')).toThrow(/1.*4,294,967,295/);
    expect(() => parseBaudRate('1', 'M')).toThrow(/1.*4,294,967,295/);
  });
});

describe('Binary Frame & CSV Text Stream Parsers', () => {
  it('decodes split binary float32 tail-delimited frames into columnar blocks', () => {
    const parser = new CustomBinaryFrameParser();
    const cfg: BinaryFrameConfig = {
      headerHex: '',
      tailHex: '00 00 80 7F',
      endian: 'le',
      checksum: 'none',
      checksumIncludesHeader: false,
      fields: [
        { name: 'ch0', type: 'f32', scale: 1, offset: 0 },
        { name: 'ch1', type: 'f32', scale: 1, offset: 0 },
      ],
    };
    const raw = new Uint8Array(12);
    const dv = new DataView(raw.buffer);
    dv.setFloat32(0, 1.5, true);
    dv.setFloat32(4, -2.25, true);
    raw.set([0x00, 0x00, 0x80, 0x7f], 8);

    expect(parser.push(raw.subarray(0, 7), cfg)).toBeNull();
    const block = parser.push(raw.subarray(7), cfg);
    expect(block).not.toBeNull();
    expect(block!.sampleCount).toBe(1);
    expect(block!.columns[0][0]).toBeCloseTo(1.5, 5);
    expect(block!.columns[1][0]).toBeCloseTo(-2.25, 5);
  });

  it('decodes CSV numeric lines with optional tag prefixes', () => {
    const parser = new CsvTextStreamParser();
    const enc = new TextEncoder();
    const block = parser.push(enc.encode('imu:1.25,-0.5,3.0\n2.0,4.0,6.0\n'));
    expect(block).not.toBeNull();
    expect(block!.sampleCount).toBe(2);
    expect(block!.columns[0][0]).toBeCloseTo(1.25, 5);
    expect(block!.columns[2][1]).toBeCloseTo(6.0, 5);
  });
});
