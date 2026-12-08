import {
  KernelError,
  type BackpressurePolicy,
  type ByteRingReader,
  type ByteRingWriter,
  type ChannelRingHandle,
  type ColumnarBlock,
  type RingDescriptor,
} from './types.js';

export const SAB_HEADER_BYTES = 128;
export const SAB_IDX_WRITE_SEQ = 0;   // Committed write sequence (bytes < writeSeq are fully written)
export const SAB_IDX_CAPACITY = 1;
export const SAB_IDX_NOTIFY = 2;
export const SAB_IDX_POLICY = 3;
export const SAB_IDX_RESERVE_SEQ = 4; // Published BEFORE touching ring data (prevents SPMC torn reads)
export const SAB_MAX_READER_SLOTS = 8;
export const SAB_IDX_READER_BASE = 8; // 8 slots × 2 Int32s (activeFlag, readSeq) => indices 8..23

const HEADER_BYTES = SAB_HEADER_BYTES;
const IDX_WRITE_SEQ = SAB_IDX_WRITE_SEQ;
const IDX_CAPACITY = SAB_IDX_CAPACITY;
const IDX_NOTIFY = SAB_IDX_NOTIFY;
const IDX_POLICY = SAB_IDX_POLICY;
const IDX_RESERVE_SEQ = SAB_IDX_RESERVE_SEQ;
const MAX_READER_SLOTS = SAB_MAX_READER_SLOTS;
const IDX_READER_BASE = SAB_IDX_READER_BASE;

function encodePolicy(policy: BackpressurePolicy): number {
  if (policy === 'bounded-fifo') return 1;
  if (policy === 'throttle') return 2;
  return 0;
}

function nextPowerOfTwo(n: number): number {
  const clamped = Math.max(1024, Math.floor(n));
  let p = 1024;
  while (p < clamped && p < 0x10000000) p <<= 1;
  return p;
}

export function isSharedArrayBufferAvailable(): boolean {
  if (typeof SharedArrayBuffer === 'undefined' || typeof Atomics === 'undefined') return false;
  if (typeof globalThis.crossOriginIsolated === 'boolean') {
    return globalThis.crossOriginIsolated;
  }
  // Node.js test environments do not define crossOriginIsolated but support SharedArrayBuffer natively.
  return true;
}

export class SharedByteRingReader implements ByteRingReader {
  readonly isShared = true;
  private readonly header: Int32Array;
  private readonly data: Uint8Array;
  private readonly capacity: number;
  private readonly mask: number;
  private readonly slotIndex: number;
  private readSeq: number;
  private _droppedBytes = 0;
  private scratch = new Uint8Array(0);
  private disposed = false;

  constructor(buffer: SharedArrayBuffer, initialReadSeq?: number) {
    this.header = new Int32Array(buffer, 0, HEADER_BYTES / 4);
    this.capacity = Atomics.load(this.header, IDX_CAPACITY) >>> 0;
    this.mask = this.capacity - 1;
    this.data = new Uint8Array(buffer, HEADER_BYTES, this.capacity);
    this.readSeq = initialReadSeq !== undefined ? initialReadSeq >>> 0 : (Atomics.load(this.header, IDX_WRITE_SEQ) >>> 0);

    // Reserve a reader slot in SAB header so writer can compute true unread watermark / bounded-fifo backpressure
    let claimed = -1;
    for (let s = 0; s < MAX_READER_SLOTS; s += 1) {
      const activeIdx = IDX_READER_BASE + s * 2;
      if (Atomics.compareExchange(this.header, activeIdx, 0, 1) === 0) {
        Atomics.store(this.header, activeIdx + 1, this.readSeq | 0);
        claimed = s;
        break;
      }
    }
    if (claimed < 0) {
      throw new KernelError(
        'BACKPRESSURE_OVERFLOW',
        `SharedByteRing reader limit (${MAX_READER_SLOTS}) exceeded; dispose unused readers before attaching more.`,
        { maxReaders: MAX_READER_SLOTS },
      );
    }
    this.slotIndex = claimed;
  }

