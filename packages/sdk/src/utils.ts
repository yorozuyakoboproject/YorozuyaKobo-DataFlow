import type { UiService } from './types.js';

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const textEncoder = new TextEncoder();

export function formatTimestamp(date: Date = new Date()): string {
  const pad = (value: number, length = 2) => String(value).padStart(length, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export function bytesToHex(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const parts = new Array<string>(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    parts[i] = bytes[i].toString(16).padStart(2, '0').toUpperCase();
  }
  return parts.join(' ');
}

export function cleanText(text: string): string {
  return String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (char) => {
    const code = char.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase();
    return `\\x${code}`;
  });
}

export function decodeBytes(bytes: Uint8Array): string {
  try {
    return cleanText(textDecoder.decode(bytes));
  } catch {
    return bytesToHex(bytes);
  }
}

export function encodeText(text: string): Uint8Array {
  return textEncoder.encode(text);
}

export function parseHex(value: string): Uint8Array {
  const compact = value.trim().replace(/[\s,]+/g, '');
  if (!compact) throw new Error('请输入要发送的 HEX 字节。');
  if (!/^[0-9a-f]+$/i.test(compact)) {
    throw new Error('HEX 只能包含 0-9、A-F 字符，并以完整字节分隔。');
  }
  if (compact.length % 2 !== 0) {
    throw new Error('HEX 字符数必须为偶数，每两个字符代表一个字节。');
  }
  const bytes = new Uint8Array(compact.length / 2);
  for (let index = 0; index < compact.length; index += 2) {
    bytes[index / 2] = Number.parseInt(compact.slice(index, index + 2), 16);
  }
  return bytes;
}

export function lineEndingBytes(value: string): string {
  return value === 'lf' ? '\n' : value === 'cr' ? '\r' : value === 'crlf' ? '\r\n' : '';
}

export function crc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

export function formatBytesPerSec(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s';
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

export function isEnglishLang(lang: string | undefined): boolean {
  return Boolean(lang && lang.toLowerCase().startsWith('en'));
}

export function translateOr(
  ui: Pick<UiService, 't'>,
  key: string,
  fallback: string,
  ...args: unknown[]
): string {
  const res = ui.t(key, ...args);
  return res === key ? fallback : res;
}

/**
 * Localizes known default titles/status labels (including compound `"A · B"`,
 * numbered `"A #2"`, and `"画布 N" / "Canvas N"` defaults) while leaving
 * arbitrary user-renamed titles untouched.
 */
export function localizeKnownText(
  ui: Pick<UiService, 't' | 'language'>,
  text: string | undefined,
): string {
  if (!text) return '';
  const directKey = `text.${text}`;
  const direct = ui.t(directKey);
  if (direct !== directKey) return direct;

  const en = isEnglishLang(ui.language());
  const canvasZh = text.match(/^画布\s+(\d+)$/);
  if (canvasZh) return en ? `Canvas ${canvasZh[1]}` : text;
  const canvasEn = text.match(/^Canvas\s+(\d+)$/);
  if (canvasEn) return en ? text : `画布 ${canvasEn[1]}`;

  const numMatch = text.match(/^(.+?)\s+#(\d+)$/);
  if (numMatch) {
    const base = localizeKnownText(ui, numMatch[1]);
    return `${base} #${numMatch[2]}`;
  }

  const dotIdx = text.indexOf(' · ');
  if (dotIdx > 0) {
    const left = localizeKnownText(ui, text.slice(0, dotIdx));
    const right = localizeKnownText(ui, text.slice(dotIdx + 3));
    return `${left} · ${right}`;
  }

  return text;
}
