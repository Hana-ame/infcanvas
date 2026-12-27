/**
 * engine/cluster.ts —— 多 shard 协同的最小 Cluster（进程内 harness；同一套语义可换传输走真分布式）。
 *
 * 模型：
 *  - 一个 shard = 一个独立的 Kernel（自己的 state / seed / rng / tick），shard 之间零共享内存。
 *  - 跨 shard 只能发消息：Kernel.send(to, kind, data) → 源 state.outbox；由 Cluster 在 tick 边界路由，
 *    下一 tick 开头灌进目标 state.inbox（比 tick 边界 = barrier）。
 *  - 一个 Cluster = 全局公共 tick（从 0 起）：把「多核并行」限制在「同一 tick 内各 shard 各跑各的」，
 *    tick 之间靠消息/命令这两个确定性的同步点衔接 → 并行执行顺序不影响结果。
 *
 * 一次 Cluster.tick(dt) 的管线（barrier 语义）：
 *   1. 灌 inbox：上个 tick 路由好的 pending 消息进目标 kernel.state.inbox（已按 (from, seq) 排序）
 *   2. 应用命令：本 tick (T) 的命令按 seq 全序应用；target='*' 广播到所有 shard
 *   3. 各 shard 独立 kernel.tick(dt)：shard 内仍走 Kernel 的串行 after 拓扑（本轮不拆 shard 内并行）
 *   4. 路由 outbox：收各 shard 的 outbox → 进目标 shard 的 pending（dueTick = T+1），
 *      每个目标 inbox 按 (from, seq) 排序；发给未知 shard → 响亮抛错
 *   5. cluster tick += 1（barrier：全部 shard 都到这才能进下一 tick）
 *
 * 确定性不变量（src/__tests__/engine-cluster.test.ts 钉住）：
 *  - shard 的创建顺序 / 执行顺序不影响结果（shard 间只靠排好序的消息通信）
 *  - 命令按 (tick, seq) 全序应用 → 命令日志是唯一权威输入
 *  - 同 seed + 同命令日志 ⇒ 同终态；snapshot/fromSnapshot 可续跑（pending 在途消息也进快照）
 *
 * 之后的真多核/分布式（不在本文件，见 docs/REWRITE_ENGINE.md §6）：
 *  - 把每个 shard 的 Kernel 搬进 worker_threads / Web Worker：本文件的「循环 shardIds」换成 postMessage + barrier；
 *  - 把 Cluster.tick 的 1/2/4 步搬到服务端 Sequencer（定序广播命令 + 路由消息），shard 可搬机器（snapshot + epoch）。
 */
import { Kernel, type GameplayModule } from './kernel';
import type { InMessage, KernelState } from './state';

export interface ShardSpec {
  id: string;
  /** shard 子种子；缺省 = deriveShardSeed(cluster seed, id)（与 shard 传入顺序无关） */
  seed?: number;
  modules: readonly GameplayModule[];
}

export interface ClusterOptions {
  seed: number;
  shards: readonly ShardSpec[];
}

/** 命令日志条目：tick 定序 + seq 全序 = 可重放 / 可联机广播 / 可审计的唯一输入 */
export interface TickCommand {
  tick: number;
  /** 同一 (tick) 内的全序序号：小者先应用 */
  seq: number;
  /** 目标 shard id；'*' = 广播给所有 shard */
  target: string;
  type: string;
  args?: Record<string, unknown>;
}

/** 全量快照（纯 JSON）：各 shard 的 KernelState + 在途 pending 消息 + 已应用命令日志 */
export interface ClusterSnapshot {
  seed: number;
  tick: number;
  shards: Record<string, KernelState>;
  pending: Record<string, InMessage[]>;
  commandLog: TickCommand[];
}

