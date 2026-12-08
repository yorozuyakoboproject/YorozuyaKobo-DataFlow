import { crc16, type ColumnarBlock } from '@workbench/sdk';
import { createCodecCore } from './parser-core.js';

export type CustomFieldType = 'u8' | 'i8' | 'u16' | 'i16' | 'u32' | 'i32' | 'f32' | 'f64';

export interface CustomFieldSpec {
  name: string;
  type: CustomFieldType;
  scale: number;
  offset: number;
}

export type CustomChecksumMode = 'none' | 'sum8' | 'xor8' | 'crc16-ccitt';

export interface CustomFrameConfig {
  headerHex: string;
  tailHex: string;
  endian: 'le' | 'be';
  checksum: CustomChecksumMode;
  checksumIncludesHeader: boolean;
  fields: CustomFieldSpec[];
}

export type BinaryFrameConfig = CustomFrameConfig;

export interface CustomFrameLayout {
  header: Uint8Array;
  tail: Uint8Array;
  payloadBytes: number;
  checksumBytes: number;
  frameBytes: number;
  error?: string;
}

export interface CustomFramePreset {
  id: string;
  label: string;
  config: CustomFrameConfig;
}

export const FIELD_TYPE_OPTIONS: readonly { value: CustomFieldType; label: string; bytes: number }[] = [
  { value: 'u8', label: 'u8 (1B)', bytes: 1 },
  { value: 'i8', label: 'i8 (1B)', bytes: 1 },
  { value: 'u16', label: 'u16 (2B)', bytes: 2 },
  { value: 'i16', label: 'i16 (2B)', bytes: 2 },
  { value: 'u32', label: 'u32 (4B)', bytes: 4 },
  { value: 'i32', label: 'i32 (4B)', bytes: 4 },
  { value: 'f32', label: 'f32 (4B)', bytes: 4 },
  { value: 'f64', label: 'f64 (8B)', bytes: 8 },
];

export const CUSTOM_FRAME_PRESETS: readonly CustomFramePreset[] = [
  {
    id: 'default-f32-tail',
    label: '3×f32 + 帧尾 0000807F（默认）',
    config: {
      headerHex: '',
      tailHex: '00 00 80 7F',
      endian: 'le',
      checksum: 'none',
      checksumIncludesHeader: false,
      fields: [
        { name: 'ch0', type: 'f32', scale: 1, offset: 0 },
        { name: 'ch1', type: 'f32', scale: 1, offset: 0 },
        { name: 'ch2', type: 'f32', scale: 1, offset: 0 },
      ],
    },
  },
  {
    id: 'mcu-imu-i16',
    label: 'IMU 定点 (AA55 + 3×i16 + Sum8)',
    config: {
      headerHex: 'AA 55',
      tailHex: '',
      endian: 'le',
      checksum: 'sum8',
      checksumIncludesHeader: false,
      fields: [
        { name: 'pitch', type: 'i16', scale: 0.01, offset: 0 },
        { name: 'roll', type: 'i16', scale: 0.01, offset: 0 },
        { name: 'yaw', type: 'i16', scale: 0.01, offset: 0 },
      ],
    },
  },
  {
    id: 'mcu-float-crlf',
    label: '浮点结构体 (AA55 + 3×f32 + 0D0A)',
    config: {
      headerHex: 'AA 55',
      tailHex: '0D 0A',
      endian: 'le',
      checksum: 'none',
      checksumIncludesHeader: false,
      fields: [
        { name: 'ch0', type: 'f32', scale: 1, offset: 0 },
        { name: 'ch1', type: 'f32', scale: 1, offset: 0 },
        { name: 'ch2', type: 'f32', scale: 1, offset: 0 },
      ],
    },
  },
  {
    id: 'mcu-adc-crc16',
    label: 'ADC 采集 (5AA5 + 4×u16 + CRC16)',
    config: {
      headerHex: '5A A5',
      tailHex: '',
      endian: 'le',
      checksum: 'crc16-ccitt',
      checksumIncludesHeader: true,
      fields: [
        { name: 'adc0', type: 'u16', scale: 0.001, offset: 0 },
        { name: 'adc1', type: 'u16', scale: 0.001, offset: 0 },
        { name: 'adc2', type: 'u16', scale: 0.001, offset: 0 },
        { name: 'adc3', type: 'u16', scale: 0.001, offset: 0 },
      ],
    },
  },
];

