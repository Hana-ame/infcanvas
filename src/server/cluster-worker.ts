/**
 * server/cluster-worker.ts —— 真多核版 Cluster：每个 shard 的 Kernel 住进一个 worker_threads 线程。
 *
 * 管线与进程内 Cluster 完全一致（同一套语义，只是把「循环 shardIds 同步调 kernel」换成 postMessage + Promise.all）：
 *   1. 主线程把 pending 灌进各 worker 的 step 消息（inbox）
 *   2. 主线程按 (tick, seq) 定序命令 → 组每个 shard 的命令清单（'*' 广播）
 *   3. Promise.all：所有 worker 并行跑 kernel.tickAsync(dt)（真多核：每个 shard 一个线程）
 *   4. 收 outbox 路由 → pending（T+1），按 (from, seq) 排序
 *   5. barrier：全部 worker 回报后才 tick+1
 *
 * 与 Cluster 的差别：I/O 全是 async（方法返回 Promise）；epoch 恒 0（不做 resetShard）。
 * 契约：同 seed + 同命令 + 同模块，WorkerCluster 与进程中 Cluster 的 hashes()/snapshot() 逐字段一致
 * （src/__tests__/engine-worker.test.ts 钉住）。
 */
import { Worker } from 'node:worker_threads';
import {
  deriveShardSeed,
  HANDOFF_KIND,
  ID_STRIDE,
  hashValue,
  type ClusterHashes,
  type ClusterSnapshot,
  type HandoffPacket,
  type InMessage,
  type KernelState,
  type OutMessage,
  type TickCommand,
} from '../engine';

export interface WorkerShardSpec {
  id: string;
  /** shard 子种子；缺省 = deriveShardSeed(cluster seed, id)（与 Cluster 一致） */
  seed?: number;
  /** worker 侧重建模块的入口文件（绝对路径 / file URL）：default 导出 ({ shardId, config }) => GameplayModule[] */
  modulesEntry: string;
  modulesConfig?: unknown;
}

export interface WorkerClusterOptions {
  seed: number;
  shards: readonly WorkerShardSpec[];
}

interface Waiter {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function compareInbox(a: InMessage, b: InMessage): number {
  if (a.from !== b.from) return a.from < b.from ? -1 : 1;
  return a.seq - b.seq;
}

/** 单个 shard worker 的请求-响应句柄（rid 配对） */
class ShardWorker {
  private readonly worker: Worker;
  private readonly waiters = new Map<number, Waiter>();
  private nextRid = 1;
  readonly ready: Promise<void>;

  constructor(workerData: Record<string, unknown>) {
    this.worker = new Worker(new URL('./shard-worker.ts', import.meta.url), {
      workerData,
      execArgv: ['--import', 'tsx'],
    });
    let readyResolve!: () => void;
    let readyReject!: (e: Error) => void;
    this.ready = new Promise<void>((res, rej) => {
      readyResolve = res;
      readyReject = rej;
    });
    this.worker.on('message', (msg: { ready?: boolean; error?: string; rid?: number; ok?: boolean; result?: unknown }) => {
      if (msg && msg.ready === true) {
        readyResolve();
        return;
      }
      if (msg && msg.ready === false) {
        const e = new Error(`shard worker 启动失败：${msg.error ?? '未知错误'}`);
        readyReject(e);
        this.rejectAll(e);
        return;
      }
      if (typeof msg?.rid !== 'number') return;
      const w = this.waiters.get(msg.rid);
      if (!w) return;
      this.waiters.delete(msg.rid);
      if (msg.ok) w.resolve(msg.result);
      else w.reject(new Error(msg.error ?? 'shard worker 错误'));
    });
    this.worker.on('error', (err) => {
      const e = err instanceof Error ? err : new Error(String(err));
      readyReject(e);
      this.rejectAll(e);
    });
  }

  private rejectAll(e: Error): void {
    for (const w of this.waiters.values()) w.reject(e);
    this.waiters.clear();
  }

  call<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const rid = this.nextRid++;
      this.waiters.set(rid, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage({ rid, op, ...payload });
    });
  }

  async terminate(): Promise<void> {
    await this.worker.terminate();
  }
}

