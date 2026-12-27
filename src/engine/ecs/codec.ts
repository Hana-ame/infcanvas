/**
 * engine/ecs/codec.ts —— ECS 内核的二进制底层工具。
 *
 * 三类东西全部走二进制，不碰 JSON：
 *  - ByteWriter / ByteReader：小端标量 + 长度前缀字符串/字节块；
 *  - 值编码：命令参数 / 日志条目用紧凑标签二进制（整数走 4 字节，浮点 8 字节，对象键排序保证确定）；
 *  - 跨进程帧：4 字节长度前缀 + 通道 + 请求号 + 载荷，FrameDecoder 处理分片与粘包。
 *
 * 另给状态指纹用的 hashBytes（两路 32 位 FNV 变体拼 16 位 hex，纯字节流，无需 JSON 规范化）。
 */
import { mix32 } from '../rand';

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 是否小端宿主（唯一支持的快照宿主字节序；非小端会抛错而不是静默写坏） */
export function isLittleEndianHost(): boolean {
  return LITTLE_ENDIAN;
}

/** 小端二进制写入器：自动扩容，finish() 给精确长度的 Uint8Array 副本 */
export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(Math.max(16, initialCapacity));
    this.view = new DataView(this.buf.buffer);
  }

  get length(): number {
    return this.pos;
  }

  private ensure(n: number): void {
    const need = this.pos + n;
    if (need <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  u16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v & 0xffff, true);
    this.pos += 2;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  i32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0, true);
    this.pos += 4;
  }

  f64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  /** 原始字节（无长度前缀），写定长字段/列字节段用 */
  raw(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  /** 长度前缀字节块（u32 长度 + 内容） */
  bytes(bytes: Uint8Array): void {
    this.u32(bytes.length);
    this.raw(bytes);
  }

  /** 长度前缀 UTF-8 字符串 */
  string(s: string): void {
    this.bytes(encoder.encode(s));
  }

  /** 当前已写内容视图（不拷贝，调用方不得改） */
  currentBytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/** 小端二进制读取器：越界直接抛错（坏档/短包不能静默读错位） */
export class ByteReader {
  private readonly view: DataView;
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  get offset(): number {
    return this.pos;
  }

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  private need(n: number): void {
    if (n < 0 || this.pos + n > this.buf.length) {
      throw new Error(`二进制读取越界：需要 ${n} 字节，剩余 ${this.remaining} 字节`);
    }
  }

  u8(): number {
    this.need(1);
    return this.buf[this.pos++];
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  raw(n: number): Uint8Array {
    this.need(n);
    const out = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  bytes(): Uint8Array {
    const len = this.u32();
    return this.raw(len);
  }

  string(): string {
    return decoder.decode(this.bytes());
  }

  /** 断言读到末尾（坏包多出字节时响亮报错） */
  expectEnd(): void {
    if (this.remaining !== 0) throw new Error(`二进制包末尾多出 ${this.remaining} 字节`);
  }
}

// ================= 紧凑值编码（命令参数 / 日志用，非高频列存储） =================

const TAG_NULL = 0;
const TAG_FALSE = 1;
const TAG_TRUE = 2;
const TAG_I32 = 3;
const TAG_F64 = 4;
const TAG_STRING = 5;
const TAG_ARRAY = 6;
const TAG_OBJECT = 7;
const TAG_BYTES = 8;
const TAG_UNDEFINED = 9;

function writeValueTo(w: ByteWriter, v: unknown): void {
  if (v === null) {
    w.u8(TAG_NULL);
    return;
  }
  if (v === undefined) {
    w.u8(TAG_UNDEFINED);
    return;
  }
  if (v === false) {
    w.u8(TAG_FALSE);
    return;
  }
  if (v === true) {
    w.u8(TAG_TRUE);
    return;
  }
  if (typeof v === 'number') {
    if (Number.isInteger(v) && !Object.is(v, -0) && v >= -0x80000000 && v <= 0x7fffffff) {
      w.u8(TAG_I32);
      w.i32(v);
    } else {
      w.u8(TAG_F64);
      w.f64(v);
    }
    return;
  }
  if (typeof v === 'string') {
    w.u8(TAG_STRING);
    w.string(v);
    return;
  }
  if (v instanceof Uint8Array) {
    w.u8(TAG_BYTES);
    w.bytes(v);
    return;
  }
  if (Array.isArray(v)) {
    w.u8(TAG_ARRAY);
    w.u32(v.length);
    for (const item of v) writeValueTo(w, item);
    return;
  }
  if (typeof v === 'object') {
    w.u8(TAG_OBJECT);
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    w.u32(keys.length);
    for (const k of keys) {
      w.string(k);
      writeValueTo(w, obj[k]);
    }
    return;
  }
  throw new Error(`不可编码的值类型：${typeof v}`);
}

function readValueFrom(r: ByteReader): unknown {
  const tag = r.u8();
  switch (tag) {
    case TAG_NULL:
      return null;
    case TAG_UNDEFINED:
      return undefined;
    case TAG_FALSE:
      return false;
    case TAG_TRUE:
      return true;
    case TAG_I32:
      return r.i32();
    case TAG_F64:
      return r.f64();
    case TAG_STRING:
      return r.string();
    case TAG_BYTES:
      return r.bytes();
    case TAG_ARRAY: {
      const n = r.u32();
      const out: unknown[] = new Array(n);
      for (let i = 0; i < n; i++) out[i] = readValueFrom(r);
      return out;
    }
    case TAG_OBJECT: {
      const n = r.u32();
      const out: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) {
        const k = r.string();
        out[k] = readValueFrom(r);
      }
      return out;
    }
    default:
      throw new Error(`未知的值编码标签：${tag}`);
  }
}

export function encodeValue(v: unknown): Uint8Array {
  const w = new ByteWriter();
  writeValueTo(w, v);
  return w.finish();
}

export function decodeValue(bytes: Uint8Array): unknown {
  const r = new ByteReader(bytes);
  const v = readValueFrom(r);
  r.expectEnd();
  return v;
}

// ================= 跨进程二进制帧 =================

/**
 * 帧格式（全部小端）：
 *   u32 bodyLength（= 1 + 4 + payload.length）
 *   u8  channel（逻辑通道：0 step / 1 snapshot / 2 自定义插件消息 …）
 *   u32 requestId
 *   payload...
 *
 * 传输层只负责按长度切帧；FrameDecoder 可处理任意分片（半个帧、一帧分多次到）与一次到多帧（粘包）。
 */
export interface BinaryFrame {
  channel: number;
  id: number;
  payload: Uint8Array;
}

export function encodeFrame(channel: number, id: number, payload: Uint8Array): Uint8Array {
  const bodyLen = 1 + 4 + payload.length;
  const w = new ByteWriter(4 + bodyLen);
  w.u32(bodyLen);
  w.u8(channel);
  w.u32(id);
  w.raw(payload);
  return w.finish();
}

/** 值版便捷帧：payload 用紧凑值编码 */
export function encodeValueFrame(channel: number, id: number, value: unknown): Uint8Array {
  return encodeFrame(channel, id, encodeValue(value));
}

export class FrameDecoder {
  private buf: Uint8Array = new Uint8Array(0);

  constructor(private readonly maxFrameBytes = 64 * 1024 * 1024) {}

  get bufferedBytes(): number {
    return this.buf.length;
  }

  push(chunk: Uint8Array): BinaryFrame[] {
    if (chunk.length === 0) return [];
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    const view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    const frames: BinaryFrame[] = [];
    let offset = 0;
    while (this.buf.length - offset >= 4) {
      const bodyLen = view.getUint32(offset, true);
      if (bodyLen < 5 || bodyLen > this.maxFrameBytes) {
        throw new Error(`非法帧长度：${bodyLen}`);
      }
      if (this.buf.length - offset < 4 + bodyLen) break;
      const channel = this.buf[offset + 4];
      const id = view.getUint32(offset + 5, true);
      const payload = this.buf.slice(offset + 9, offset + 4 + bodyLen);
      frames.push({ channel, id, payload });
      offset += 4 + bodyLen;
    }
    if (offset > 0) this.buf = this.buf.slice(offset);
    return frames;
  }
}

/** 二进制内容指纹：两路 32 位 FNV 变体 + mix32，输出 16 位 hex（不做 JSON 规范化） */
export function hashBytes(bytes: Uint8Array): string {
  let a = 0x811c9dc5;
  let b = 0x27d4eb2f;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b = (b ^ (b >>> 13)) >>> 0;
  }
  a = mix32(a ^ mix32(bytes.length));
  b = mix32(b ^ a);
  const hex8 = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return hex8(a) + hex8(b);
}

export function fnv1a32(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
  return h >>> 0;
}

export function isLittleEndian(): boolean {
  return LITTLE_ENDIAN;
}