  private publishReadSeq(): void {
    if (this.slotIndex >= 0 && !this.disposed) {
      Atomics.store(this.header, IDX_READER_BASE + this.slotIndex * 2 + 1, this.readSeq | 0);
    }
  }

  get availableBytes(): number {
    const w = Atomics.load(this.header, IDX_WRITE_SEQ) >>> 0;
    const diff = (w - this.readSeq) >>> 0;
    return diff > this.capacity ? this.capacity : diff;
  }

  get droppedBytes(): number {
    return this._droppedBytes;
  }

  readInto(target: Uint8Array): number {
    // Reserve/Commit seqlock guarantees SPMC readers never return torn half-overwritten bytes:
    // writer publishes IDX_RESERVE_SEQ BEFORE touching data, and commits IDX_WRITE_SEQ AFTER.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const wBefore = Atomics.load(this.header, IDX_WRITE_SEQ) >>> 0;
      const rBefore = Atomics.load(this.header, IDX_RESERVE_SEQ) >>> 0;
      const lag = (rBefore - this.readSeq) >>> 0;
      if (lag > this.capacity) {
        this._droppedBytes += lag - this.capacity;
        this.readSeq = (rBefore - this.capacity) >>> 0;
        this.publishReadSeq();
      }

      const signedAvail = (wBefore - this.readSeq) | 0;
      if (signedAvail <= 0) {
        if (wBefore !== rBefore) continue; // writer mid-write; retry
        this.publishReadSeq();
        return 0;
      }

      const avail = Math.min(signedAvail, this.capacity);
      const toRead = Math.min(avail, target.byteLength);
      if (toRead === 0) {
        this.publishReadSeq();
        return 0;
      }

      const startSeq = this.readSeq;
      const start = startSeq & this.mask;
      const firstPart = Math.min(toRead, this.capacity - start);
      target.set(this.data.subarray(start, start + firstPart), 0);
      if (toRead > firstPart) {
        target.set(this.data.subarray(0, toRead - firstPart), firstPart);
      }

      const rAfter = Atomics.load(this.header, IDX_RESERVE_SEQ) >>> 0;
      const spanAfter = (rAfter - startSeq) >>> 0;
      if (spanAfter <= this.capacity) {
        this.readSeq = (startSeq + toRead) >>> 0;
        this.publishReadSeq();
        return toRead;
      }
      // Writer reserved/overwrote our read window mid-copy; discard torn copy and retry cleanly
      const lapped = spanAfter - this.capacity;
      this._droppedBytes += lapped;
      this.readSeq = (rAfter - this.capacity) >>> 0;
      this.publishReadSeq();
    }
    return 0;
  }

  drain(visitor: (view: Uint8Array) => void, maxBytes = this.capacity): number {
    const want = Math.min(Math.max(0, maxBytes), this.capacity);
    if (want === 0) return 0;
    const avail = this.availableBytes;
    const allocLen = Math.min(want, avail);
    if (allocLen === 0) return 0;
    if (this.scratch.byteLength < allocLen) {
      this.scratch = new Uint8Array(Math.min(this.capacity, nextPowerOfTwo(allocLen)));
    }
    const read = this.readInto(this.scratch.subarray(0, allocLen));
    if (read > 0) {
      visitor(this.scratch.subarray(0, read));
    }
    return read;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.slotIndex >= 0) {
      Atomics.store(this.header, IDX_READER_BASE + this.slotIndex * 2, 0);
    }
  }
}

export class SharedByteRingWriter implements ByteRingWriter {
  readonly isShared = true;
  readonly capacity: number;
  readonly policy: BackpressurePolicy;
  private readonly buffer: SharedArrayBuffer;
  private readonly header: Int32Array;
  private readonly data: Uint8Array;
  private readonly mask: number;
  private writeSeq = 0;

