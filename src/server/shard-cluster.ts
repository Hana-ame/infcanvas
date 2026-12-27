/**
 * server/shard-cluster.ts —— 跨 shard 管线（与进程内 Cluster.tick 同一套语义）的异步公共底座。
 *
 * WorkerCluster（每个 shard 一个线程）与 RemoteCluster（每个 shard 一个独立进程，TCP）共用：
 *   1) pending → 各 shard 的 inbox
 *   2) 本 tick 命令按 seq 全序 → 每 shard 的命令清单；append 进 commandLog
 *   3) Promise.all 各 shard 并行 step（真正的并行算力落在各 shard 宿主里：线程 or 独立进程）
 *   4) 收 outbox → 路由到目标 pending（dueTick = T+1），按 (from, seq) 排序
 *   5) barrier：全部 shard 回报后才 tick+1
 * 子类只负责「怎么调到一个 shard」：WorkerCluster 走 postMessage，RemoteCluster 走 TCP。
 * 契约：同 seed + 同命令 + 同模块，ShardedCluster 与进程内 Cluster 的 hashes()/snapshot() 逐字段一致。
 */
import {
  HANDOFF_COMMAND,
  HANDOFF_SEQ_BASE,
  HANDOFF_KIND,
  hashValue,
  type ClusterHashes,
  type ClusterSnapshot,
  type HandoffPacket,
  type InMessage,
  type KernelState,
  type OutMessage,
  type TickCommand,
} from '../engine';

