/**
 * engine/cluster.ts —— 多 shard 协同的最小 Cluster（进程内 harness；同一套语义可换传输走真分布式）。
 *
 * 模型：
 *  - 一个 shard = 一个独立的 Kernel（自己的 state / seed / rng / tick / epoch），shard 之间零共享内存。
 *  - 跨 shard 只能发消息：Kernel.send(to, kind, data) → 源 state.outbox；由 Cluster 在 tick 边界路由，
 *    下一 tick 开头灌进目标 state.inbox（tick 边界 = barrier）。
 *  - 一个 Cluster = 全局公共 tick（从 0 起）：把「多核并行」限制在「同一 tick 内各 shard 各跑各的」，
 *    tick 之间靠消息/命令这两个确定性的同步点衔接 → 并行执行顺序不影响结果。
 *
 * 一次 Cluster.tick(dt) 的管线（barrier 语义）：
 *   1. 灌 inbox：上个 tick 路由好的 pending 消息进目标 kernel.state.inbox（已按 (from, seq) 排序）；
 *      带旧世代 toEpoch 的消息被 epoch 围栏丢弃（droppedStaleCount 计数）
 *   2. 应用命令：本 tick (T) 的命令按 seq 全序应用；target='*' 广播到所有 shard
 *   3. 各 shard 独立 kernel.tick(dt)（异步版 tickAsync 用 kernel.tickAsync：支持 shard 内按实体并行）
 *   4. 路由 outbox：收各 shard 的 outbox → 盖 fromEpoch / toEpoch 章 → 进目标 shard 的 pending（dueTick = T+1），
 *      每个目标 inbox 按 (from, seq) 排序；发给未知 shard → 响亮抛错
 *   5. cluster tick += 1（barrier：全部 shard 都到这才能进下一 tick）
 *
 * 附加能力：
 *  - 对账：Kernel.stateHash() / Cluster.hashes() / Cluster.stateHash() / compareHashes(本地, 远端)
 *  - 实体 handoff：Cluster.handoff(from, to, eid)（保留 id；模块用 handoffOut / handoffIn 带状态）
 *  - 世代围栏：Cluster.resetShard(id) 把 shard 状态世代 +1，旧世代发给它的在途消息全部作废
 *  - 续跑：snapshot() / fromSnapshot()（pending 在途消息、命令日志一并进快照）
 *
 * 确定性不变量（src/__tests__/engine-cluster.test.ts 钉住）：
 *  - shard 的创建顺序 / 执行顺序不影响结果（shard 间只靠排好序的消息通信）
 *  - 命令按 (tick, seq) 全序应用 → 命令日志是唯一权威输入
 *  - 同 seed + 同命令日志 ⇒ 同终态；snapshot/fromSnapshot 可续跑
 */
import { HANDOFF_KIND, Kernel, type GameplayModule } from './kernel';
import { createKernelState, ID_STRIDE, type InMessage, type KernelState } from './state';
import { hashValue } from './hash';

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

/** 引擎保留命令：实体跨 shard 迁移（handoff）在 tick 管线 phase 0 确定性执行，会进 commandLog 并随 SequencerFrame 广播 */
export const HANDOFF_COMMAND = '$handoff';

/** 保留命令使用的内部 seq 起点（保证同 tick 内排在用户命令之前；按调用顺序递增） */
export const HANDOFF_SEQ_BASE = -1_000_000_000;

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
  /** 命令日志已压缩：commandLog 只保留 tick >= baseTick 的命令；缺省 0 = 未压缩（完整历史） */
  baseTick?: number;
  /** 下一 handoff 保留序号（commandLog 被截断后仍能保持单调；缺省按 commandLog 推算） */
  nextHandoffSeq?: number;
}

/** 对账指纹：tick + 各 shard 的 stateHash + 在途 pending 的哈希（可发网络上比较，不必传全量 state） */
export interface ClusterHashes {
  tick: number;
  shards: Record<string, string>;
  pending: string;
}

/** 对账结果：ok = 逐项一致；diffs = 不一致的项（人读字符串） */
export interface ClusterReconcile {
  ok: boolean;
  diffs: string[];
}