  constructor(capacityBytes: number, policy: BackpressurePolicy = 'ring-overwrite') {
    this.capacity = nextPowerOfTwo(capacityBytes);
    this.mask = this.capacity - 1;
    this.policy = policy;
    this.buffer = new SharedArrayBuffer(HEADER_BYTES + this.capacity);
    this.header = new Int32Array(this.buffer, 0, HEADER_BYTES / 4);
    this.data = new Uint8Array(this.buffer, HEADER_BYTES, this.capacity);
    Atomics.store(this.header, IDX_WRITE_SEQ, 0);
    Atomics.store(this.header, IDX_CAPACITY, this.capacity);
    Atomics.store(this.header, IDX_NOTIFY, 0);
    Atomics.store(this.header, IDX_POLICY, encodePolicy(policy));
    Atomics.store(this.header, IDX_RESERVE_SEQ, 0);
  }

  private computeMaxUnread(): number {
    let maxUnread = 0;
    for (let s = 0; s < MAX_READER_SLOTS; s += 1) {
      const activeIdx = IDX_READER_BASE + s * 2;
      if (Atomics.load(this.header, activeIdx) === 1) {
        const rSeq = Atomics.load(this.header, activeIdx + 1) >>> 0;
        const unread = (this.writeSeq - rSeq) >>> 0;
        const clamped = unread > this.capacity ? this.capacity : unread;
        if (clamped > maxUnread) maxUnread = clamped;
      }
    }
    return maxUnread;
  }

  getUnreadBytes(): number {
    return this.computeMaxUnread();
  }

  getFillRatio(): number {
    return this.capacity > 0 ? Math.min(1, this.computeMaxUnread() / this.capacity) : 0;
  }

  write(chunk: Uint8Array): number {
    if (chunk.byteLength === 0) return 0;

    if (this.policy === 'bounded-fifo') {
      const free = this.capacity - this.computeMaxUnread();
      if (free <= 0) return 0;
      const toWrite = Math.min(chunk.byteLength, free);
      const nextSeq = (this.writeSeq + toWrite) >>> 0;
      Atomics.store(this.header, IDX_RESERVE_SEQ, nextSeq | 0);
      const start = this.writeSeq & this.mask;
      const firstPart = Math.min(toWrite, this.capacity - start);
      this.data.set(chunk.subarray(0, firstPart), start);
      if (toWrite > firstPart) {
        this.data.set(chunk.subarray(firstPart, toWrite), 0);
      }
      this.writeSeq = nextSeq;
      Atomics.store(this.header, IDX_WRITE_SEQ, nextSeq | 0);
      Atomics.add(this.header, IDX_NOTIFY, 1);
      return toWrite;
    }

    const totalLen = chunk.byteLength;
    const nextSeq = (this.writeSeq + totalLen) >>> 0;
    // Publish reserve sequence BEFORE modifying ring data so concurrent readers detect any overlap!
    Atomics.store(this.header, IDX_RESERVE_SEQ, nextSeq | 0);
    const skipped = totalLen > this.capacity ? totalLen - this.capacity : 0;
    const slice = skipped > 0 ? chunk.subarray(skipped) : chunk;
    const len = slice.byteLength;
    const start = (this.writeSeq + skipped) & this.mask;
    const firstPart = Math.min(len, this.capacity - start);
    this.data.set(slice.subarray(0, firstPart), start);
    if (len > firstPart) {
      this.data.set(slice.subarray(firstPart), 0);
    }
    this.writeSeq = nextSeq;
    Atomics.store(this.header, IDX_WRITE_SEQ, nextSeq | 0);
    Atomics.add(this.header, IDX_NOTIFY, 1);
    return totalLen;
  }

