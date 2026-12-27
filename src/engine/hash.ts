/**
 * engine/hash.ts —— 状态指纹（stateHash）：分布式副本对账 / 回放校验用。
 *
 * 只做内容摘要（非加密）：两路 32 位 FNV 变体 + mix32 finalizer 拼成 16 位 hex。
 * 纯 JS 整数运算 → 浏览器 / Node / worker 线程结果一致。
 * 关键在 stableStringify：对象 key 必须先规范化排序，否则同一逻辑值因插入顺序不同会得出不同指纹。
 */
import { hashStr, mix32 } from './rand';

/** 规范化 JSON：对象 key 按 UTF-16 码元字典序；数组保序；undefined 字段剔除（与 JSON.stringify 一致语义） */
export function stableStringify(v: unknown): string {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'number') return Number.isFinite(v as number) ? JSON.stringify(v) : 'null';
  if (t === 'string' || t === 'boolean') return JSON.stringify(v);
  if (t !== 'object') return 'null'; // undefined / function / symbol
  if (Array.isArray(v)) return '[' + v.map((x) => stableStringify(x)).join(',') + ']';
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

function hex8(n: number): string {
  return (n >>> 0).toString(16).padStart(8, '0');
}

/** 与 JSON.stringify(s) 等价；纯 ASCII 无转义字符走快速路径，避免为每个字段名/短字符串调用一次 JSON 序列化 */
function quoteString(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34 || c === 92 || c < 32 || (c >= 0xd800 && c <= 0xdfff)) return JSON.stringify(s);
  }
  return '"' + s + '"';
}

/**
 * 流式规范哈希器：逐字符喂入，不先拼出整棵规范 JSON 大字符串。
 * 算法与 hashValue(旧实现: stableStringify → 逐字符 FNV 双路 → mix32/前 64 字符 hashStr) 逐位一致，
 * 只是把「先分配巨型字符串、再扫一遍」改成「遍历对象时直接喂字符」，热路径省掉大块字符串分配。
 */
class CanonicalHasher {
  private a = 0x811c9dc5;
  private b = 0x27d4eb2f;
  private len = 0;
  private head = 0x811c9dc5;
  private headLen = 0;

  private char(c: number): void {
    this.a = Math.imul(this.a ^ c, 0x01000193);
    let b = Math.imul(this.b ^ c, 0x85ebca6b);
    b = (b ^ (b >>> 13)) >>> 0;
    this.b = b;
    this.len++;
    if (this.headLen < 64) {
      this.head = Math.imul(this.head ^ c, 0x01000193);
      this.headLen++;
    }
  }

  feed(s: string): void {
    for (let i = 0; i < s.length; i++) this.char(s.charCodeAt(i));
  }

  feedValue(v: unknown): void {
    if (v === null) {
      this.feed('null');
      return;
    }
    const t = typeof v;
    if (t === 'number') {
      this.feed(Number.isFinite(v as number) ? String(v) : 'null');
      return;
    }
    if (t === 'boolean') {
      this.feed(v ? 'true' : 'false');
      return;
    }
    if (t === 'string') {
      this.feed(quoteString(v as string));
      return;
    }
    if (t !== 'object') {
      this.feed('null'); // undefined / function / symbol
      return;
    }
    if (Array.isArray(v)) {
      this.feed('[');
      for (let i = 0; i < v.length; i++) {
        if (i > 0) this.feed(',');
        // 与稳定序列化保持一致：稀疏数组的洞不产出 'null'（map 跳过洞 → join 为空）
        if (i in v) this.feedValue(v[i]);
      }
      this.feed(']');
      return;
    }
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    this.feed('{');
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) this.feed(',');
      this.feed(quoteString(keys[i]!));
      this.feed(':');
      this.feedValue(obj[keys[i]]);
    }
    this.feed('}');
  }

  finish(): string {
    let a = mix32(this.a ^ mix32(this.len));
    let b = mix32(this.b ^ a ^ (this.head >>> 0));
    a >>>= 0;
    b >>>= 0;
    return hex8(a) + hex8(b);
  }
}

/** 64 位内容指纹（16 位 hex）：对任意可 JSON 值做规范化 → 哈希（流式，结果与 stableStringify 旧路径逐位一致） */
export function hashValue(v: unknown): string {
  const h = new CanonicalHasher();
  if (typeof v === 'string') h.feed(v);
  else h.feedValue(v);
  return h.finish();
}