/** 比较两份 ClusterHashes：不一致项逐条列出（'tick' / 'shard <id>' / 'pending'） */
export function compareHashes(local: ClusterHashes, remote: ClusterHashes): ClusterReconcile {
  const diffs: string[] = [];
  if (local.tick !== remote.tick) diffs.push(`tick: ${local.tick} ≠ ${remote.tick}`);
  const ids = [...new Set([...Object.keys(local.shards), ...Object.keys(remote.shards)])].sort();
  for (const id of ids) {
    if (local.shards[id] !== remote.shards[id]) {
      diffs.push(`shard ${id}: ${local.shards[id] ?? '∅'} ≠ ${remote.shards[id] ?? '∅'}`);
    }
  }
  if (local.pending !== remote.pending) diffs.push(`pending: ${local.pending} ≠ ${remote.pending}`);
  return { ok: diffs.length === 0, diffs };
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

/**
 * 给 shard 分配互不相交的实体 id 段：rank = shardIds（字典序）里的序号 → idBase = 1 + rank × ID_STRIDE。
 * 同一 Cluster 里任意两个 shard 的实体 id 全局唯一 → handoff 保留 id 不撞号。
 */
function applyIdBlock(k: Kernel, rank: number): void {
  const base = 1 + rank * ID_STRIDE;
  k.state.idBase = base;
  k.state.nextId = base;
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
  private readonly specs = new Map<string, ShardSpec>();
  /** 已路由、待下个 tick 起点灌进 inbox（每个 shard 的数组按 (from, seq) 排好序） */
  private readonly pending = new Map<string, InMessage[]>();
  /** 未到 tick 的命令（按 (tick, seq) 排序） */
  private readonly queue: TickCommand[] = [];
  /** 已应用命令日志（append-only） */
  private readonly commandLog: TickCommand[] = [];
  private _tick = 0;
  private _droppedStale = 0;
  private nextHandoffSeq = HANDOFF_SEQ_BASE;
  /** commandLog 已压缩掉的 tick 下界：日志只保留 tick >= baseTick 的命令（0 = 未压缩） */
  private baseTick = 0;

  private constructor(opts: ClusterOptions) {
    this.seed = opts.seed >>> 0;
    const ids = opts.shards.map((s) => s.id);
    if (new Set(ids).size !== ids.length) throw new Error(`shard id 重复：${ids.join(', ')}`);
    this.shardIds = [...ids].sort();
    for (const spec of opts.shards) {
      const seed = spec.seed ?? deriveShardSeed(this.seed, spec.id);
      const k = Kernel.create({ seed, modules: spec.modules });
      applyIdBlock(k, this.shardIds.indexOf(spec.id));
      this.kernels.set(spec.id, k);
      this.pending.set(spec.id, []);
      this.specs.set(spec.id, spec);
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
    c.baseTick = snap.baseTick ?? 0;
    c.commandLog.push(...clone(snap.commandLog));
    c.nextHandoffSeq = Math.max(HANDOFF_SEQ_BASE, snap.nextHandoffSeq ?? HANDOFF_SEQ_BASE);
    for (const cmd of c.commandLog) {
      if (cmd.type === HANDOFF_COMMAND) c.nextHandoffSeq = Math.max(c.nextHandoffSeq, cmd.seq + 1);
    }
    return c;
  }

  /**
   * 原地从快照恢复（Sequencer.restore 用）：重建各 shard Kernel，恢复 pending / commandLog / tick / handoff 序号，
   * 清空待跑命令队列。失败（seed 不匹配 / 缺 shard 状态）不修改任何现有状态。
   */
  restore(snap: ClusterSnapshot): void {
    if ((snap.seed >>> 0) !== this.seed) throw new Error(`快照 seed 不匹配：${snap.seed} ≠ ${this.seed}`);
    const nextKernels = new Map<string, Kernel>();
    for (const id of this.shardIds) {
      const state = snap.shards[id];
      if (!state) throw new Error(`快照缺少 shard ${id} 的状态`);
      nextKernels.set(id, Kernel.create({ state: clone(state), modules: this.specs.get(id)!.modules }));
    }
    for (const id of this.shardIds) {
      this.kernels.set(id, nextKernels.get(id)!);
      this.pending.set(id, clone(snap.pending[id] ?? []));
    }
    this.commandLog.length = 0;
    this.commandLog.push(...clone(snap.commandLog));
    this.queue.length = 0;
    this._tick = snap.tick;
    this.baseTick = snap.baseTick ?? 0;
    this.nextHandoffSeq = Math.max(HANDOFF_SEQ_BASE, snap.nextHandoffSeq ?? HANDOFF_SEQ_BASE);
    for (const cmd of this.commandLog) {
      if (cmd.type === HANDOFF_COMMAND) this.nextHandoffSeq = Math.max(this.nextHandoffSeq, cmd.seq + 1);
    }
  }

  /** 当前公共 tick（下一次 Cluster.tick 处理的就是这个 tick 的命令） */
  get currentTick(): number {
    return this._tick;
  }

  /** 已应用命令日志（只读视图；默认 append-only 完整历史，可拿去另起一个 Cluster 重放；调用 compactCommandLog 后只保留最近若干 tick） */
  appliedCommands(): readonly TickCommand[] {
    return this.commandLog;
  }

  /**
   * 压缩命令日志：只保留 tick >= currentTick - keepLastTicks 的命令（keepLastTicks=0 只留当前 tick 尚未应用/未广播的 tail）。
   * 快照已包含各 shard 完整状态，旧命令不再需要随快照携带；返回移除条数与新的 baseTick。
   * 被截断的历史不能靠 commandLog 从 seed 重放，只能从快照续跑（snapshot.baseTick 标明日志起点）。
   */
  compactCommandLog(keepLastTicks: number): { removed: number; baseTick: number } {
    if (!Number.isInteger(keepLastTicks) || keepLastTicks < 0) {
      throw new Error(`keepLastTicks 必须是非负整数：${String(keepLastTicks)}`);
    }
    const cutoff = Math.max(0, this._tick - keepLastTicks);
    let removed = 0;
    while (removed < this.commandLog.length && this.commandLog[removed].tick < cutoff) removed++;
    if (removed > 0) this.commandLog.splice(0, removed);
    if (cutoff > this.baseTick) this.baseTick = cutoff;
    return { removed, baseTick: this.baseTick };
  }

  /** 被 epoch 围栏丢弃的过期消息条数（resetShard 作废的 + 投递时世代不匹配的） */
  get droppedStaleCount(): number {
    return this._droppedStale;
  }

  kernel(id: string): Kernel {
    const k = this.kernels.get(id);
    if (!k) throw new Error(`未知 shard：${id}`);
    return k;
  }

  /** 有没有这个 shard（不抛错的探针；Sequencer 校验命令 target 用） */
  hasShard(id: string): boolean {
    return this.kernels.has(id);
  }

  /** shard 当前状态世代（= kernel.state.epoch） */
  epochOf(id: string): number {
    return this.kernel(id).state.epoch;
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

  /** 推进一个全局 tick（barrier）：见文件头管线（同步版：系统必须同步） */
  tick(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    const T = this._tick;
    this.applyPendingHandoffs(T);
    this.deliverInbox();
    this.applyCommands(T);
    for (const id of this.shardIds) this.kernels.get(id)!.tick(dt);
    this.routeOutboxes();
    this._tick = T + 1; // barrier：全体 shard 都完成本 tick 才进入下一 tick
  }

  /** 异步版 tick（管线同 tick；各 shard 用 kernel.tickAsync，支持异步系统 / parallelForEach） */
  async tickAsync(dt: number): Promise<void> {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    const T = this._tick;
    this.applyPendingHandoffs(T);
    this.deliverInbox();
    this.applyCommands(T);
    for (const id of this.shardIds) await this.kernels.get(id)!.tickAsync(dt);
    this.routeOutboxes();
    this._tick = T + 1;
  }

  /** phase 0：执行本 tick 到期的保留 handoff 命令（源 shard 摘除并打包 → 进目标 pending → 稍后 deliverInbox 同 tick 收编） */
  private applyPendingHandoffs(T: number): void {
    const due = this.queue.filter((c) => c.type === HANDOFF_COMMAND && c.tick <= T);
    for (const cmd of due) {
      if (cmd.tick < T) throw new Error(`命令 tick ${cmd.tick} 已过期（当前 ${T}）`);
      const idx = this.queue.indexOf(cmd);
      if (idx >= 0) this.queue.splice(idx, 1);
      const args = cmd.args ?? {};
      this.performHandoff(String(args.from), String(args.to), Number(args.eid));
      this.commandLog.push(cmd);
    }
  }

  /** 真正的 handoff 效果：源 shard 立刻摘除实体并打包，HANDOFF 消息进目标 pending（带源 shard 的 seq） */
  private performHandoff(from: string, to: string, eid: number): void {
    const src = this.kernel(from);
    this.kernel(to); // 目标必须存在：响亮抛错
    if (from === to) throw new Error(`handoff 源与目标相同：${from}`);
    const packet = src.exportEntity(eid);
    if (!packet) throw new Error(`shard ${from} 没有实体 ${eid}`);
    const target = this.pending.get(to)!;
    const toEpoch = this.epochOf(to);
    target.push({ from, fromEpoch: src.state.epoch, toEpoch, kind: HANDOFF_KIND, data: packet, seq: src.state.outSeq++ });
    if (target.length > 1) target.sort(compareInbox);
  }

  /**
   * 实体 handoff：立刻在源 shard 生效（摘除 + 逐模块打包），并记一条保留 TickCommand（tick = 当前待跑 tick）
   * 进 commandLog：副本按帧收到同一条命令后在 phase 0 重放，离线重放 commandLog 也能逐位复现。
   * 目标 shard 在下一 tick 开头收编（HANDOFF_KIND → importEntity）。失败（没有实体 / 源=目标 / 未知目标）抛错且不动源状态。
   */
  handoff(from: string, to: string, eid: number): void {
    this.performHandoff(from, to, eid);
    this.commandLog.push({
      tick: this._tick,
      seq: this.nextHandoffSeq++,
      target: from,
      type: HANDOFF_COMMAND,
      args: { from, to, eid },
    });
  }

  /**
   * 重置 shard（搬机器 / 崩溃重载 / 换世界）：epoch +1，旧世代路由给它的在途消息全部作废。
   * 不给 state = 用 seed 重新开一局（缺省子种子不变）；给 state = 从这份状态续跑（epoch 仍 +1）。
   */
  resetShard(id: string, opts: { seed?: number; state?: KernelState } = {}): Kernel {
    const old = this.kernel(id);
    const nextEpoch = old.state.epoch + 1;
    const base = opts.state
      ? clone(opts.state)
      : createKernelState(opts.seed ?? deriveShardSeed(this.seed, id));
    base.epoch = nextEpoch;
    const spec = this.specs.get(id)!;
    const k = Kernel.create({ state: base, modules: spec.modules });
    if (!opts.state) applyIdBlock(k, this.shardIds.indexOf(id));
    this.kernels.set(id, k);
    this._droppedStale += this.pending.get(id)!.length;
    this.pending.set(id, []);
    return k;
  }

  // ================= 对账指纹 =================

  hashes(): ClusterHashes {
    const shards: Record<string, string> = {};
    const pending: Record<string, InMessage[]> = {};
    for (const id of this.shardIds) {
      shards[id] = this.kernels.get(id)!.stateHash();
      pending[id] = this.pending.get(id)!;
    }
    return { tick: this._tick, shards, pending: hashValue(pending) };
  }

  /** 全集群指纹：hash(tick, 各 shard stateHash, pending 哈希) */
  stateHash(): string {
    return hashValue(this.hashes());
  }

  snapshot(): ClusterSnapshot {
    const shards: Record<string, KernelState> = {};
    const pending: Record<string, InMessage[]> = {};
    for (const id of this.shardIds) {
      shards[id] = this.kernels.get(id)!.snapshot();
      pending[id] = clone(this.pending.get(id)!);
    }
    return {
      seed: this.seed,
      tick: this._tick,
      shards,
      pending,
      commandLog: clone(this.commandLog),
      baseTick: this.baseTick,
      nextHandoffSeq: this.nextHandoffSeq,
    };
  }

  // ================= 管线分段（tick / tickAsync 共用） =================

  /** 1) pending → inbox；toEpoch 与目标当前 epoch 不符的消息丢弃（围栏） */
  private deliverInbox(): void {
    for (const id of this.shardIds) {
      const k = this.kernels.get(id)!;
      const inbox = this.pending.get(id)!;
      if (inbox.length === 0) continue;
      this.pending.set(id, []);
      for (const m of inbox) {
        if (m.toEpoch !== k.state.epoch) {
          this._droppedStale++;
          continue;
        }
        k.state.inbox.push(m);
      }
    }
  }

  /** 2) 本 tick 命令按 seq 全序应用（queue[0] 永远是最早的未应用命令） */
  private applyCommands(T: number): void {
    while (this.queue.length > 0 && this.queue[0].tick <= T) {
      const cmd = this.queue.shift()!;
      if (cmd.tick < T) throw new Error(`命令 tick ${cmd.tick} 已过期（当前 ${T}）`);
      if (cmd.type === HANDOFF_COMMAND) {
        throw new Error(`保留命令 ${HANDOFF_COMMAND} 应由 phase 0 处理（tick=${T}）`);
      }
      if (cmd.target === '*') {
        for (const id of this.shardIds) this.kernels.get(id)!.command(cmd.type, cmd.args ?? {});
      } else {
        this.kernel(cmd.target).command(cmd.type, cmd.args ?? {});
      }
      this.commandLog.push(cmd);
    }
  }

  /** 4) 收 outbox → 盖世代章 → 路由到目标 pending，目标 inbox 按 (from, seq) 排序 */
  private routeOutboxes(): void {
    for (const id of this.shardIds) {
      const k = this.kernels.get(id)!;
      if (k.state.outbox.length === 0) continue;
      const out = k.state.outbox;
      k.state.outbox = [];
      const fromEpoch = k.state.epoch;
      for (const m of out) {
        const target = this.pending.get(m.to);
        if (!target) throw new Error(`shard ${id} 发给未知 shard：${m.to}`);
        const toEpoch = this.kernels.get(m.to)!.state.epoch;
        target.push({ from: id, fromEpoch, toEpoch, kind: m.kind, data: m.data, seq: m.seq });
      }
    }
    for (const id of this.shardIds) {
      const arr = this.pending.get(id)!;
      if (arr.length > 1) arr.sort(compareInbox);
    }
  }
}