export const DEFAULT_BINARY_FRAME_CONFIG: BinaryFrameConfig = structuredClone(CUSTOM_FRAME_PRESETS[0].config);
export const DEFAULT_CUSTOM_FRAME_CONFIG: CustomFrameConfig = DEFAULT_BINARY_FRAME_CONFIG;

export function fieldByteSize(type: CustomFieldType): number {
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
  }
}

export function checksumByteSize(mode: CustomChecksumMode): number {
  switch (mode) {
    case 'none':
      return 0;
    case 'sum8':
    case 'xor8':
      return 1;
    case 'crc16-ccitt':
      return 2;
  }
}

export function parseOptionalHex(raw: string): Uint8Array {
  const cleaned = raw.replace(/0x/gi, '').replace(/[\s,_-]+/g, '');
  if (!cleaned) return new Uint8Array(0);
  if (cleaned.length % 2 !== 0 || /[^0-9a-f]/i.test(cleaned)) {
    throw new Error(`无效的 Hex 字节序列: "${raw}"`);
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function computeCustomFrameLayout(cfg: CustomFrameConfig): CustomFrameLayout {
  let header: Uint8Array = new Uint8Array(0);
  let tail: Uint8Array = new Uint8Array(0);
  try {
    header = parseOptionalHex(cfg.headerHex ?? '');
  } catch (err) {
    return {
      header,
      tail,
      payloadBytes: 0,
      checksumBytes: 0,
      frameBytes: 0,
      error: `帧头格式错误：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    tail = parseOptionalHex(cfg.tailHex ?? '');
  } catch (err) {
    return {
      header,
      tail,
      payloadBytes: 0,
      checksumBytes: 0,
      frameBytes: 0,
      error: `帧尾格式错误：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!Array.isArray(cfg.fields) || cfg.fields.length === 0) {
    return {
      header,
      tail,
      payloadBytes: 0,
      checksumBytes: checksumByteSize(cfg.checksum),
      frameBytes: 0,
      error: '请至少定义一个通道字段。',
    };
  }
  let payloadBytes = 0;
  for (const f of cfg.fields) {
    payloadBytes += fieldByteSize(f.type);
  }
  const checksumBytes = checksumByteSize(cfg.checksum);
  const frameBytes = header.byteLength + payloadBytes + checksumBytes + tail.byteLength;
  return { header, tail, payloadBytes, checksumBytes, frameBytes };
}

function writeField(view: DataView, byteOffset: number, type: CustomFieldType, value: number, littleEndian: boolean): void {
  switch (type) {
    case 'u8': view.setUint8(byteOffset, Math.round(value)); break;
    case 'i8': view.setInt8(byteOffset, Math.round(value)); break;
    case 'u16': view.setUint16(byteOffset, Math.round(value), littleEndian); break;
    case 'i16': view.setInt16(byteOffset, Math.round(value), littleEndian); break;
    case 'u32': view.setUint32(byteOffset, Math.round(value), littleEndian); break;
    case 'i32': view.setInt32(byteOffset, Math.round(value), littleEndian); break;
    case 'f32': view.setFloat32(byteOffset, value, littleEndian); break;
    case 'f64': view.setFloat64(byteOffset, value, littleEndian); break;
  }
}

function computeChecksumValue(bytes: Uint8Array, start: number, end: number, mode: CustomChecksumMode): number {
  if (mode === 'sum8') {
    let sum = 0;
    for (let i = start; i < end; i += 1) sum = (sum + bytes[i]) & 0xff;
    return sum;
  }
  if (mode === 'xor8') {
    let acc = 0;
    for (let i = start; i < end; i += 1) acc ^= bytes[i];
    return acc & 0xff;
  }
  if (mode === 'crc16-ccitt') {
    return crc16(bytes.subarray(start, end));
  }
  return 0;
}

/**
 * Encodes physical values into a single binary frame matching CustomFrameConfig.
 * Useful for unit testing and interactive "Inject Test Frame" verification.
 */
export function encodeCustomFrame(cfg: CustomFrameConfig, physicalValues: readonly number[]): Uint8Array {
  const layout = computeCustomFrameLayout(cfg);
  if (layout.error || layout.frameBytes <= 0) {
    throw new Error(layout.error ?? 'Invalid custom frame config');
  }
  const out = new Uint8Array(layout.frameBytes);
  const view = new DataView(out.buffer);
  const le = cfg.endian === 'le';

  let cursor = 0;
  if (layout.header.byteLength > 0) {
    out.set(layout.header, cursor);
    cursor += layout.header.byteLength;
  }

  const payloadStart = cursor;
  for (let i = 0; i < cfg.fields.length; i += 1) {
    const f = cfg.fields[i];
    const phys = physicalValues[i] ?? 0;
    const scale = Number.isFinite(f.scale) && f.scale !== 0 ? f.scale : 1;
    const offset = Number.isFinite(f.offset) ? f.offset : 0;
    const rawVal = (phys - offset) / scale;
    writeField(view, cursor, f.type, rawVal, le);
    cursor += fieldByteSize(f.type);
  }
  const payloadEnd = cursor;

  if (cfg.checksum !== 'none') {
    const checkStart = cfg.checksumIncludesHeader ? 0 : payloadStart;
    const expected = computeChecksumValue(out, checkStart, payloadEnd, cfg.checksum);
    if (cfg.checksum === 'crc16-ccitt') {
      view.setUint16(cursor, expected, le);
      cursor += 2;
    } else {
      out[cursor] = expected & 0xff;
      cursor += 1;
    }
  }

  if (layout.tail.byteLength > 0) {
    out.set(layout.tail, cursor);
  }
  return out;
}

export function generateCustomFrameCStruct(cfg: CustomFrameConfig): string {
  const layout = computeCustomFrameLayout(cfg);
  if (layout.error) return `// ${layout.error}`;
  const cTypeMap: Record<CustomFieldType, string> = {
    u8: 'uint8_t',
    i8: 'int8_t',
    u16: 'uint16_t',
    i16: 'int16_t',
    u32: 'uint32_t',
    i32: 'int32_t',
    f32: 'float',
    f64: 'double',
  };
  const lines: string[] = [
    `// 总帧长: ${layout.frameBytes} B (${cfg.endian === 'le' ? '小端 LE' : '大端 BE'})`,
    'typedef struct __attribute__((packed)) {',
  ];
  if (layout.header.byteLength > 0) {
    const hexList = [...layout.header].map((b) => `0x${b.toString(16).toUpperCase().padStart(2, '0')}`).join(', ');
    lines.push(`  uint8_t header[${layout.header.byteLength}]; // { ${hexList} }`);
  }
  for (let i = 0; i < cfg.fields.length; i += 1) {
    const f = cfg.fields[i];
    const safeName = (f.name || `ch${i}`).replace(/[^a-zA-Z0-9_]/g, '_');
    const note = f.scale !== 1 || f.offset !== 0 ? ` // phys = raw * ${f.scale} + ${f.offset}` : '';
    lines.push(`  ${cTypeMap[f.type]} ${safeName};${note}`);
  }
  if (cfg.checksum === 'sum8' || cfg.checksum === 'xor8') {
    lines.push(`  uint8_t checksum; // ${cfg.checksum.toUpperCase()}${cfg.checksumIncludesHeader ? ' (含帧头)' : ' (仅载荷)'}`);
  } else if (cfg.checksum === 'crc16-ccitt') {
    lines.push(`  uint16_t crc16; // CRC16-CCITT${cfg.checksumIncludesHeader ? ' (含帧头)' : ' (仅载荷)'}`);
  }
  if (layout.tail.byteLength > 0) {
    const hexList = [...layout.tail].map((b) => `0x${b.toString(16).toUpperCase().padStart(2, '0')}`).join(', ');
    lines.push(`  uint8_t tail[${layout.tail.byteLength}]; // { ${hexList} }`);
  }
  lines.push('} CustomFrame_t;');
  return lines.join('\n');
}

const sharedCodecCore = createCodecCore();

export class CustomBinaryFrameParser {
  private readonly inner = sharedCodecCore.createBinaryParser();

  get validFrames(): number {
    return this.inner.getValidFrames();
  }

  get badFrames(): number {
    return this.inner.getBadFrames();
  }

  push(chunk: Uint8Array, cfg: CustomFrameConfig, timestamp = Date.now()): ColumnarBlock | null {
    return this.inner.push(chunk, cfg, timestamp);
  }

  reset(): void {
    this.inner.reset();
  }
}
