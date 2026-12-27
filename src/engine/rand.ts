/**
 * engine/rand.ts —— 无状态计数器式随机（并行安全随机原语）。
 *
 * 为什么不用单流 mulberry32 做并行：单流有游标，「谁先抽谁先拿数」，
 * 并行执行先后 / 分片方式一变结果就变。这里的随机值只由
 * (seed, tick, domain, keys…, counter) 哈希决定 → 与调用顺序、调用次数无关。
 * 全用 32 位整数位运算（不依赖 Math.sin / 平台浮点）→ 跨机器、跨 JS 引擎逐位一致。
 */

/** 无状态随机的 key：字符串或整数（整数按 32 位位模式混入，字符串按 FNV-1a） */
export type RandKey = string | number;

/** 随机流：同一 (domain, keys) 下 counter 依次 +1，只在当 tick 有效（tick 变了 = 新流） */
export interface RandStream {
  next(): number;
}

/** 32 位 finalizer（murmur3 风格）：雪崩好、纯整数运算 → 跨 JS 引擎逐位一致 */
export function mix32(x: number): number {
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

/** 字符串 → 32 位（FNV-1a） */
export function hashStr(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * 无状态随机核心：hash(seed, tick, domain, keys…, counter) → [0, 1)。
 * 独立导出以便单测与集群外工具（回放校验、分片模拟器、worker 线程）直接调用。
 */
export function statelessRand(
  seed: number,
  tick: number,
  domain: string,
  keys: readonly RandKey[],
  counter = 0,
): number {
  let h = mix32((seed >>> 0) ^ 0x9e3779b9);
  h = mix32(h ^ hashStr(domain));
  h = mix32(h ^ Math.imul(tick | 0, 0x9e3779b1));
  for (const key of keys) {
    h = typeof key === 'number'
      ? mix32(h ^ Math.imul(key | 0, 0x85ebca6b) ^ (key | 0))
      : mix32(h ^ hashStr(key));
  }
  h = mix32(h ^ Math.imul(counter | 0, 0xc2b2ae35));
  return (h >>> 0) / 4294967296;
}

/** 以 (seed, tick, domain, keys) 为域建一条计数器流：next() 依次取 counter = 0,1,2… */
export function randStream(seed: number, tick: number, domain: string, keys: readonly RandKey[]): RandStream {
  let counter = 0;
  return { next: () => statelessRand(seed, tick, domain, keys, counter++) };
}