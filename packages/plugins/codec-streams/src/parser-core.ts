import type { ColumnarBlock } from '@workbench/sdk';
import type { BinaryFrameConfig } from './custom-frame.js';
import type { CsvTextConfig } from './config-panels.js';

export interface CoreBinaryParser {
  push(chunk: Uint8Array, cfg: BinaryFrameConfig, timestamp?: number): ColumnarBlock | null;
  reset(): void;
  getValidFrames(): number;
  getBadFrames(): number;
}

export interface CoreCsvParser {
  push(chunk: Uint8Array, timestamp?: number, options?: Partial<CsvTextConfig>): ColumnarBlock | null;
  reset(): void;
  getValidFrames(): number;
}

export interface CodecCore {
  readonly MAX_CSV_CHUNK_BYTES: number;
  readonly MAX_CSV_ROWS_PER_CHUNK: number;
  createBinaryParser(): CoreBinaryParser;
  createCsvParser(): CoreCsvParser;
}

/**
 * Self-contained single-source parser factory with ZERO external runtime imports.
 * Shared verbatim by both main-thread parsers and dedicated Web Workers via `createCodecCore.toString()`,
 * guaranteeing 100% behavioral parity with zero drift even under Vite/Rollup minification.
 */
export function createCodecCore(): CodecCore {
  const MAX_CSV_CHUNK_BYTES = 262144;
  const MAX_CSV_ROWS_PER_CHUNK = 16384;

  function parseHexBytes(input: string): Uint8Array | null {
    const clean = (input || '').trim().replace(/0x/gi, '').replace(/[\s,;_-]+/g, '');
    if (!clean) return new Uint8Array(0);
    if (clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) return null;
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  function fieldByteSize(type: string): number {
    switch (type) {
      case 'u8':
      case 'i8':
        return 1;
      case 'u16':
      case 'i16':
        return 2;
      case 'u32':
      case 'i32':
      case 'f32':
        return 4;
      case 'f64':
        return 8;
      default:
        return 4;
    }
  }

  function readField(view: DataView, offset: number, type: string, le: boolean): number {
    switch (type) {
      case 'u8': return view.getUint8(offset);
      case 'i8': return view.getInt8(offset);
      case 'u16': return view.getUint16(offset, le);
      case 'i16': return view.getInt16(offset, le);
      case 'u32': return view.getUint32(offset, le);
      case 'i32': return view.getInt32(offset, le);
      case 'f32': return view.getFloat32(offset, le);
      case 'f64': return view.getFloat64(offset, le);
      default: return 0;
    }
  }

  function crc16Ccitt(bytes: Uint8Array, start: number, end: number): number {
    let crc = 0xffff;
    for (let i = start; i < end; i += 1) {
      crc ^= bytes[i] << 8;
      for (let b = 0; b < 8; b += 1) {
        crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xffff) : ((crc << 1) & 0xffff);
      }
    }
    return crc;
  }

  function checksumVal(bytes: Uint8Array, start: number, end: number, mode: string): number {
    if (mode === 'sum8') {
      let s = 0;
      for (let i = start; i < end; i += 1) s = (s + bytes[i]) & 0xff;
      return s;
    }
    if (mode === 'xor8') {
      let x = 0;
      for (let i = start; i < end; i += 1) x ^= bytes[i];
      return x & 0xff;
    }
    if (mode === 'crc16-ccitt') return crc16Ccitt(bytes, start, end);
    return 0;
  }

  function interpolateTimestamps(sampleCount: number, timestamp: number, prevTs: number | null): Float64Array {
    const timestamps = new Float64Array(sampleCount);
    if (sampleCount === 1) {
      timestamps[0] = timestamp;
      return timestamps;
    }
    const dt = prevTs !== null
      ? Math.max(0.05, Math.min(200, timestamp - prevTs))
      : Math.max(0.5, sampleCount * 0.1);
    const start = timestamp - dt;
    for (let s = 0; s < sampleCount; s += 1) {
      timestamps[s] = start + (dt * (s + 1)) / sampleCount;
    }
    return timestamps;
  }

  function createBinaryParser(): CoreBinaryParser {
    let buffer = new Uint8Array(0);
    let lastPacketTs: number | null = null;
    let validFrames = 0;
    let badFrames = 0;

    return {
      push(chunk: Uint8Array, cfg: BinaryFrameConfig, timestamp = Date.now()): ColumnarBlock | null {
        if (!cfg || !chunk || chunk.byteLength === 0) return null;
        const header = parseHexBytes(cfg.headerHex);
        const tail = parseHexBytes(cfg.tailHex);
        if (!header || !tail || !Array.isArray(cfg.fields) || cfg.fields.length === 0) return null;
        const checksumBytes = cfg.checksum === 'crc16-ccitt'
          ? 2
          : (cfg.checksum === 'sum8' || cfg.checksum === 'xor8' ? 1 : 0);
        let payloadBytes = 0;
        for (let i = 0; i < cfg.fields.length; i += 1) payloadBytes += fieldByteSize(cfg.fields[i].type);
        const frameBytes = header.byteLength + payloadBytes + checksumBytes + tail.byteLength;
        if (frameBytes <= 0 || (header.byteLength === 0 && tail.byteLength === 0 && checksumBytes === 0)) {
          return null;
        }

        let merged: Uint8Array;
        if (buffer.byteLength === 0) {
          merged = chunk;
        } else {
          merged = new Uint8Array(buffer.byteLength + chunk.byteLength);
          merged.set(buffer);
          merged.set(chunk, buffer.byteLength);
        }

        const hLen = header.byteLength;
        const tLen = tail.byteLength;
        const le = cfg.endian !== 'be';
        const len = merged.byteLength;
        const view = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
        const offsets: number[] = [];
        let pos = 0;

        while (pos + frameBytes <= len) {
          if (hLen > 0) {
            let ok = true;
            for (let h = 0; h < hLen; h += 1) {
              if (merged[pos + h] !== header[h]) { ok = false; break; }
            }
            if (!ok) { pos += 1; continue; }
          }
          if (tLen > 0) {
            const tStart = pos + hLen + payloadBytes + checksumBytes;
            let ok = true;
            for (let t = 0; t < tLen; t += 1) {
              if (merged[tStart + t] !== tail[t]) { ok = false; break; }
            }
            if (!ok) {
              if (hLen > 0) badFrames += 1;
              pos += 1;
              continue;
            }
          }
          if (cfg.checksum && cfg.checksum !== 'none') {
            const pStart = pos + hLen;
            const pEnd = pStart + payloadBytes;
            const cStart = cfg.checksumIncludesHeader ? pos : pStart;
            const expected = checksumVal(merged, cStart, pEnd, cfg.checksum);
            const actual = cfg.checksum === 'crc16-ccitt' ? view.getUint16(pEnd, le) : merged[pEnd];
            if (actual !== expected) {
              badFrames += 1;
              pos += 1;
              continue;
            }
          }
          offsets.push(pos + hLen);
          validFrames += 1;
          pos += frameBytes;
        }

        const remaining = len - pos;
        if (remaining === 0) buffer = new Uint8Array(0);
        else if (remaining > 65536) buffer = merged.slice(len - Math.min(4096, frameBytes * 4));
        else buffer = merged.slice(pos);

        const sampleCount = offsets.length;
        if (sampleCount === 0) return null;

        const fieldCount = cfg.fields.length;
        const timestamps = interpolateTimestamps(sampleCount, timestamp, lastPacketTs);
        lastPacketTs = timestamp;
        const channelIds = cfg.fields.map((f, idx) => (f.name && f.name.trim()) || (`ch${idx}`));
        const columns = Array.from({ length: fieldCount }, () => new Float32Array(sampleCount));
        const fOffsets = new Int32Array(fieldCount);
        let cur = 0;
        for (let c = 0; c < fieldCount; c += 1) {
          fOffsets[c] = cur;
          cur += fieldByteSize(cfg.fields[c].type);
        }
        for (let s = 0; s < sampleCount; s += 1) {
          const pBase = offsets[s];
          for (let c = 0; c < fieldCount; c += 1) {
            const f = cfg.fields[c];
            const raw = readField(view, pBase + fOffsets[c], f.type, le);
            const scale = Number.isFinite(f.scale) ? f.scale : 1;
            const offset = Number.isFinite(f.offset) ? f.offset : 0;
            columns[c][s] = raw * scale + offset;
          }
        }
        return { sampleCount, timestamps, channelIds, columns };
      },
      reset() {
        buffer = new Uint8Array(0);
        lastPacketTs = null;
        validFrames = 0;
        badFrames = 0;
      },
      getValidFrames() {
        return validFrames;
      },
      getBadFrames() {
        return badFrames;
      },
    };
  }

  function createCsvParser(): CoreCsvParser {
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let pending = '';
    let lastPacketTs: number | null = null;
    let validFrames = 0;

    return {
      push(chunk: Uint8Array, timestamp = Date.now(), options?: Partial<CsvTextConfig>): ColumnarBlock | null {
        if (!chunk || chunk.byteLength === 0) return null;
        // Bound single-chunk size to prevent unbounded split/allocation pressure on malformed huge bursts
        let bounded = chunk;
        if (chunk.byteLength > MAX_CSV_CHUNK_BYTES) {
          bounded = chunk.subarray(chunk.byteLength - MAX_CSV_CHUNK_BYTES);
          pending = '';
        }
        const text = pending + decoder.decode(bounded, { stream: true });
        const lines = text.split(/\r?\n/);
        pending = lines.pop() ?? '';
        if (pending.length > 16384) pending = '';

        const delimiter = options?.delimiter ?? 'comma';
        const prefixFilter = (options?.prefixFilter ?? '').trim();

        const rows: number[][] = [];
        // If a burst has more than MAX_CSV_ROWS_PER_CHUNK lines, retain the newest lines within cap
        const startLine = lines.length > MAX_CSV_ROWS_PER_CHUNK ? lines.length - MAX_CSV_ROWS_PER_CHUNK : 0;
        for (let i = startLine; i < lines.length; i += 1) {
          const trimmed = lines[i].trim();
          if (!trimmed) continue;
          const colonIdx = trimmed.indexOf(':');
          if (prefixFilter) {
            const linePrefix = colonIdx >= 0 ? trimmed.slice(0, colonIdx).trim() : '';
            if (linePrefix !== prefixFilter) continue;
          }
          const body = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
          const tokens = delimiter === 'whitespace'
            ? body.trim().split(/\s+/)
            : delimiter === 'semicolon'
              ? body.split(';')
              : body.split(',');
          const nums: number[] = [];
          for (let j = 0; j < tokens.length; j += 1) {
            const tok = tokens[j].trim();
            if (!tok) continue;
            const v = Number(tok);
            if (Number.isFinite(v)) nums.push(v);
          }
          if (nums.length > 0) rows.push(nums);
        }

        if (rows.length === 0) return null;
        const sampleCount = rows.length;
        validFrames += sampleCount;
        const maxCh = rows.reduce((m, r) => Math.max(m, r.length), 0);
        const timestamps = interpolateTimestamps(sampleCount, timestamp, lastPacketTs);
        lastPacketTs = timestamp;
        const channelIds = Array.from({ length: maxCh }, (_, idx) => `ch${idx}`);
        const columns = Array.from({ length: maxCh }, () => new Float32Array(sampleCount));
        for (let s = 0; s < sampleCount; s += 1) {
          const row = rows[s];
          for (let c = 0; c < maxCh; c += 1) {
            columns[c][s] = c < row.length ? row[c] : Number.NaN;
          }
        }
        return { sampleCount, timestamps, channelIds, columns };
      },
      reset() {
        pending = '';
        lastPacketTs = null;
        validFrames = 0;
      },
      getValidFrames() {
        return validFrames;
      },
    };
  }

  return {
    MAX_CSV_CHUNK_BYTES,
    MAX_CSV_ROWS_PER_CHUNK,
    createBinaryParser,
    createCsvParser,
  };
}
