/**
 * engine/kernel.ts —— 统一逻辑引擎内核。
 *
 * 它只做五件事（除此之外的一切 —— 抽卡、需求、战斗、建筑 —— 都是玩法模块）：
 *  1. state      —— 纯 JSON 数据（见 state.ts），可快照可续跑
 *  2. entities   —— spawn / despawn / entity / entities(kind)：只认 id / kind 两个字段；
 *                    despawn 摘除实体后逐条调 onDespawn 钩子（玩法在这里清自己的账本，别留僵尸数据）
 *  3. systems    —— 所有逻辑的唯一执行面：注册为系统，按 after 依赖拓扑排序后每 tick 顺序执行
 *  4. commands   —— 玩家 / 系统输入的唯一入口：command(type, args) → 注册的 handler
 *  5. rng        —— 随机：k.rand(domain, ...keys) 无状态计数器式（并行安全）＋ k.rng() 单流 mulberry32（兼容串行）
 * 外加：模块装配（GameplayModule.requires 拓扑）、模块间共享 API（provide / api / tryApi）、日志 log、
 *      跨 shard 消息（send / onMessage，见 cluster.ts）。
 * 插件协作原语（让「玩法是插件、能叠、每个玩法只建在引擎上」—— 玩法之间不互相 import、不硬 requires）：
 *  - onSpawn(kind, fn)：实体生成钩子（与 onDespawn 对称）。别的插件想给某种实体补默认字段，挂这里，不用认识生成它的插件。
 *  - extend(point, item) / extensions(point)：命名扩展点（投稿桶）。提供能力的插件读桶，贡献的插件往桶里放；
 *    先挂后挂都生效（读的时候现取），不需要谁 require 谁。
 *  - onSignal(name, fn) / signal(name, ...args)：命名信号（跨插件动作调用，同步、按注册序执行、返回各自返回值）。
 *  - tryApi(id)：可选 API 查找（不抛错）；插件没挂时消费方自行降级。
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
  ID_STRIDE,
  type Entity,
  type InMessage,
  type KernelState,
  type OutMessage,
} from './state';
import { statelessRand, type RandKey, type RandStream } from './rand';
import {
  PATCH_REMOVE,
  entityRndStream,
  type EntityPatch,
  type EntityTaskFn,
  type EntityView,
  type ParallelExecutor,
} from './parallel';
import { hashValue } from './hash';

export { statelessRand };
export type { RandKey, RandStream };

/** 引擎保留的跨 shard 消息 kind：实体 handoff（data = HandoffPacket）。用户 onMessage 不许占用 */
export const HANDOFF_KIND = '__handoff';

/** 实体 handoff 包：实体本体（保留原 id）+ 各模块 handoffOut 打的包（模块 id → 数据） */
export interface HandoffPacket {
  entity: Entity;
  modules: Record<string, unknown>;
}

/** 系统读写声明：资源名字符串（约定 'entity:<kind>' 表示某类实体，'slice:<key>' 表示模块 slice） */
export interface SystemAccess {
  reads?: readonly string[];
  writes?: readonly string[];
}

/** 系统：逻辑执行的最小单位。update 每 tick 调一次（按 after 拓扑序）。 */
export interface SystemDef {
  id: string;
  /** 必须在这些系统之后执行（依赖边）。首次 tick 才解析 → 可以跨模块按 id 声明。 */
  after?: readonly string[];
  /** 可以是异步（返回 Promise）：用 k.tickAsync(dt) / Cluster.tickAsync(dt) 驱动；同步 k.tick() 遇到异步系统会抛错 */
  update?: (k: Kernel, dt: number) => void | Promise<void>;
  /** 声明本系统读写的资源；只有声明了 access 的系统才允许标 parallel */
  access?: SystemAccess;
  /** true = 可与相邻 parallel 系统并发执行（Promise.all）：要求 access 声明的写集与同批其它系统读写不相交，否则另起一批串行 */
  parallel?: boolean;
}