/** 一个远端/线程 shard 的请求-响应句柄 */
export interface ShardCaller {
  call<T>(op: string, payload?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function compareInbox(a: InMessage, b: InMessage): number {
  if (a.from !== b.from) return a.from < b.from ? -1 : 1;
  return a.seq - b.seq;
}

export abstract class ShardedCluster {
  readonly seed: number;
  /** 全部 shard id（按 id 字典序固定：与 Cluster.shardIds 一致） */
  readonly shardIds: readonly string[];
  protected readonly clients: Map<string, ShardCaller>;
  /** 已路由、待下个 tick 起点灌进 inbox（每个 shard 的数组按 (from, seq) 排好序） */
  private readonly pending = new Map<string, InMessage[]>();
  /** 未到 tick 的命令（按 (tick, seq) 排序） */
  private readonly queue: TickCommand[] = [];
  /** 已应用命令日志（append-only） */
  private readonly commandLog: TickCommand[] = [];
  private readonly shardHashes: Record<string, string> = {};
  /** 各 shard 当前状态世代（来自宿主 info/step/loadState/resetShard），用于给跨 shard 消息盖 epoch 章 */
  private readonly shardEpochs: Record<string, number> = {};
  /** 因目标 shard 世代不匹配（resetShard 后）被丢弃的过期在途消息条数 */
  private _droppedStale = 0;
  private _tick = 0;
  /** 状态代际：tick / handoff / restore 都递增，用于让并发期间的 snapshot 作废 */
  private stateEpoch = 0;
  private nextHandoffSeq = HANDOFF_SEQ_BASE;
  /** commandLog 已压缩掉的 tick 下界（0 = 未压缩） */
  private baseTick = 0;
  /** tick 步进失败后的隔离错误：非 null 时拒绝 tick/submit/handoff，直到 restore(snapshot) 恢复 */
  private _fault: Error | null = null;

  /** 集群是否因上一次 tick 分片步进失败而被隔离（只读；用 restore(snapshot) 解除） */
  get fault(): Error | null {
    return this._fault;
  }

  private assertHealthy(): void {
    if (this._fault) throw new Error(`集群已隔离：${this._fault.message}（用 restore(snapshot) 恢复）`);
  }

  protected constructor(seed: number, clients: Map<string, ShardCaller>) {
    this.seed = seed >>> 0;
    this.clients = clients;
    this.shardIds = [...clients.keys()].sort();
    for (const id of this.shardIds) this.pending.set(id, []);
  }

  /** 全部宿主 ready 后，拉一遍每个 shard 的 stateHash / epoch 填初始对账值 */
  protected async initHashes(): Promise<void> {
    for (const id of this.shardIds) {
      const info = await this.call<{ hash: string; epoch?: number }>(id, 'info');
      this.shardHashes[id] = info.hash;
      if (typeof info.epoch === 'number') this.shardEpochs[id] = info.epoch;
    }
  }

  /** shard 当前状态世代（= 宿主 Kernel.state.epoch） */
  epochOf(id: string): number {
    this.caller(id);
    return this.shardEpochs[id] ?? 0;
  }

  /** 被 epoch 围栏丢弃的过期在途消息条数（resetShard 清 pending 的 + tick 投递时世代不匹配的） */
  get droppedStaleCount(): number {
    return this._droppedStale;
  }

  private caller(id: string): ShardCaller {
    const c = this.clients.get(id);
    if (!c) throw new Error(`未知 shard：${id}`);
    return c;
  }

  protected call<T>(id: string, op: string, payload: Record<string, unknown> = {}): Promise<T> {
    return this.caller(id).call<T>(op, payload);
  }

  hasShard(id: string): boolean {
    return this.clients.has(id);
  }

  get currentTick(): number {
    return this._tick;
  }

  /** 已应用命令日志（只读视图；默认 append-only 完整历史；调用 compactCommandLog 后只保留最近若干 tick） */
  appliedCommands(): readonly TickCommand[] {
    return this.commandLog;
  }

  /**
   * 压缩命令日志（与 Cluster.compactCommandLog 同语义）：只保留 tick >= currentTick - keepLastTicks 的命令。
   * 返回移除条数与新的 baseTick；快照中的 baseTick / nextHandoffSeq 保证截断后可恢复且序号单调。
   */
  compactCommandLog(keepLastTicks: number): { removed: number; baseTick: number } {
    this.assertHealthy();
    if (!Number.isInteger(keepLastTicks) || keepLastTicks < 0) {
      throw new Error(`keepLastTicks 必须是非负整数：${String(keepLastTicks)}`);
    }
    const cutoff = Math.max(0, this._tick - keepLastTicks);
    const prevBase = this.baseTick;
    let removed = 0;
    while (removed < this.commandLog.length && this.commandLog[removed].tick < cutoff) removed++;
    if (removed > 0) this.commandLog.splice(0, removed);
    if (cutoff > this.baseTick) this.baseTick = cutoff;
    // 日志/基准变化也是一次状态代际变化：作废并发进行中的 snapshot()，避免旧 shards 配新截断日志
    if (removed > 0 || this.baseTick !== prevBase) this.stateEpoch++;
    return { removed, baseTick: this.baseTick };
  }

  submit(cmd: TickCommand): void {
    this.assertHealthy();
    if (!Number.isInteger(cmd.tick) || cmd.tick < this._tick) {
      throw new Error(`命令 tick 非法：${cmd.tick}（当前 ${this._tick}）`);
    }
    if (!Number.isInteger(cmd.seq)) throw new Error(`命令 seq 必须是整数：${cmd.seq}`);
    this.queue.push(cmd);
    this.queue.sort((a, b) => a.tick - b.tick || a.seq - b.seq);
  }

  /** 推进一个全局 tick（barrier）：5 步管线，第 3 步各 shard 在各自宿主里并行跑 */
  async tick(dt: number): Promise<void> {
    this.assertHealthy();
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    const T = this._tick;
    this.stateEpoch++;
    try {
      // 0) phase 0：执行本 tick 到期的保留 handoff 命令（离线重放 / 副本侧用；权威侧 handoff() 已立即执行）
      const dueHandoffs = this.queue.filter((c) => c.type === HANDOFF_COMMAND && c.tick <= T);
      // 先整体校验参数（过期 / 未知 shard / 源=目标 / 非整数 eid），避免执行到一半才失败
      for (const cmd of dueHandoffs) {
        if (cmd.tick < T) throw new Error(`命令 tick ${cmd.tick} 已过期（当前 ${T}）`);
        const args = cmd.args ?? {};
        const from = String(args.from);
        const to = String(args.to);
        const eid = Number(args.eid);
        this.caller(from);
        this.caller(to);
        if (from === to) throw new Error(`handoff 源与目标相同：${from}`);
        if (!Number.isInteger(eid)) throw new Error(`handoff eid 必须是整数：${String(args.eid)}`);
      }
      for (const cmd of dueHandoffs) {
        const idx = this.queue.indexOf(cmd);
        if (idx >= 0) this.queue.splice(idx, 1);
        const args = cmd.args ?? {};
        const from = String(args.from);
        const to = String(args.to);
        const eid = Number(args.eid);
        const r = await this.call<{ packet: HandoffPacket; seq: number; hash?: string; epoch?: number }>(from, 'exportEntity', { eid });
        if (typeof r.epoch === 'number') this.shardEpochs[from] = r.epoch;
        const target = this.pending.get(to)!;
        target.push({
          from,
          fromEpoch: this.shardEpochs[from] ?? 0,
          toEpoch: this.shardEpochs[to] ?? 0,
          kind: HANDOFF_KIND,
          data: r.packet,
          seq: r.seq,
        });
        if (target.length > 1) target.sort(compareInbox);
        if (r.hash) this.shardHashes[from] = r.hash;
        this.commandLog.push(cmd);
      }

      // 1) inbox：pending → 各 shard 的 step 消息（清空 pending）；目标世代不匹配的旧消息丢弃并计数
      const inboxByShard = new Map<string, InMessage[]>();
      for (const id of this.shardIds) {
        const raw = this.pending.get(id)!;
        this.pending.set(id, []);
        const epoch = this.shardEpochs[id] ?? 0;
        const fresh: InMessage[] = [];
        for (const m of raw) {
          if (m.toEpoch !== epoch) this._droppedStale++;
          else fresh.push(m);
        }
        inboxByShard.set(id, fresh);
      }

      // 2) 本 tick 命令按 seq 全序应用 → 组每个 shard 的命令清单
      const cmdsByShard = new Map<string, { type: string; args: Record<string, unknown> }[]>();
      for (const id of this.shardIds) cmdsByShard.set(id, []);
      while (this.queue.length > 0 && this.queue[0].tick <= T) {
        const cmd = this.queue.shift()!;
        if (cmd.tick < T) throw new Error(`命令 tick ${cmd.tick} 已过期（当前 ${T}）`);
        if (cmd.type === HANDOFF_COMMAND) {
          throw new Error(`保留命令 ${HANDOFF_COMMAND} 应由 phase 0 处理（tick=${T}）`);
        }
        if (cmd.target === '*') {
          for (const id of this.shardIds) cmdsByShard.get(id)!.push({ type: cmd.type, args: cmd.args ?? {} });
        } else {
          this.caller(cmd.target); // 未知目标响亮抛错
          cmdsByShard.get(cmd.target)!.push({ type: cmd.type, args: cmd.args ?? {} });
        }
        this.commandLog.push(cmd);
      }

      // 3) 各 shard 并行推进（真多核 / 真多进程落点）；用 allSettled 等全部在途请求落地，
      //    任一 shard 失败则隔离整个集群（避免部分 shard 已前进、全局 tick 没前进的撕裂状态）
      type StepReply = {
  outbox: OutMessage[];
  hash: string;
  tick: number;
  epoch?: number;
  /** 宿主 shard-core 第二道围栏丢弃的过期 inbox 条数（归入 droppedStaleCount） */
  droppedStale?: number;
};
      const settled = await Promise.allSettled(
        this.shardIds.map((id) =>
          this.call<StepReply>(id, 'step', {
            dt,
            inbox: inboxByShard.get(id),
            commands: cmdsByShard.get(id),
          }),
        ),
      );
      const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (rejected) {
        const reason = rejected.reason instanceof Error ? rejected.reason.message : String(rejected.reason);
        throw new Error(`tick ${T} 分片步进失败，集群已隔离（用 restore(snapshot) 恢复）：${reason}`);
      }
      const stepReplies = settled.map((r) => (r as PromiseFulfilledResult<StepReply>).value);
      // 4) 收 outbox → 路由到目标 pending（dueTick = T+1），按 (from, seq) 排序
      this.shardIds.forEach((id, i) => {
        const reply = stepReplies[i];
        this.shardHashes[id] = reply.hash;
        if (typeof reply.epoch === 'number') this.shardEpochs[id] = reply.epoch;
        if (typeof reply.droppedStale === 'number') this._droppedStale += reply.droppedStale;
      });
      // 收完所有 shard 的新 epoch 后再统一盖目标章（避免对端本 tick 也刚 reset/递增时盖旧值）
      this.shardIds.forEach((id, i) => {
        const reply = stepReplies[i];
        const fromEpoch = this.shardEpochs[id] ?? 0;
        for (const m of reply.outbox) {
          const target = this.pending.get(m.to);
          if (!target) throw new Error(`shard ${id} 发给未知 shard：${m.to}`);
          target.push({
            from: id,
            fromEpoch,
            toEpoch: this.shardEpochs[m.to] ?? 0,
            kind: m.kind,
            data: m.data,
            seq: m.seq,
          });
        }
      });
      for (const id of this.shardIds) {
        const arr = this.pending.get(id)!;
        if (arr.length > 1) arr.sort(compareInbox);
      }
      // 5) barrier
      this._tick = T + 1;
      this.stateEpoch++;
    } catch (err) {
      // 任何阶段抛错（含 phase 0/1/2 的参数/路由错误）都隔离整个集群：状态可能已半改，禁止继续 tick 或导出快照
      const e = err instanceof Error ? err : new Error(String(err));
      this._fault = e;
      throw e;
    }
  }

  /**
   * 实体 handoff（与进程内 Cluster.handoff 同语义）：源 shard 立刻摘除并打包 → 主进程把 HANDOFF_KIND
   * 消息直接路由进目标 pending（seq 取源 shard 的 outSeq）→ 目标 shard 下一 tick 开头收编。
   * 同时记一条保留 TickCommand 进 commandLog（下一帧随 SequencerFrame 广播，副本重放同一条命令）。
   */
  async handoff(from: string, to: string, eid: number): Promise<void> {
    this.assertHealthy();
    this.caller(from);
    this.caller(to);
    if (from === to) throw new Error(`handoff 源与目标相同：${from}`);
    // 与 tick() 对齐：首个 await 前先递增状态代际，避免并发 snapshot() 在 exportEntity 已摘除实体、
    // pending 尚未写入的窗口内拍到撕裂状态
    this.stateEpoch++;
    const r = await this.call<{ packet: HandoffPacket; seq: number; hash?: string; epoch?: number }>(from, 'exportEntity', { eid });
    if (typeof r.epoch === 'number') this.shardEpochs[from] = r.epoch;
    const target = this.pending.get(to)!;
    target.push({
      from,
      fromEpoch: this.shardEpochs[from] ?? 0,
      toEpoch: this.shardEpochs[to] ?? 0,
      kind: HANDOFF_KIND,
      data: r.packet,
      seq: r.seq,
    });
    if (target.length > 1) target.sort(compareInbox);
    if (r.hash) this.shardHashes[from] = r.hash;
    this.commandLog.push({
      tick: this._tick,
      seq: this.nextHandoffSeq++,
      target: from,
      type: HANDOFF_COMMAND,
      args: { from, to, eid },
    });
    this.stateEpoch++;
  }

  /**
   * 从快照恢复（解除隔离）：让每个 shard 用 loadState 重建自己的 Kernel，主进程恢复 tick / pending /
   * commandLog / 指纹缓存。恢复成功后集群回到快照那一刻的完整状态，可继续 tick。
   */
  async restore(snap: ClusterSnapshot): Promise<void> {
    if ((snap.seed >>> 0) !== this.seed) throw new Error(`快照 seed 不匹配：${snap.seed} ≠ ${this.seed}`);
    // 先整体校验快照完整性：缺片时一个 loadState 都不发（健康集群不被半截恢复破坏）
    for (const id of this.shardIds) {
      if (!snap.shards[id]) throw new Error(`快照缺少 shard ${id} 的状态`);
    }
    const hashes: Record<string, string> = {};
    const epochs: Record<string, number> = {};
    // 与 tick() 对齐：一旦开始向 shard 下发 loadState 就递增 stateEpoch，使并发 snapshot() 立即作废
    this.stateEpoch++;
    // 一旦开始向 shard 下发 loadState，任何半途失败都可能让部分 shard 已切到快照态、部分停在旧态：
    // 必须置 _fault 隔离，等待再次用完整快照恢复（或上层 Sequencer.restore 重试/上报）
    try {
      for (const id of this.shardIds) {
        const state = snap.shards[id];
        const r = await this.call<{ hash: string; epoch?: number }>(id, 'loadState', { state: clone(state) });
        hashes[id] = r.hash;
        if (typeof r.epoch === 'number') epochs[id] = r.epoch;
      }
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this._fault = e;
      throw e;
    }
    for (const id of this.shardIds) {
      this.shardHashes[id] = hashes[id];
      if (epochs[id] !== undefined) this.shardEpochs[id] = epochs[id];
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
    this._fault = null;
    this.stateEpoch++;
  }

  /**
   * 重置单个 shard（搬机器 / 崩溃重载 / 换世界）：远端宿主 epoch +1、旧世代在途消息全部作废；
   * 主进程同步更新指纹与 epoch，并清空该 shard 的 pending（计入 droppedStaleCount）。
   * 失败（RPC 错误/超时）置集群隔离，等待 restore(snapshot) 恢复。
   */
  async resetShard(id: string, opts: { seed?: number; state?: KernelState } = {}): Promise<void> {
    this.assertHealthy();
    this.caller(id);
    this.stateEpoch++;
    try {
      const r = await this.call<{ hash: string; epoch?: number }>(id, 'resetShard', {
        ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
        ...(opts.state !== undefined ? { state: clone(opts.state) } : {}),
      });
      this.shardHashes[id] = r.hash;
      if (typeof r.epoch === 'number') this.shardEpochs[id] = r.epoch;
      this._droppedStale += this.pending.get(id)!.length;
      this.pending.set(id, []);
      this.stateEpoch++;
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this._fault = e;
      throw e;
    }
  }

  hashes(): ClusterHashes {
    this.assertHealthy();
    const shards: Record<string, string> = {};
    const pending: Record<string, InMessage[]> = {};
    for (const id of this.shardIds) {
      shards[id] = this.shardHashes[id];
      pending[id] = this.pending.get(id)!;
    }
    return { tick: this._tick, shards, pending: hashValue(pending) };
  }

  stateHash(): string {
    return hashValue(this.hashes());
  }

  async snapshot(): Promise<ClusterSnapshot> {
    this.assertHealthy();
    const startTick = this._tick;
    const startEpoch = this.stateEpoch;
    const shards: Record<string, KernelState> = {};
    const pending: Record<string, InMessage[]> = {};
    for (const id of this.shardIds) {
      shards[id] = await this.call<KernelState>(id, 'snapshot');
      pending[id] = clone(this.pending.get(id)!);
    }
    // 取快照期间若被并发操作打成隔离态，不能把半路结果当完整快照交出去
    this.assertHealthy();
    // 若期间有并发 tick / handoff / restore 成功（stateEpoch 变化），各 shard 的快照可能不是同一时刻，快照作废
    if (this._tick !== startTick || this.stateEpoch !== startEpoch) {
      throw new Error(
        `快照期间集群状态已变化（tick ${startTick} → ${this._tick}，epoch ${startEpoch} → ${this.stateEpoch}），快照作废`,
      );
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

  async terminate(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
  }
}