/** shard 子种子：hash(cluster seed, shard id) —— 与 shard 创建顺序无关 */
export function deriveShardSeed(seed: number, shardId: string): number {
  let h = 0x811c9dc5 ^ (seed >>> 0);
  for (let i = 0; i < shardId.length; i++) h = Math.imul(h ^ shardId.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  return (h ^ (h >>> 15)) >>> 0;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function compareInbox(a: InMessage, b: InMessage): number {
  if (a.from !== b.from) return a.from < b.from ? -1 : 1;
  return a.seq - b.seq;
}

export class Cluster {
  readonly seed: number;
  /** 全部 shard id（按 id 字典序固定：与 shards 传入顺序无关） */
  readonly shardIds: readonly string[];
  private readonly kernels = new Map<string, Kernel>();
  /** 已路由、待下个 tick 起点灌进 inbox（每个 shard 的数组按 (from, seq) 排好序） */
  private readonly pending = new Map<string, InMessage[]>();
  /** 未到 tick 的命令（按 (tick, seq) 排序） */
  private readonly queue: TickCommand[] = [];
  /** 已应用命令日志（append-only） */
  private readonly commandLog: TickCommand[] = [];
  private _tick = 0;

  private constructor(opts: ClusterOptions) {
    this.seed = opts.seed >>> 0;
    const ids = opts.shards.map((s) => s.id);
    if (new Set(ids).size !== ids.length) throw new Error(`shard id 重复：${ids.join(', ')}`);
    this.shardIds = [...ids].sort();
    for (const spec of opts.shards) {
      const seed = spec.seed ?? deriveShardSeed(this.seed, spec.id);
      this.kernels.set(spec.id, Kernel.create({ seed, modules: spec.modules }));
      this.pending.set(spec.id, []);
    }
  }

  static create(opts: ClusterOptions): Cluster {
    return new Cluster(opts);
  }

  /** 从快照恢复：重放模块 setup 到旧 state 上，pending 在途消息与命令日志一并恢复 */
  static fromSnapshot(snap: ClusterSnapshot, specs: readonly ShardSpec[]): Cluster {
    const c = new Cluster({ seed: snap.seed, shards: specs });
    for (const id of c.shardIds) {
      const spec = specs.find((s) => s.id === id)!;
      const st = clone(snap.shards[id]);
      if (!st) throw new Error(`快照缺少 shard ${id} 的状态`);
      c.kernels.set(id, Kernel.create({ state: st, modules: spec.modules }));
      c.pending.set(id, clone(snap.pending[id] ?? []));
    }
    c._tick = snap.tick;
    c.commandLog.push(...clone(snap.commandLog));
    return c;
  }

  /** 当前公共 tick（下一次 Cluster.tick 处理的就是这个 tick 的命令） */
  get currentTick(): number {
    return this._tick;
  }

  kernel(id: string): Kernel {
    const k = this.kernels.get(id);
    if (!k) throw new Error(`未知 shard：${id}`);
    return k;
  }

  /**
   * 提交命令：必须 tick >= 当前 tick。同一 tick 内按 seq 全序应用（seq 可重复提交后补，会重排）。
   */
  submit(cmd: TickCommand): void {
    if (!Number.isInteger(cmd.tick) || cmd.tick < this._tick) {
      throw new Error(`命令 tick 非法：${cmd.tick}（当前 ${this._tick}）`);
    }
    if (!Number.isInteger(cmd.seq)) throw new Error(`命令 seq 必须是整数：${cmd.seq}`);
    this.queue.push(cmd);
    this.queue.sort((a, b) => a.tick - b.tick || a.seq - b.seq);
  }

  /** 推进一个全局 tick（barrier）：见文件头 5 步管线 */
  tick(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    const T = this._tick;

    // 1) 上个 tick 路由来的消息灌进 inbox
    for (const id of this.shardIds) {
      const k = this.kernels.get(id)!;
      const inbox = this.pending.get(id)!;
      if (inbox.length > 0) {
        k.state.inbox.push(...inbox);
        this.pending.set(id, []);
      }
    }

    // 2) 本 tick 命令按 seq 全序应用（commands[0] 永远是最早的未应用命令）
    while (this.queue.length > 0 && this.queue[0].tick <= T) {
      const cmd = this.queue.shift()!;
      if (cmd.tick < T) throw new Error(`命令 tick ${cmd.tick} 已过期（当前 ${T}）`);
      if (cmd.target === '*') {
        for (const id of this.shardIds) this.kernels.get(id)!.command(cmd.type, cmd.args ?? {});
      } else {
        this.kernel(cmd.target).command(cmd.type, cmd.args ?? {});
      }
      this.commandLog.push(cmd);
    }

    // 3) 各 shard 独立推进（执行顺序任意：这是「多核并行」的落点）
    for (const id of this.shardIds) this.kernels.get(id)!.tick(dt);

    // 4) 收 outbox → 路由到目标 pending（dueTick = T+1），目标 inbox 按 (from, seq) 排序
    for (const id of this.shardIds) {
      const k = this.kernels.get(id)!;
      if (k.state.outbox.length === 0) continue;
      const out = k.state.outbox;
      k.state.outbox = [];
      for (const m of out) {
        const target = this.pending.get(m.to);
        if (!target) throw new Error(`shard ${id} 发给未知 shard：${m.to}`);
        target.push({ from: id, kind: m.kind, data: m.data, seq: m.seq });
      }
    }
    for (const id of this.shardIds) {
      const arr = this.pending.get(id)!;
      if (arr.length > 1) arr.sort(compareInbox);
    }

    // 5) barrier：全体 shard 都完成本 tick 才进入下一 tick
    this._tick = T + 1;
  }

  snapshot(): ClusterSnapshot {
    const shards: Record<string, KernelState> = {};
    const pending: Record<string, InMessage[]> = {};
    for (const id of this.shardIds) {
      shards[id] = this.kernels.get(id)!.snapshot();
      pending[id] = clone(this.pending.get(id)!);
    }
    return { seed: this.seed, tick: this._tick, shards, pending, commandLog: clone(this.commandLog) };
  }
}