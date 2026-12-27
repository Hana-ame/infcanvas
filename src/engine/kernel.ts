/**
 * engine/kernel.ts —— 统一逻辑引擎内核。
 *
 * 它只做五件事（除此之外的一切 —— 抽卡、需求、战斗、建筑 —— 都是玩法模块）：
 *  1. state      —— 纯 JSON 数据（见 state.ts），可快照可续跑
 *  2. entities   —— spawn / despawn / entity / entities(kind)：只认 id / kind 两个字段
 *  3. systems    —— 所有逻辑的唯一执行面：注册为系统，按 after 依赖拓扑排序后每 tick 顺序执行
 *  4. commands   —— 玩家 / 系统输入的唯一入口：command(type, args) → 注册的 handler
 *  5. rng        —— 随机：k.rand(domain, ...keys) 无状态计数器式（并行安全）＋ k.rng() 单流 mulberry32（兼容串行）
 * 外加：模块装配（GameplayModule.requires 拓扑）、模块间共享 API（provide / api）、日志 log、
 *      跨 shard 消息（send / onMessage，见 cluster.ts）。
 *
 * 「统一」的三条硬纪律（对照旧引擎的三处分裂）：
 *  - tick 里严禁硬编码任何玩法。旧 Sim.step 在系统循环外硬编码 tickPawnBookkeeping +
 *    tickWorldHooks（风化/蔓延/屠宰搬运/蓝图施工/搜刮）→ 新引擎里它们必须各自是系统。
 *  - 引擎目录（src/engine/**）不得 import 任何玩法（src/gameplays/**）；玩法只 import 引擎。
 *    边界由 src/__tests__/engine-core.test.ts 的 import 扫描钉住。
 *  - 同一份 state + 同一串 (tick dt / command) ⇒ 同一条历史：时间只许走 k.state.time（由 tick 推进）；
 *    单 shard 串行代码可用 k.rng()，任何按实体/分片并行的代码必须用 k.rand()（与调用顺序无关）。
 *    确定性/快照续跑也有测试。
 *
 * 分布式 + 多核（详见 docs/REWRITE_ENGINE.md §6）：
 *  - 一个 Kernel = 一个 shard 的确定性状态机；多核 = 多个 shard 各跑一个 Kernel（worker_threads / Web Worker，
 *    零共享内存），世界按 chunk 聚合切 shard。
 *  - 跨 shard 只能发消息：k.send(to, kind, data) → state.outbox；Cluster 在 tick 边界路由，
 *    下一 tick 开头灌进目标 state.inbox，由 onMessage(kind) 的 handler 处理（按 (from, seq) 排序）。
 *  - shard 内需要按实体并行时：只读快照 + k.rand(domain, eid, ...) + 按 eid 排序合并结果。
 */

import {
  createKernelState,
  type Entity,
  type InMessage,
  type KernelState,
  type OutMessage,
} from './state';

/** 系统：逻辑执行的最小单位。update 每 tick 调一次（按 after 拓扑序）。 */
export interface SystemDef {
  id: string;
  /** 必须在这些系统之后执行（依赖边）。首次 tick 才解析 → 可以跨模块按 id 声明。 */
  after?: readonly string[];
  update?: (k: Kernel, dt: number) => void;
}

/** 玩法模块：一切玩法（含抽卡）的挂载单位。 */
export interface GameplayModule {
  id: string;
  requires?: readonly string[];
  /** 只做注册：systems / commands / api / slice。不得依赖 tick 已启动。同一模块对象可挂多个 Kernel（setup 每次重新跑） */
  setup(k: Kernel): void;
}

export type CommandHandler = (k: Kernel, args: Record<string, unknown>) => void;

/** 跨 shard 消息处理函数：kind 由 onMessage 注册，msg 带 from（源 shard）/ seq（源发送序号） */
export type MessageHandler = (k: Kernel, msg: InMessage) => void;

/** 无状态随机的 key：字符串或整数（整数按 32 位位模式混入，字符串按 FNV-1a） */
export type RandKey = string | number;

/** 随机流：同一 (domain, keys) 下 counter 依次 +1，只在当 tick 有效（tick 变了 = 新流） */
export interface RandStream {
  next(): number;
}