  acquireWriteView(minBytes: number): Uint8Array | null {
    const req = Math.max(1, Math.floor(minBytes));
    if (req > this.capacity) return null;
    const start = this.writeSeq & this.mask;
    const contiguous = this.capacity - start;
    // Strict contract: never return a view smaller than minBytes
    if (contiguous < req) return null;
    let allowed = contiguous;
    if (this.policy === 'bounded-fifo') {
      const free = this.capacity - this.computeMaxUnread();
      if (free < req) return null;
      allowed = Math.min(allowed, free);
    }
    const viewLen = Math.min(allowed, req);
    // Reserve writable region before returning view to caller
    Atomics.store(this.header, IDX_RESERVE_SEQ, ((this.writeSeq + viewLen) >>> 0) | 0);
    return this.data.subarray(start, start + viewLen);
  }

  commitWrite(writtenBytes: number): void {
    const nextSeq = writtenBytes > 0 ? ((this.writeSeq + writtenBytes) >>> 0) : this.writeSeq;
    this.writeSeq = nextSeq;
    Atomics.store(this.header, IDX_WRITE_SEQ, nextSeq | 0);
    Atomics.store(this.header, IDX_RESERVE_SEQ, nextSeq | 0);
    if (writtenBytes > 0) {
      Atomics.add(this.header, IDX_NOTIFY, 1);
    }
  }

  createReader(fromCurrent = false): SharedByteRingReader {
    return new SharedByteRingReader(this.buffer, fromCurrent ? this.writeSeq : 0);
  }

  getDescriptor(): RingDescriptor {
    return {
      kind: 'shared-byte-ring',
      capacity: this.capacity,
      policy: this.policy,
      buffer: this.buffer,
    };
  }
}

export class LocalByteRingReader implements ByteRingReader {
  readonly isShared = false;
  private readSeq: number;
  private _droppedBytes = 0;
  private scratch = new Uint8Array(0);
  private disposed = false;

  constructor(private readonly ring: LocalByteRingWriter, initialReadSeq = 0) {
    this.readSeq = initialReadSeq >>> 0;
    this.ring._registerReader(this);
  }

  getReadSeq(): number {
    return this.readSeq;
  }

  get availableBytes(): number {
    const diff = (this.ring.getWriteSeq() - this.readSeq) >>> 0;
    return diff > this.ring.capacity ? this.ring.capacity : diff;
  }

  get droppedBytes(): number {
    return this._droppedBytes;
  }

  readInto(target: Uint8Array): number {
    const w = this.ring.getWriteSeq();
    const cap = this.ring.capacity;
    let avail = (w - this.readSeq) >>> 0;
    if (avail > cap) {
      this._droppedBytes += avail - cap;
      this.readSeq = (w - cap) >>> 0;
      avail = cap;
    }
    const toRead = Math.min(avail, target.byteLength);
    if (toRead === 0) return 0;

    const data = this.ring.getBackingArray();
    const start = this.readSeq & (cap - 1);
    const firstPart = Math.min(toRead, cap - start);
    target.set(data.subarray(start, start + firstPart), 0);
    if (toRead > firstPart) {
      target.set(data.subarray(0, toRead - firstPart), firstPart);
    }
    this.readSeq = (this.readSeq + toRead) >>> 0;
    return toRead;
  }

  drain(visitor: (view: Uint8Array) => void, maxBytes = this.ring.capacity): number {
    const w = this.ring.getWriteSeq();
    const cap = this.ring.capacity;
    let avail = (w - this.readSeq) >>> 0;
    if (avail > cap) {
      this._droppedBytes += avail - cap;
      this.readSeq = (w - cap) >>> 0;
      avail = cap;
    }
    const toRead = Math.min(avail, maxBytes);
    if (toRead === 0) return 0;

    const data = this.ring.getBackingArray();
    const start = this.readSeq & (cap - 1);
    const firstPart = Math.min(toRead, cap - start);
    if (toRead <= firstPart) {
      visitor(data.subarray(start, start + toRead));
    } else {
      // Merge wrap-around segments into a reusable scratch buffer so Local & SAB rings invoke visitor exactly once per drain
      if (this.scratch.byteLength < toRead) {
        this.scratch = new Uint8Array(Math.min(cap, nextPowerOfTwo(toRead)));
      }
      this.scratch.set(data.subarray(start, start + firstPart), 0);
      this.scratch.set(data.subarray(0, toRead - firstPart), firstPart);
      visitor(this.scratch.subarray(0, toRead));
    }
    this.readSeq = (this.readSeq + toRead) >>> 0;
    return toRead;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ring._unregisterReader(this);
  }
}