export class WorkerCluster {
  readonly seed: number;
  /** 全部 shard id（按 id 字典序固定：与 Cluster.shardIds 一致） */
  readonly shardIds: readonly string[];
  private readonly workers = new Map<string, ShardWorker>();
  private readonly pending = new Map<string, InMessage[]>();
  private readonly queue: TickCommand[] = [];
  private readonly commandLog: TickCommand[] = [];
  private readonly shardHashes: Record<string, string> = {};
  private _tick = 0;

  private constructor(seed: number, shards: readonly WorkerShardSpec[]) {
    this.seed = seed >>> 0;
    const ids = shards.map((s) => s.id);
    if (new Set(ids).size !== ids.length) throw new Error(`shard id 重复：${ids.join(', ')}`);
    this.shardIds = [...ids].sort();
    for (const spec of shards) {
      const shardSeed = spec.seed ?? deriveShardSeed(this.seed, spec.id);
      this.workers.set(
        spec.id,
        new ShardWorker({
          shardId: spec.id,
          seed: shardSeed,
          // 与进程内 Cluster 同一条 id 段规则：rank = shardIds（字典序）里的序号 → idBase = 1 + rank × ID_STRIDE
          nextIdBase: 1 + this.shardIds.indexOf(spec.id) * ID_STRIDE,
          modulesEntry: spec.modulesEntry,
          modulesConfig: spec.modulesConfig ?? null,
        }),
      );
      this.pending.set(spec.id, []);
    }
  }

  /** 起 worker 线程并等全部 shard ready（同时取回初始 stateHash） */
  static async create(opts: WorkerClusterOptions): Promise<WorkerCluster> {
    const c = new WorkerCluster(opts.seed, opts.shards);
    await Promise.all([...c.workers.values()].map((w) => w.ready));
    for (const id of c.shardIds) {
      const info = await c.worker(id).call<{ hash: string; tick: number; epoch: number }>('info');
      c.shardHashes[id] = info.hash;
    }
    return c;
  }

  private worker(id: string): ShardWorker {
    const w = this.workers.get(id);
    if (!w) throw new Error(`未知 shard：${id}`);
    return w;
  }

  get currentTick(): number {
    return this._tick;
  }

  submit(cmd: TickCommand): void {
    if (!Number.isInteger(cmd.tick) || cmd.tick < this._tick) {
      throw new Error(`命令 tick 非法：${cmd.tick}（当前 ${this._tick}）`);
    }
    if (!Number.isInteger(cmd.seq)) throw new Error(`命令 seq 必须是整数：${cmd.seq}`);
    this.queue.push(cmd);
    this.queue.sort((a, b) => a.tick - b.tick || a.seq - b.seq);
  }

  /** 推进一个全局 tick（barrier）：5 步管线，第 3 步各 shard 在不同线程并行跑 */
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
        this.worker(cmd.target); // 未知目标响亮抛错
        cmdsByShard.get(cmd.target)!.push({ type: cmd.type, args: cmd.args ?? {} });
      }
      this.commandLog.push(cmd);
    }

    // 3) 各 worker 并行推进（真多核落点）
    const stepReplies = await Promise.all(
      this.shardIds.map((id) =>
        this.worker(id).call<{ outbox: OutMessage[]; hash: string; tick: number }>('step', {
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
   * 实体 handoff（与进程内 Cluster.handoff 同语义）：源 shard worker 摘除并打包 → 主线程把 HANDOFF_KIND
   * 消息直接路由进目标 pending（seq 取源 shard 的 outSeq）→ 目标 shard 下一 tick 开头收编。
   */
  async handoff(from: string, to: string, eid: number): Promise<void> {
    this.worker(from);
    this.worker(to);
    if (from === to) throw new Error(`handoff 源与目标相同：${from}`);
    const r = await this.worker(from).call<{ packet: HandoffPacket; seq: number }>('exportEntity', { eid });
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
      shards[id] = await this.worker(id).call<KernelState>('snapshot');
      pending[id] = clone(this.pending.get(id)!);
    }
    return { seed: this.seed, tick: this._tick, shards, pending, commandLog: clone(this.commandLog) };
  }

  async terminate(): Promise<void> {
    await Promise.all([...this.workers.values()].map((w) => w.terminate()));
  }
}