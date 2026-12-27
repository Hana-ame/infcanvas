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
  private _tick = 0;

  protected constructor(seed: number, clients: Map<string, ShardCaller>) {
    this.seed = seed >>> 0;
    this.clients = clients;
    this.shardIds = [...clients.keys()].sort();
    for (const id of this.shardIds) this.pending.set(id, []);
  }

  /** 全部宿主 ready 后，拉一遍每个 shard 的 stateHash 填初始对账值 */
  protected async initHashes(): Promise<void> {
    for (const id of this.shardIds) {
      const info = await this.call<{ hash: string }>(id, 'info');
      this.shardHashes[id] = info.hash;
    }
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

  /** 已应用命令日志（只读视图；append-only，= 权威输入的完整历史，可拿去另起一个 Cluster 重放） */
  appliedCommands(): readonly TickCommand[] {
    return this.commandLog;
  }

  submit(cmd: TickCommand): void {
    if (!Number.isInteger(cmd.tick) || cmd.tick < this._tick) {
      throw new Error(`命令 tick 非法：${cmd.tick}（当前 ${this._tick}）`);
    }
    if (!Number.isInteger(cmd.seq)) throw new Error(`命令 seq 必须是整数：${cmd.seq}`);
    this.queue.push(cmd);
    this.queue.sort((a, b) => a.tick - b.tick || a.seq - b.seq);
  }

  /** 推进一个全局 tick（barrier）：5 步管线，第 3 步各 shard 在各自宿主里并行跑 */
  async tick(dt: number): Promise<void> {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    const T = this._tick;

    // 1) inbox：pending → 各 shard 的 step 消息（清空 pending）
    const inboxByShard = new Map<string, InMessage[]>();
    for (const id of this.shardIds) {
      inboxByShard.set(id, this.pending.get(id)!);
      this.pending.set(id, []);
    }

    // 2) 本 tick 命令按 seq 全序应用 → 组每个 shard 的命令清单
    const cmdsByShard = new Map<string, { type: string; args: Record<string, unknown> }[]>();
    for (const id of this.shardIds) cmdsByShard.set(id, []);
    while (this.queue.length > 0 && this.queue[0].tick <= T) {
      const cmd = this.queue.shift()!;
      if (cmd.tick < T) throw new Error(`命令 tick ${cmd.tick} 已过期（当前 ${T}）`);
      if (cmd.target === '*') {
        for (const id of this.shardIds) cmdsByShard.get(id)!.push({ type: cmd.type, args: cmd.args ?? {} });
      } else {
        this.caller(cmd.target); // 未知目标响亮抛错
        cmdsByShard.get(cmd.target)!.push({ type: cmd.type, args: cmd.args ?? {} });
      }
      this.commandLog.push(cmd);
    }

    // 3) 各 shard 并行推进（真多核 / 真多进程落点）
    const stepReplies = await Promise.all(
      this.shardIds.map((id) =>
        this.call<{ outbox: OutMessage[]; hash: string; tick: number }>(id, 'step', {
          dt,
          inbox: inboxByShard.get(id),
          commands: cmdsByShard.get(id),
        }),
      ),
    );

    // 4) 收 outbox → 路由到目标 pending（dueTick = T+1），按 (from, seq) 排序
    this.shardIds.forEach((id, i) => {
      const reply = stepReplies[i];
      this.shardHashes[id] = reply.hash;
      for (const m of reply.outbox) {
        const target = this.pending.get(m.to);
        if (!target) throw new Error(`shard ${id} 发给未知 shard：${m.to}`);
        target.push({ from: id, fromEpoch: 0, toEpoch: 0, kind: m.kind, data: m.data, seq: m.seq });
      }
    });
    for (const id of this.shardIds) {
      const arr = this.pending.get(id)!;
      if (arr.length > 1) arr.sort(compareInbox);
    }

    // 5) barrier
    this._tick = T + 1;
  }

  /**
   * 实体 handoff（与进程内 Cluster.handoff 同语义）：源 shard 宿主里摘除并打包 → 主进程把 HANDOFF_KIND
   * 消息直接路由进目标 pending（seq 取源 shard 的 outSeq）→ 目标 shard 下一 tick 开头收编。
   */
  async handoff(from: string, to: string, eid: number): Promise<void> {
    this.caller(from);
    this.caller(to);
    if (from === to) throw new Error(`handoff 源与目标相同：${from}`);
    const r = await this.call<{ packet: HandoffPacket; seq: number }>(from, 'exportEntity', { eid });
    const target = this.pending.get(to)!;
    target.push({ from, fromEpoch: 0, toEpoch: 0, kind: HANDOFF_KIND, data: r.packet, seq: r.seq });
    if (target.length > 1) target.sort(compareInbox);
  }

  hashes(): ClusterHashes {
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
    const shards: Record<string, KernelState> = {};
    const pending: Record<string, InMessage[]> = {};
    for (const id of this.shardIds) {
      shards[id] = await this.call<KernelState>(id, 'snapshot');
      pending[id] = clone(this.pending.get(id)!);
    }
    return { seed: this.seed, tick: this._tick, shards, pending, commandLog: clone(this.commandLog) };
  }

  async terminate(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
  }
}