export class LocalByteRingWriter implements ByteRingWriter {
  readonly isShared = false;
  readonly capacity: number;
  readonly policy: BackpressurePolicy;
  private readonly data: Uint8Array;
  private readonly mask: number;
  private readonly readers = new Set<LocalByteRingReader>();
  private writeSeq = 0;

  constructor(capacityBytes: number, policy: BackpressurePolicy = 'ring-overwrite') {
    this.capacity = nextPowerOfTwo(capacityBytes);
    this.mask = this.capacity - 1;
    this.policy = policy;
    this.data = new Uint8Array(this.capacity);
  }

  /** @internal */
  _registerReader(reader: LocalByteRingReader): void {
    this.readers.add(reader);
  }

  /** @internal */
  _unregisterReader(reader: LocalByteRingReader): void {
    this.readers.delete(reader);
  }

  private computeMaxUnread(): number {
    let maxUnread = 0;
    for (const r of this.readers) {
      const unread = (this.writeSeq - r.getReadSeq()) >>> 0;
      const clamped = unread > this.capacity ? this.capacity : unread;
      if (clamped > maxUnread) maxUnread = clamped;
    }
    return maxUnread;
  }

  getUnreadBytes(): number {
    return this.computeMaxUnread();
  }

  getFillRatio(): number {
    return this.capacity > 0 ? Math.min(1, this.computeMaxUnread() / this.capacity) : 0;
  }

  getWriteSeq(): number {
    return this.writeSeq;
  }

  getBackingArray(): Uint8Array {
    return this.data;
  }

  write(chunk: Uint8Array): number {
    if (chunk.byteLength === 0) return 0;

    if (this.policy === 'bounded-fifo') {
      const free = this.capacity - this.computeMaxUnread();
      if (free <= 0) return 0;
      const toWrite = Math.min(chunk.byteLength, free);
      const start = this.writeSeq & this.mask;
      const firstPart = Math.min(toWrite, this.capacity - start);
      this.data.set(chunk.subarray(0, firstPart), start);
      if (toWrite > firstPart) {
        this.data.set(chunk.subarray(firstPart, toWrite), 0);
      }
      this.writeSeq = (this.writeSeq + toWrite) >>> 0;
      return toWrite;
    }

    const totalLen = chunk.byteLength;
    const skipped = totalLen > this.capacity ? totalLen - this.capacity : 0;
    const slice = skipped > 0 ? chunk.subarray(skipped) : chunk;
    const len = slice.byteLength;
    const start = (this.writeSeq + skipped) & this.mask;
    const firstPart = Math.min(len, this.capacity - start);
    this.data.set(slice.subarray(0, firstPart), start);
    if (len > firstPart) {
      this.data.set(slice.subarray(firstPart), 0);
    }
    this.writeSeq = (this.writeSeq + totalLen) >>> 0;
    return totalLen;
  }

  acquireWriteView(minBytes: number): Uint8Array | null {
    const req = Math.max(1, Math.floor(minBytes));
    if (req > this.capacity) return null;
    const start = this.writeSeq & this.mask;
    const contiguous = this.capacity - start;
    if (contiguous < req) return null;
    let allowed = contiguous;
    if (this.policy === 'bounded-fifo') {
      const free = this.capacity - this.computeMaxUnread();
      if (free < req) return null;
      allowed = Math.min(allowed, free);
    }
    return this.data.subarray(start, start + Math.min(allowed, req));
  }