/** 玩法模块：一切玩法（含抽卡）的挂载单位。 */
export interface GameplayModule {
  id: string;
  requires?: readonly string[];
  /** 只做注册：systems / commands / api / slice。不得依赖 tick 已启动。同一模块对象可挂多个 Kernel（setup 每次重新跑） */
  setup(k: Kernel): void;
  /** 按实体并行任务表（taskId → 纯函数）：供 k.parallelForEach 在本线程或 worker 线程池执行。必须纯：只依赖入参 */
  parallelTasks?: Record<string, EntityTaskFn>;
  /** 实体迁出本 shard 时，把本模块挂在该实体上的状态打包成纯 JSON（undefined = 无状态可带） */
  handoffOut?(k: Kernel, eid: number): unknown;
  /** 实体迁入本 shard（id 不变、已收编）后，按 handoffOut 的包恢复本模块状态 */
  handoffIn?(k: Kernel, eid: number, data: unknown): void;
}

export type CommandHandler = (k: Kernel, args: Record<string, unknown>) => void;

/** 跨 shard 消息处理函数：kind 由 onMessage 注册，msg 带 from（源 shard）/ seq（源发送序号）/ 世代戳 */
export type MessageHandler = (k: Kernel, msg: InMessage) => void;

export interface KernelOptions {
  /** 新世界的种子（与 state 二选一） */
  seed?: number;
  modules?: readonly GameplayModule[];
  /** 读档：直接给一份 KernelState（原样持有，不 clone；要隔离请用 fromSnapshot） */
  state?: KernelState;
  /** 按实体并行的执行器（worker 线程池等）；不传 = k.parallelForEach 在本线程内联串行跑（结果逐位一致） */
  executor?: ParallelExecutor | null;
}

export class Kernel {
  readonly state: KernelState;
  /** id → 实体（state.entities 的索引，随 spawn/despawn 维护；读档构造时重建） */
  private readonly byId = new Map<number, Entity>();
  private readonly systems: SystemDef[] = [];
  private systemOrder: SystemDef[] | null = null;
  private systemBatches: SystemDef[][] | null = null;
  private readonly commands = new Map<string, CommandHandler>();
  private readonly messageHandlers = new Map<string, MessageHandler>();
  private readonly despawnHooks: ((e: Entity) => void)[] = [];
  private readonly spawnHooks = new Map<string, ((e: Entity, k: Kernel) => void)[]>();
  private readonly extensionBuckets = new Map<string, unknown[]>();
  private readonly signalHandlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
  private readonly apis = new Map<string, unknown>();
  private readonly mounted: string[] = [];
  private readonly modulesById = new Map<string, GameplayModule>();
  private readonly parallelTasks = new Map<string, EntityTaskFn>();
  private readonly executor: ParallelExecutor | null;