export interface KernelOptions {
  /** 新世界的种子（与 state 二选一） */
  seed?: number;
  modules?: readonly GameplayModule[];
  /** 读档：直接给一份 KernelState（原样持有，不 clone；要隔离请用 fromSnapshot） */
  state?: KernelState;
}

export class Kernel {
  readonly state: KernelState;
  /** id → 实体（state.entities 的索引，随 spawn/despawn 维护；读档构造时重建） */
  private readonly byId = new Map<number, Entity>();
  private readonly systems: SystemDef[] = [];
  private systemOrder: SystemDef[] | null = null;
  private readonly commands = new Map<string, CommandHandler>();
  private readonly messageHandlers = new Map<string, MessageHandler>();
  private readonly apis = new Map<string, unknown>();
  private readonly mounted: string[] = [];

  private constructor(opts: KernelOptions) {
    this.state = opts.state ?? createKernelState(opts.seed ?? 1);
    for (const e of this.state.entities) this.byId.set(e.id, e);
    for (const mod of sortModules(opts.modules ?? [])) {
      mod.setup(this);
      this.mounted.push(mod.id);
    }
  }

  static create(opts: KernelOptions = {}): Kernel {
    return new Kernel(opts);
  }

  /** 读档：深拷贝快照（防两个 Kernel 共享引用）后重新跑模块 setup 注册代码 */
  static fromSnapshot(snapshot: KernelState, modules: readonly GameplayModule[]): Kernel {
    const copy = JSON.parse(JSON.stringify(snapshot)) as KernelState;
    return new Kernel({ state: copy, modules });
  }

  /** 存档：JSON 往返（顺带证明 state 里没有函数/Map 之类不可序列化的东西） */
  snapshot(): KernelState {
    return JSON.parse(JSON.stringify(this.state)) as KernelState;
  }

  // ================= 模块与模块间 API =================

  hasModule(id: string): boolean {
    return this.mounted.includes(id);
  }

  moduleIds(): readonly string[] {
    return this.mounted;
  }

  /** 提供模块间共享 API（收口面）；其它模块用 k.api<T>('id') 取。重复提供 = 响亮抛错 */
  provide<T>(id: string, api: T): void {
    if (this.apis.has(id)) throw new Error(`api 重复提供：${id}`);
    this.apis.set(id, api);
  }

  api<T>(id: string): T {
    if (!this.apis.has(id)) throw new Error(`api 未提供：${id}（模块依赖是否写进了 requires？）`);
    return this.apis.get(id) as T;
  }

  // ================= 实体 =================

  /** 生成实体：id 由引擎分配（永远覆盖 fields 里的同名字段），kind 由调用方定 */
  spawn(kind: string, fields: Record<string, unknown> = {}): Entity {
    const entity: Entity = { ...fields, id: this.state.nextId++, kind };
    this.state.entities.push(entity);
    this.byId.set(entity.id, entity);
    return entity;
  }

  despawn(id: number): boolean {
    const entity = this.byId.get(id);
    if (!entity) return false;
    this.byId.delete(id);
    const i = this.state.entities.indexOf(entity);
    if (i >= 0) this.state.entities.splice(i, 1);
    return true;
  }

  entity(id: number): Entity | undefined {
    return this.byId.get(id);
  }

  /** 全部实体（生成序）；带 kind 时按 kind 过滤。返回数组快照的只读视图，别在循环里改它。 */
  entities(kind?: string): readonly Entity[] {
    return kind === undefined ? this.state.entities : this.state.entities.filter((e) => e.kind === kind);
  }

  // ================= 模块持久状态岛 =================

  /** 取模块自己的 slice；不存在就用 init 建一份并写进 state.slices。state 随 snapshot 一起走。 */
  slice<T>(key: string, init: () => T): T {
    if (!(key in this.state.slices)) this.state.slices[key] = init();
    return this.state.slices[key] as T;
  }

  // ================= 系统管线 =================

  addSystem(def: SystemDef): void {
    if (this.systems.some((s) => s.id === def.id)) throw new Error(`系统已存在：${def.id}`);
    this.systems.push(def);
    this.systemOrder = null; // 重新解析
  }

