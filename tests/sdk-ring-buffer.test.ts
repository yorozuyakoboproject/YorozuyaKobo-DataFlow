import { describe, expect, it } from 'vitest';
import {
  ArrayBufferPool,
  ColumnarChannelRing,
  createDualTrackByteRing,
  SharedByteRingWriter,
} from '@workbench/sdk';

describe('Dual-track zero-copy RingBuffer', () => {
  it('supports lock-free SPMC multi-reader SharedByteRing with overwrite tracking', () => {
    const writer = new SharedByteRingWriter(1024, 'ring-overwrite');
    expect(writer.isShared).toBe(true);
    expect(writer.capacity).toBe(1024);

    const fastReader = writer.createReader(false);
    const slowReader = writer.createReader(false);

    const chunk1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    writer.write(chunk1);

    const out1 = new Uint8Array(8);
    expect(fastReader.readInto(out1)).toBe(8);
    expect([...out1]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(fastReader.availableBytes).toBe(0);

    // Push 1500 bytes to force wrap-around & overwrite for slowReader
    const big = new Uint8Array(1500);
    for (let i = 0; i < big.length; i += 1) big[i] = i & 0xff;
    writer.write(big);

    expect(slowReader.availableBytes).toBe(1024);
    const recovered = new Uint8Array(1024);
    expect(slowReader.readInto(recovered)).toBe(1024);
    expect(slowReader.droppedBytes).toBe(1508 - 1024);
    // Tail bytes must match the latest bytes written
    expect(recovered[1023]).toBe(big[1499]);
  });

  it('supports zero-copy acquireWriteView / commitWrite and local fallback mode', () => {
    const { writer, createReader } = createDualTrackByteRing(1024, 'ring-overwrite', true);
    expect(writer.isShared).toBe(false);
    const reader = createReader();

    const view = writer.acquireWriteView(16);
    expect(view).not.toBeNull();
    view![0] = 0xaa;
    view![1] = 0xbb;
    view![2] = 0xcc;
    writer.commitWrite(3);

    const drained: number[] = [];
    const total = reader.drain((slice) => {
      drained.push(...slice);
    });
    expect(total).toBe(3);
    expect(drained).toEqual([0xaa, 0xbb, 0xcc]);
  });

  it('reuses buffers via ArrayBufferPool', () => {
    const pool = new ArrayBufferPool(4);
    const buf1 = pool.acquire(2000);
    expect(buf1.byteLength).toBe(2048);
    pool.release(buf1);
    const buf2 = pool.acquire(1500);
    expect(buf2).toBe(buf1);
    expect(pool.hitRatio).toBe(0.5);
  });

  it('preserves spike peaks with ColumnarChannelRing Min-Max downsampling', () => {
    const ring = new ColumnarChannelRing(['ch0'], 2000);
    for (let i = 0; i < 1000; i += 1) {
      // Inject a single sharp spike at sample 500
      const val = i === 500 ? 99.5 : Math.sin(i * 0.05);
      ring.pushSample(i, [val]);
    }
    const outMin = new Float32Array(100);
    const outMax = new Float32Array(100);
    const buckets = ring.sampleMinMax(0, 100, outMin, outMax);
    expect(buckets).toBe(100);
    expect(Math.max(...outMax)).toBeCloseTo(99.5, 4);
  });

  it('enforces bounded-fifo policy, strict acquireWriteView(minBytes) wrap contract, and real fillRatio', () => {
    const writer = new SharedByteRingWriter(1024, 'bounded-fifo');
    const reader = writer.createReader(false);
    expect(writer.getFillRatio()).toBe(0);

    // Fill 1000 bytes; 24 bytes remain before wrap boundary
    const first = new Uint8Array(1000).fill(0x55);
    expect(writer.write(first)).toBe(1000);
    expect(writer.getFillRatio()).toBeCloseTo(1000 / 1024, 3);

    // Requesting 64 contiguous bytes at tail (only 24 left) MUST return null, never a short view
    expect(writer.acquireWriteView(64)).toBeNull();

    // bounded-fifo refuses to overwrite unread bytes: only 24 free bytes can be written
    const extra = new Uint8Array(100).fill(0xaa);
    expect(writer.write(extra)).toBe(24);
    expect(writer.getFillRatio()).toBe(1);
    expect(writer.write(new Uint8Array([1, 2, 3]))).toBe(0);

    // Drain all 1024 bytes -> intact order, 0 droppedBytes, fillRatio returns to 0
    const out = new Uint8Array(1024);
    expect(reader.readInto(out)).toBe(1024);
    expect(reader.droppedBytes).toBe(0);
    expect(out[0]).toBe(0x55);
    expect(out[999]).toBe(0x55);
    expect(out[1000]).toBe(0xaa);
    expect(out[1023]).toBe(0xaa);
    expect(writer.getFillRatio()).toBe(0);

    reader.dispose();
  });

  it('samples ColumnarChannelRing on real timestamps and preserves silent time gaps as NaN', () => {
    const ring = new ColumnarChannelRing(['ch0'], 256);
    // Burst 1: t = 0..100ms, then 800ms silence gap, then Burst 2: t = 900..1000ms
    for (let t = 0; t <= 100; t += 10) ring.pushSample(t, [1.0]);
    for (let t = 900; t <= 1000; t += 10) ring.pushSample(t, [2.0]);

    const range = ring.getTimeRange();
    expect(range).toEqual({ startMs: 0, endMs: 1000 });

    const outMin = new Float32Array(10);
    const outMax = new Float32Array(10);
    const count = ring.sampleMinMaxByTime(0, 0, 1000, 10, outMin, outMax);
    expect(count).toBe(10);
    expect(outMin[0]).toBeCloseTo(1.0, 4);
    expect(Number.isNaN(outMin[4])).toBe(true); // middle silent gap is honestly NaN
    expect(outMax[9]).toBeCloseTo(2.0, 4);
  });
});