  private constructor(opts: KernelOptions) {
    this.executor = opts.executor ?? null;
    this.state = opts.state ?? createKernelState(opts.seed ?? 1);
    for (const e of this.state.entities) this.byId.set(e.id, e);
    for (const mod of sortModules(opts.modules ?? [])) {
      mod.setup(this);
      this.mounted.push(mod.id);
      this.modulesById.set(mod.id, mod);
      for (const [taskId, fn] of Object.entries(mod.parallelTasks ?? {})) {
        if (this.parallelTasks.has(taskId)) throw new Error(`并行任务重复：${taskId}`);
        this.parallelTasks.set(taskId, fn);
      }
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

  /** 状态指纹（规范化 JSON → hashValue）：副本对账 / 回放校验用；同 state 必同指纹，与对象 key 插入序无关 */
  stateHash(): string {
    return hashValue(this.state);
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

  /** 可选 API 查找：插件没挂时返回 undefined（插件可叠可缺，消费方自行降级，不抛错） */
  tryApi<T>(id: string): T | undefined {
    return this.apis.get(id) as T | undefined;
  }

  /** 往命名扩展点投稿（数据/回调均可）；提供能力的插件用 extensions() 现取，先挂后挂都生效 */
  extend<T>(point: string, item: T): void {
    let bucket = this.extensionBuckets.get(point);
    if (!bucket) {
      bucket = [];
      this.extensionBuckets.set(point, bucket);
    }
    bucket.push(item);
  }

  /** 取某个扩展点收到的全部投稿（按投稿序；返回只读视图，别改） */
  extensions<T>(point: string): readonly T[] {
    const bucket = this.extensionBuckets.get(point);
    return (bucket ?? []) as readonly T[];
  }

  /** 注册命名信号处理器（同一信号可有多个订阅者，按注册序执行） */
  onSignal(name: string, fn: (...args: unknown[]) => unknown): void {
    const list = this.signalHandlers.get(name);
    if (list) list.push(fn);
    else this.signalHandlers.set(name, [fn]);
  }

  /** 发命名信号：同步依次调用处理器，返回各处理器返回值（没有订阅者 → 空数组，不抛错） */
  signal<T = unknown>(name: string, ...args: unknown[]): T[] {
    const list = this.signalHandlers.get(name);
    if (!list) return [];
    return list.map((fn) => fn(...args) as T);
  }

  // ================= 实体 =================

  /**
   * 生成实体：id 由引擎在本 shard 的 id 段 [idBase, idBase+ID_STRIDE) 内分配（跳过已被 adopt 占用的号；
   * 永远覆盖 fields 里的同名字段），kind 由调用方定。段耗尽 → 响亮抛错。
   */
  spawn(kind: string, fields: Record<string, unknown> = {}): Entity {
    const blockEnd = this.state.idBase + ID_STRIDE;
    let id = this.state.nextId;
    while (this.byId.has(id)) id++;
    if (id >= blockEnd) throw new Error(`shard 实体 id 段耗尽（idBase=${this.state.idBase}）`);
    this.state.nextId = id + 1;
    const entity: Entity = { ...fields, id, kind };
    this.state.entities.push(entity);
    this.byId.set(entity.id, entity);
    const hooks = this.spawnHooks.get(kind);
    if (hooks) for (const h of hooks) h(entity, this);
    return entity;
  }

  /**
   * 注册实体生成钩子（只对 k.spawn 新生成的实体触发；adopt/handoff 迁入不触发——迁入实体已带着字段）。
   * 引擎级生命周期原语：插件按 kind 挂默认字段，不需要 import 生成该实体的插件。
   */
  onSpawn(kind: string, fn: (e: Entity, k: Kernel) => void): void {
    const list = this.spawnHooks.get(kind);
    if (list) list.push(fn);
    else this.spawnHooks.set(kind, [fn]);
  }

  despawn(id: number): boolean {
    const entity = this.byId.get(id);
    if (!entity) return false;
    this.byId.delete(id);
    const i = this.state.entities.indexOf(entity);
    if (i >= 0) this.state.entities.splice(i, 1);
    for (const h of this.despawnHooks) h(entity);
    return true;
  }

  /**
   * 注册实体销毁回调（despawn 把实体从本内核摘掉之后调用，含 parallelForEach 的 $remove 与 handoff 迁出）。
   * 玩法模块用它清理挂在实体 id 上的账本；回调里 k.entity(e.id) 已经取不到实体，e 是摘除前的快照引用。
   */
  onDespawn(fn: (e: Entity) => void): void {
    this.despawnHooks.push(fn);
  }

  entity(id: number): Entity | undefined {
    return this.byId.get(id);
  }

  /** 全部实体（生成序）；带 kind 时按 kind 过滤。返回数组快照的只读视图，别在循环里改它。 */
  entities(kind?: string): readonly Entity[] {
    return kind === undefined ? this.state.entities : this.state.entities.filter((e) => e.kind === kind);
  }

  /**
   * 收编一个带既有 id 的实体（跨 shard handoff 用）：id/kind 校验、id 冲突 → 响亮抛错。
   * 只有 id 落在本 shard 自己的 id 段（[idBase, idBase+ID_STRIDE)）才把 nextId 前移（id + 1）；
   * 别的 shard 迁来的 id 不动本 shard 的分配游标 —— 各 shard 的 id 段互不相交，永不撞号。
   */
  adopt(raw: Entity): Entity {
    if (!raw || typeof raw !== 'object') throw new Error('adopt 需要实体对象');
    const { id, kind, ...fields } = raw;
    if (!Number.isInteger(id) || id <= 0) throw new Error(`adopt 实体 id 非法：${String(id)}`);
    if (typeof kind !== 'string' || kind === '') throw new Error(`adopt 实体 kind 非法：${String(kind)}`);
    if (this.byId.has(id)) throw new Error(`adopt 实体 id 冲突：${id}`);
    const entity: Entity = { ...fields, id, kind };
    this.state.entities.push(entity);
    this.byId.set(id, entity);
    const inOwnBlock = id >= this.state.idBase && id < this.state.idBase + ID_STRIDE;
    if (inOwnBlock && id >= this.state.nextId) this.state.nextId = id + 1;
    return entity;
  }

  /**
   * 实体迁出（handoff 第一步）：逐模块调 handoffOut 打包 → 从本 shard despawn → 返回 HandoffPacket。
   * 实体不存在返回 null。包是纯 JSON（模块状态 + 实体字段），由 Cluster 经 HANDOFF_KIND 消息送到目标 shard。
   */
  exportEntity(eid: number): HandoffPacket | null {
    const e = this.byId.get(eid);
    if (!e) return null;
    const modules: Record<string, unknown> = {};
    for (const m of this.modulesById.values()) {
      if (!m.handoffOut) continue;
      const data = m.handoffOut(this, eid);
      if (data !== undefined) modules[m.id] = data;
    }
    const entity = JSON.parse(JSON.stringify(e)) as Entity;
    this.despawn(eid);
    return { entity, modules };
  }

  /** 实体迁入（handoff 第二步）：adopt（id 不变）+ 逐模块 handoffIn 恢复状态 */
  importEntity(packet: HandoffPacket): Entity {
    const entity = this.adopt(packet.entity);
    for (const [modId, data] of Object.entries(packet.modules ?? {})) {
      const m = this.modulesById.get(modId);
      m?.handoffIn?.(this, entity.id, data);
    }
    return entity;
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
    this.systemBatches = null;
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

  /**
   * 并发批次（供 tickAsync 用）：按执行序把相邻的 parallel 系统合并成一批并发执行（Promise.all）——
   * 前提是 access 声明的写集互不相交、且不读对方写的资源；不满足（或没标 parallel）就另起一批 → 串行。
   * 标了 parallel 却没声明 access → 响亮抛错（声明式并行纪律）。
   * 因为同批系统读写不相交，并发执行与串行执行的结果逐位一致。
   */
  resolveBatches(): SystemDef[][] {
    if (this.systemBatches) return this.systemBatches;
    const order = this.resolveSystems();
    const batches: SystemDef[][] = [];
    let cur: SystemDef[] | null = null;
    for (const sys of order) {
      if (!sys.parallel) {
        cur = null;
        batches.push([sys]);
        continue;
      }
      if (!sys.access) throw new Error(`系统 ${sys.id} 标了 parallel 但没声明 access（reads/writes）`);
      if (cur && cur.every((s) => accessCompatible(s.access!, sys.access!))) {
        cur.push(sys);
      } else {
        cur = [sys];
        batches.push(cur);
      }
    }
    this.systemBatches = batches;
    return batches;
  }

  /** 并发批次里的系统 id（调试 / 测试用） */
  systemBatchIds(): string[][] {
    return this.resolveBatches().map((b) => b.map((s) => s.id));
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
   * 推进一 tick：先 time += dt、tick += 1、消费 inbox（上一 tick 路由来的跨 shard 消息），
   * 再按解析好的系统序执行 update。同步版：所有系统必须同步（返回 Promise → 抛错，请改用 tickAsync）。
   * 引擎自身不执行任何玩法——旧 Sim.step 里那些「系统循环之外的硬编码」在这里没有位置。
   */
  tick(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    this.state.time += dt;
    this.state.tick += 1;
    this.flushInbox();
    for (const sys of this.resolveSystems()) {
      const r = sys.update?.(this, dt);
      if (r && typeof (r as Promise<void>).then === 'function') {
        throw new Error(`系统 ${sys.id} 是异步的（或被标成了 parallel）：请用 tickAsync(dt) 驱动`);
      }
    }
  }

  /**
   * 异步版 tick：按 resolveBatches() 的批次跑系统——单系统批 await，多系统批（parallel + access 互不相交）
   * Promise.all 并发；系统里的 await k.parallelForEach(...) 也会在这里被等完。
   * 除并发批次外，时间 / tick / inbox 语义与同步 tick 完全一致。
   */
  async tickAsync(dt: number): Promise<void> {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    this.state.time += dt;
    this.state.tick += 1;
    this.flushInbox();
    for (const batch of this.resolveBatches()) {
      if (batch.length === 1) {
        await batch[0].update?.(this, dt);
      } else {
        await Promise.all(batch.map((s) => s.update?.(this, dt)));
      }
    }
  }

  /**
   * 按实体并行：对 kind 的每个实体跑已注册的纯函数任务（模块 parallelTasks[taskId]），
   * 只读实体字段拷贝 + 该实体的无状态随机流 randStream(seed, tick, domain, [eid])；
   * 任务返回的 patch 按 eid 升序合并回实体（null = 不改；{ $remove: true } = despawn）。
   * 配了 executor（worker 线程池）→ 发出去多核跑；没配 → 本线程内联串行跑同一任务（两者结果逐位一致）。
   * 只能在系统 update 里用（tickAsync 驱动），返回实际应用了 patch 的实体数。
   */
  async parallelForEach(
    kind: string,
    taskId: string,
    params?: unknown,
    opts: { domain?: string } = {},
  ): Promise<number> {
    const fn = this.parallelTasks.get(taskId);
    if (!this.executor && !fn) throw new Error(`并行任务未注册：${taskId}`);
    const domain = opts.domain ?? taskId;
    const targets = this.state.entities.filter((e) => e.kind === kind).sort((a, b) => a.id - b.id);
    if (targets.length === 0) return 0;
    const seed = this.state.seed;
    const tick = this.state.tick;
    const views = targets.map((e) => JSON.parse(JSON.stringify(e)) as EntityView);
    let patches: (EntityPatch | null)[];
    if (this.executor) {
      patches = await this.executor.run({ taskId, seed, tick, domain, entities: views, params });
      if (!Array.isArray(patches) || patches.length !== targets.length) {
        throw new Error(`并行任务 ${taskId} 返回的结果数不对：期望 ${targets.length}`);
      }
    } else {
      patches = [];
      for (const v of views) patches.push(fn!(v, entityRndStream(seed, tick, domain, v.id as number), params));
    }
    let applied = 0;
    for (let i = 0; i < targets.length; i++) {
      const patch = patches[i];
      if (!patch) continue;
      const cur = this.byId.get(targets[i].id);
      if (!cur) continue;
      if (patch[PATCH_REMOVE] === true) {
        this.despawn(cur.id);
        applied++;
        continue;
      }
      for (const [key, val] of Object.entries(patch)) {
        if (key === 'id' || key === 'kind' || key === PATCH_REMOVE) {
          throw new Error(`并行任务 ${taskId} 不能改实体字段：${key}`);
        }
        cur[key] = val;
      }
      applied++;
    }
    return applied;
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
    if (kind === HANDOFF_KIND) throw new Error(`消息 kind ${HANDOFF_KIND} 是引擎保留的（实体 handoff）`);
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

  /**
   * 消费 state.inbox：HANDOFF_KIND 走内置 importEntity（实体迁入），其余按 onMessage 注册表派发；
   * 无 handler 的 kind 静默忽略（前向兼容：老 shard 不认识新消息）。
   */
  private flushInbox(): void {
    const inbox = this.state.inbox;
    if (inbox.length === 0) return;
    this.state.inbox = [];
    for (const msg of inbox) {
      if (msg.kind === HANDOFF_KIND) {
        this.importEntity(msg.data as HandoffPacket);
        continue;
      }
      const h = this.messageHandlers.get(msg.kind);
      if (h) h(this, msg);
    }
  }
}

/** 两个系统的 access 是否可同批并发：A 的写不与 B 的读/写相交，反之亦然（资源名字符串全等比较） */
function accessCompatible(a: SystemAccess, b: SystemAccess): boolean {
  const aw = new Set(a.writes ?? []);
  const bw = new Set(b.writes ?? []);
  for (const w of aw) {
    if (bw.has(w)) return false;
    if ((b.reads ?? []).includes(w)) return false;
  }
  for (const w of bw) {
    if ((a.reads ?? []).includes(w)) return false;
  }
  return true;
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