  /** 系统 id（注册序，调试用） */
  systemIds(): string[] {
    return this.systems.map((s) => s.id);
  }

  /**
   * 解析执行序：after 拓扑 + 注册序破同层（Kahn，每次取注册序最小的零入度点 → 稳定）。
   * 首次 tick 才解析：这样后挂的模块也可以 after 先挂模块的系统。
   */
  private resolveSystems(): SystemDef[] {
    if (this.systemOrder) return this.systemOrder;
    const n = this.systems.length;
    const index = new Map<string, number>();
    for (let i = 0; i < n; i++) index.set(this.systems[i].id, i);

    const indeg = new Array<number>(n).fill(0);
    const dependents: number[][] = Array.from({ length: n }, () => []);
    for (let i = 0; i < n; i++) {
      const after = new Set(this.systems[i].after ?? []);
      for (const dep of after) {
        const j = index.get(dep);
        if (j === undefined) throw new Error(`系统 ${this.systems[i].id} 的 after 引用了不存在的系统：${dep}`);
        if (j === i) throw new Error(`系统 ${this.systems[i].id} 的 after 引用了自己`);
        indeg[i]++;
        dependents[j].push(i);
      }
    }

    const done = new Array<boolean>(n).fill(false);
    const out: SystemDef[] = [];
    for (let step = 0; step < n; step++) {
      let pick = -1;
      for (let i = 0; i < n; i++) {
        if (!done[i] && indeg[i] === 0) {
          pick = i;
          break;
        }
      }
      if (pick === -1) {
        const cyclic = this.systems
          .filter((_, i) => !done[i])
          .map((s) => s.id)
          .join(', ');
        throw new Error(`系统依赖成环：${cyclic}`);
      }
      done[pick] = true;
      out.push(this.systems[pick]);
      for (const d of dependents[pick]) indeg[d]--;
    }
    this.systemOrder = out;
    return out;
  }

  // ================= 命令 =================

  onCommand(type: string, handler: CommandHandler): void {
    if (this.commands.has(type)) throw new Error(`命令已存在：${type}`);
    this.commands.set(type, handler);
  }

  command(type: string, args: Record<string, unknown> = {}): void {
    const handler = this.commands.get(type);
    if (!handler) throw new Error(`未知命令：${type}`);
    handler(this, args);
  }

  // ================= 时钟 / 随机 / 日志 / 跨 shard 消息 =================

  /**
   * 推进一 tick：先 time += dt、tick += 1、清空 inbox（消费上一 tick 路由来的跨 shard 消息），
   * 再按解析好的系统序执行 update。
   * 引擎自身不执行任何玩法——旧 Sim.step 里那些「系统循环之外的硬编码」在这里没有位置。
   */
  tick(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    this.state.time += dt;
    this.state.tick += 1;
    this.flushInbox();
    for (const sys of this.resolveSystems()) sys.update?.(this, dt);
  }