  commitWrite(writtenBytes: number): void {
    if (writtenBytes <= 0) return;
    this.writeSeq = (this.writeSeq + writtenBytes) >>> 0;
  }

  createReader(fromCurrent = false): LocalByteRingReader {
    return new LocalByteRingReader(this, fromCurrent ? this.writeSeq : 0);
  }

  getDescriptor(): RingDescriptor {
    return {
      kind: 'local-byte-ring',
      capacity: this.capacity,
      policy: this.policy,
    };
  }
}

export function createDualTrackByteRing(
  capacityBytes: number,
  policy: BackpressurePolicy = 'ring-overwrite',
  forceLocal = false,
): { writer: ByteRingWriter; createReader: () => ByteRingReader; dispose: () => void } {
  if (!forceLocal && isSharedArrayBufferAvailable()) {
    const writer = new SharedByteRingWriter(capacityBytes, policy);
    return {
      writer,
      createReader: () => writer.createReader(false),
      dispose: () => {},
    };
  }
  const writer = new LocalByteRingWriter(capacityBytes, policy);
  return {
    writer,
    createReader: () => writer.createReader(false),
    dispose: () => {},
  };
}

export class ArrayBufferPool {
  private readonly buckets = new Map<number, ArrayBuffer[]>();
  private readonly inPool = new WeakSet<ArrayBuffer>();
  private hits = 0;
  private misses = 0;

  constructor(private readonly maxPerBucket = 16) {}

  get hitRatio(): number {
    const total = this.hits + this.misses;
    return total === 0 ? 1 : this.hits / total;
  }

  acquire(byteLength: number): ArrayBuffer {
    const size = nextPowerOfTwo(byteLength);
    const list = this.buckets.get(size);
    if (list && list.length > 0) {
      this.hits += 1;
      const buf = list.pop()!;
      this.inPool.delete(buf);
      return buf;
    }
    this.misses += 1;
    return new ArrayBuffer(size);
  }

  release(buffer: ArrayBuffer): void {
    if (buffer.byteLength === 0 || this.inPool.has(buffer)) return;
    const size = buffer.byteLength;
    let list = this.buckets.get(size);
    if (!list) {
      list = [];
      this.buckets.set(size, list);
    }
    if (list.length < this.maxPerBucket) {
      this.inPool.add(buffer);
      list.push(buffer);
    }
  }
}

export class ColumnarChannelRing implements ChannelRingHandle {
  readonly channelCount: number;
  readonly capacity: number;
  readonly channelIds: readonly string[];
  private readonly timestamps: Float64Array;
  private readonly columns: Float32Array[];
  private head = 0;
  private count = 0;

  constructor(channelIds: readonly string[], sampleCapacity: number) {
    this.channelIds = [...channelIds];
    this.channelCount = channelIds.length;
    this.capacity = Math.max(64, Math.floor(sampleCapacity));
    this.timestamps = new Float64Array(this.capacity);
    this.columns = Array.from({ length: this.channelCount }, () => new Float32Array(this.capacity));
  }

  get length(): number {
    return this.count;
  }

