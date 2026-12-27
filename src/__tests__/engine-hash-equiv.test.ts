/**
 * engine-hash-equiv.test.ts —— 流式规范哈希（CanonicalHasher）与旧实现逐位等价的门禁。
 *
 * 旧实现：stableStringify(v) 拼出规范 JSON 字符串 → 逐字符双路 FNV + 长度/前 64 字符折叠。
 * 新实现不分配整棵大字符串，直接在遍历对象时喂字符；指纹必须完全一致（否则历史存档/对账全断）。
 */
import { describe, expect, it } from 'vitest';
import { hashValue, Kernel, stableStringify } from '../engine';
import { hashStr, mix32 } from '../engine/rand';

/** 旧实现原样复刻（参照组，不参与生产路径） */
function referenceHashValue(v: unknown): string {
  const s = typeof v === 'string' ? v : stableStringify(v);
  let a = 0x811c9dc5;
  let b = 0x27d4eb2f;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b = (b ^ (b >>> 13)) >>> 0;
  }
  a = mix32(a ^ mix32(s.length));
  b = mix32(b ^ a ^ hashStr(s.slice(0, 64)));
  const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
  return hex8(a) + hex8(b);
}

describe('流式规范哈希与旧实现逐位一致', () => {
  it('基础类型 / 转义 / 嵌套对象 / 数组 / 特殊数值 / 稀疏数组 / undefined 字段', () => {
    const sparse: unknown[] = [];
    sparse.length = 3;
    sparse[1] = 'x';
    const cases: unknown[] = [
      null,
      true,
      false,
      0,
      -0,
      1,
      -1,
      0.5,
      1e21,
      1e-7,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '',
      'plain',
      '引号"和\\反斜杠\n换行\t制表',
      'emoji 😀 与代理对',
      undefined,
      [1, 2, 3],
      [undefined, null, 'x'],
      sparse,
      {},
      { b: 1, a: 2 },
      { z: { y: 1, x: 2 }, a: [{ c: 3, b: 4 }] },
      { keep: 1, drop: undefined },
      { '123': 'num-key', '': 'empty-key' },
      'x'.repeat(200), // 超过 64 字符头折叠
    ];
    for (const c of cases) expect(hashValue(c)).toBe(referenceHashValue(c));
  });

  it('真实 Kernel 状态在多 tick 后：stateHash 与旧实现参照一致', () => {
    const k = Kernel.create({ seed: 909 });
    k.spawn('pawn', { name: '甲', hp: 100, flags: { a: 1, b: [1, 2, 3] } });
    k.spawn('pawn', { name: '乙"引号"', hp: 50, extra: undefined });
    k.tick(0.5);
    k.tick(0.5);
    expect(k.stateHash()).toBe(referenceHashValue(k.state));
    expect(k.stateHash()).toMatch(/^[0-9a-f]{16}$/);
    // 快照读档后同指纹
    const k2 = Kernel.fromSnapshot(k.snapshot(), []);
    expect(k2.stateHash()).toBe(k.stateHash());
  });
});