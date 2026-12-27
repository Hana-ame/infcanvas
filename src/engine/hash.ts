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

/** 64 位内容指纹（16 位 hex）：对任意可 JSON 值做规范化 → 哈希 */
export function hashValue(v: unknown): string {
  const s = typeof v === 'string' ? v : stableStringify(v);
  let a = 0x811c9dc5;
  let b = 0x27d4eb2f;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b = (b ^ (b >>> 13)) >>> 0;
  }
  // 把两路结果再折叠混入长度与 hashStr 的结果，避免短串碰撞
  a = mix32(a ^ mix32(s.length));
  b = mix32(b ^ a ^ hashStr(s.slice(0, 64)));
  return hex8(a) + hex8(b);
}