  /** 推进 seconds 秒（步数 = floor(seconds / dt)，步长 dt） */
  run(seconds: number, dt = 1): void {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`run dt 必须是正的有限数：${dt}`);
    const steps = Math.floor(seconds / dt + 1e-9);
    for (let i = 0; i < steps; i++) this.tick(dt);
  }

  /**
   * 单 shard 串行随机源：mulberry32（与 src/sim/rng.ts 同一算法），内态直接读写 state.rng。
   * 旧代码把 rng 放在闭包里再手写 getState/setState 同步进存档；这里内态本来就是 state 的一部分，
   * snapshot/fromSnapshot 自动带上，不会出现「忘了同步 rng」的存档分叉。
   * 注意：它是有游标的单流，结果依赖调用顺序 → 只有「该 shard 内严格串行」的代码能用；
   * 按实体并行 / 跨 shard 迁移 / 想顺序无关的代码，改用无状态的 k.rand()。
   */
  rng(): number {
    const a = (this.state.rng + 0x6d2b79f5) | 0;
    this.state.rng = a >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /**
   * 无状态计数器式随机：值只由 (seed, tick, domain, keys…) 哈希决定，与调用顺序无关。
   * 这是「多核协同」的随机原语：并行执行先后、shard 拆分方式、实体迁移都不改结果。
   * 同一 tick 内要连续抽多个数：传不同 key（如实体 id / 序号），或用 randStream()。
   */
  rand(domain: string, ...keys: RandKey[]): number {
    return statelessRand(this.state.seed, this.state.tick, domain, keys, 0);
  }

  /** rand 的流版本：同一 (domain, keys) 下依次取 counter = 0,1,2…；只在当前 tick 有效 */
  randStream(domain: string, ...keys: RandKey[]): RandStream {
    const seed = this.state.seed;
    const tick = this.state.tick;
    let counter = 0;
    return { next: () => statelessRand(seed, tick, domain, keys, counter++) };
  }

  log(text: string): void {
    this.state.log.push({ time: this.state.time, text });
  }

  /**
   * 注册跨 shard 消息 handler：kind 唯一；重复注册响亮抛错（拼写错 kind 不会静默）。
   * handler 在 Kernel.tick 开头（time/tick 推进之后、系统之前）按 inbox 顺序被调用。
   */
  onMessage(kind: string, handler: MessageHandler): void {
    if (this.messageHandlers.has(kind)) throw new Error(`消息处理已存在：${kind}`);
    this.messageHandlers.set(kind, handler);
  }

  /**
   * 发一条跨 shard 消息：写 state.outbox，由 Cluster 在 tick 边界路由（dueTick = 下一 tick）。
   * 同一 shard 连续发的消息带单调 seq；接收方按 (from, seq) 顺序看到它们。
   */
  send(to: string, kind: string, data: unknown = null): void {
    const msg: OutMessage = { to, kind, data, seq: this.state.outSeq++ };
    this.state.outbox.push(msg);
  }

  /** 消费 state.inbox：无 handler 的 kind 静默忽略（前向兼容：老 shard 不认识新消息） */
  private flushInbox(): void {
    const inbox = this.state.inbox;
    if (inbox.length === 0) return;
    this.state.inbox = [];
    for (const msg of inbox) {
      const h = this.messageHandlers.get(msg.kind);
      if (h) h(this, msg);
    }
  }
}

/** 32 位 finalizer（murmur3 风格）：纯整数位运算 → 跨 JS 引擎逐位一致 */
function mix32(x: number): number {
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

/** 字符串 → 32 位（FNV-1a） */
function hashStr(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * 无状态随机核心：hash(seed, tick, domain, keys…, counter) → [0, 1)。
 * 全用整数位运算（不依赖 Math.sin / 平台浮点）→ 跨机器、跨 JS 引擎逐位一致，可重放。
 * 独立导出以便单测与集群外工具（回放校验、分片模拟器）直接调用。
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

/**
 * 模块装配序：requires 的 Kahn 拓扑，同层保持输入顺序（稳定）。
 * 与旧 mods/pack.ts 的 topoSort 同款语义（缺依赖/重复/成环 → 装配期响亮抛错），
 * 独立实现是因为新引擎不 import 旧 mods/**。
 */
function sortModules(list: readonly GameplayModule[]): GameplayModule[] {
  const byId = new Map<string, GameplayModule>();
  for (const m of list) {
    if (byId.has(m.id)) throw new Error(`模块重复：${m.id}`);
    byId.set(m.id, m);
  }
  const indeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const m of list) {
    const reqs = [...new Set(m.requires ?? [])];
    indeg.set(m.id, reqs.length);
    for (const r of reqs) {
      if (!byId.has(r)) throw new Error(`模块 ${m.id} 依赖的 ${r} 不在模块清单中`);
      const arr = dependents.get(r);
      if (arr) arr.push(m.id);
      else dependents.set(r, [m.id]);
    }
  }
  const queue: string[] = [];
  for (const m of list) if ((indeg.get(m.id) ?? 0) === 0) queue.push(m.id);
  const out: GameplayModule[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    out.push(byId.get(id)!);
    for (const next of dependents.get(id) ?? []) {
      const left = (indeg.get(next) ?? 0) - 1;
      indeg.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  if (out.length !== list.length) {
    const cyclic = list.filter((m) => !out.includes(m)).map((m) => m.id);
    throw new Error(`模块依赖成环：${cyclic.join(', ')}`);
  }
  return out;
}