  pushSample(timestamp: number, values: ArrayLike<number>): void {
    this.timestamps[this.head] = timestamp;
    const len = Math.min(this.channelCount, values.length);
    for (let c = 0; c < len; c += 1) {
      this.columns[c][this.head] = values[c];
    }
    for (let c = len; c < this.channelCount; c += 1) {
      this.columns[c][this.head] = Number.NaN;
    }
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) this.count += 1;
  }

  pushBlock(block: ColumnarBlock): void {
    const n = block.sampleCount;
    if (n <= 0) return;
    const chCount = Math.min(this.channelCount, block.columns.length);
    for (let i = 0; i < n; i += 1) {
      this.timestamps[this.head] = block.timestamps[i];
      for (let c = 0; c < chCount; c += 1) {
        this.columns[c][this.head] = block.columns[c][i];
      }
      for (let c = chCount; c < this.channelCount; c += 1) {
        this.columns[c][this.head] = Number.NaN;
      }
      this.head = (this.head + 1) % this.capacity;
      if (this.count < this.capacity) this.count += 1;
    }
  }

  getTimeRange(): { startMs: number; endMs: number } | null {
    if (this.count === 0) return null;
    const oldestIdx = (this.head - this.count + this.capacity) % this.capacity;
    const newestIdx = (this.head - 1 + this.capacity) % this.capacity;
    const startMs = this.timestamps[oldestIdx];
    const endMs = this.timestamps[newestIdx];
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
    return { startMs, endMs: Math.max(startMs, endMs) };
  }

  /**
   * Min-Max envelope downsampling by sample index: preserves all spikes/glitches with O(N) scan
   * and zero heap allocation into caller-provided outMin/outMax buffers.
   */
  sampleMinMax(channelIndex: number, buckets: number, outMin: Float32Array, outMax: Float32Array): number {
    if (channelIndex < 0 || channelIndex >= this.channelCount || this.count === 0 || buckets <= 0) {
      return 0;
    }
    const col = this.columns[channelIndex];
    const start = (this.head - this.count + this.capacity) % this.capacity;
    const outBuckets = Math.min(buckets, this.count, outMin.length, outMax.length);
    const step = this.count / outBuckets;

    for (let b = 0; b < outBuckets; b += 1) {
      const from = Math.floor(b * step);
      const to = Math.max(from + 1, Math.floor((b + 1) * step));
      let min = Infinity;
      let max = -Infinity;
      for (let i = from; i < to && i < this.count; i += 1) {
        const idx = (start + i) % this.capacity;
        const v = col[idx];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      outMin[b] = min === Infinity ? Number.NaN : min;
      outMax[b] = max === -Infinity ? Number.NaN : max;
    }
    return outBuckets;
  }

  /**
   * Min-Max envelope downsampling mapped strictly onto real sample timestamps [startMs, endMs].
   * Empty time intervals produce NaN buckets so transmission pauses render accurately as time gaps.
   */
  sampleMinMaxByTime(
    channelIndex: number,
    startMs: number,
    endMs: number,
    buckets: number,
    outMin: Float32Array,
    outMax: Float32Array,
  ): number {
    if (channelIndex < 0 || channelIndex >= this.channelCount || this.count === 0 || buckets <= 0) {
      return 0;
    }
    const outBuckets = Math.min(buckets, outMin.length, outMax.length);
    const span = endMs - startMs;
    if (!Number.isFinite(span) || span <= 0) {
      return this.sampleMinMax(channelIndex, outBuckets, outMin, outMax);
    }

    for (let b = 0; b < outBuckets; b += 1) {
      outMin[b] = Infinity;
      outMax[b] = -Infinity;
    }

    const col = this.columns[channelIndex];
    const ts = this.timestamps;
    const start = (this.head - this.count + this.capacity) % this.capacity;
    const invSpan = (outBuckets - 1) / span;
    let populated = 0;

    for (let i = 0; i < this.count; i += 1) {
      const idx = (start + i) % this.capacity;
      const t = ts[idx];
      if (t < startMs || t > endMs) continue;
      const v = col[idx];
      if (!Number.isFinite(v)) continue;
      const b = Math.max(0, Math.min(outBuckets - 1, Math.floor((t - startMs) * invSpan)));
      if (outMin[b] === Infinity) populated += 1;
      if (v < outMin[b]) outMin[b] = v;
      if (v > outMax[b]) outMax[b] = v;
    }

    if (populated === 0) return 0;
    for (let b = 0; b < outBuckets; b += 1) {
      if (outMin[b] === Infinity) {
        outMin[b] = Number.NaN;
        outMax[b] = Number.NaN;
      }
    }
    return outBuckets;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }
}
