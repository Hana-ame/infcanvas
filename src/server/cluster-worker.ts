/**
 * server/cluster-worker.ts —— 多核版 shard 集群：每个 shard 的 Kernel 住进一个 worker_threads 线程。
 *
 * 管线在 shard-cluster.ts（与进程内 Cluster 完全同语义）；这里只实现「主线程 ↔ 一个 shard 线程」的请求-响应句柄。
 * 契约：同 seed + 同命令 + 同模块，WorkerCluster 与进程内 Cluster 的 hashes()/snapshot() 逐字段一致
 * （src/__tests__/engine-worker.test.ts 钉住）。epoch 恒 0（不做 resetShard）。
 */
import { Worker } from 'node:worker_threads';
import { deriveShardSeed, ID_STRIDE } from '../engine';
import { ShardedCluster, type ShardCaller } from './shard-cluster';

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
  /** 单次 shard RPC 超时（毫秒，缺省 10000）；超时视为 worker 卡死：置 dead、拒绝全部等待者并 terminate */
  timeoutMs?: number;
  /** 启动阶段等 worker 报 ready 的超时（毫秒，缺省 10000）；与 RPC 超时分开，避免 RPC 设很短时误杀正常启动 */
  readyTimeoutMs?: number;
}

interface Waiter {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 单个 shard worker 的请求-响应句柄（rid 配对） */
class ShardWorker implements ShardCaller {
  private readonly worker: Worker;
  private readonly waiters = new Map<number, Waiter>();
  private nextRid = 1;
  readonly ready: Promise<void>;
  private dead: Error | null = null;
  private closing = false;
  private readyRejectFn: ((e: Error) => void) | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    workerData: Record<string, unknown>,
    private readonly timeoutMs = 10000,
    private readonly readyTimeoutMs = 10000,
  ) {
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
    this.readyRejectFn = readyReject;
    const clearReadyTimer = (): void => {
      if (this.readyTimer) {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
      }
    };
    // 启动阶段也要有超时：模块入口卡死 / worker 一直不发 ready 时不能把 create() 永久挂住
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      const e = new Error(`shard worker 启动超时（${this.readyTimeoutMs}ms）`);
      if (!this.dead) this.dead = e;
      readyReject(e);
      this.rejectAll(e);
      void this.worker.terminate().catch(() => {});
    }, this.readyTimeoutMs);
    this.worker.on('message', (msg: { ready?: boolean; error?: string; rid?: number; ok?: boolean; result?: unknown }) => {
      if (msg && msg.ready === true) {
        clearReadyTimer();
        readyResolve();
        return;
      }
      if (msg && msg.ready === false) {
        clearReadyTimer();
        const e = new Error(`shard worker 启动失败：${msg.error ?? '未知错误'}`);
        if (!this.dead) this.dead = e;
        readyReject(e);
        this.rejectAll(e);
        return;
      }
      if (typeof msg?.rid !== 'number') return;
      const w = this.waiters.get(msg.rid);
      if (!w) return;
      this.waiters.delete(msg.rid);
      clearTimeout(w.timer);
      if (msg.ok) w.resolve(msg.result);
      else w.reject(new Error(msg.error ?? 'shard worker 错误'));
    });
    this.worker.on('error', (err) => {
      if (this.readyTimer) {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
      }
      const e = err instanceof Error ? err : new Error(String(err));
      if (!this.dead) this.dead = e;
      readyReject(e);
      this.rejectAll(e);
    });
    // 只监听 error 不够（OOM / process.exit 不会触发 error）：监听 exit 并拒绝全部等待中的调用，
    // 避免 tick 的 Promise.allSettled 永久挂死。正常 close() 已先设 closing 并自己 reject 等待者。
    this.worker.on('exit', (code) => {
      if (this.readyTimer) {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
      }
      if (this.closing) return;
      const e = new Error(`shard worker 异常退出（code=${code}）`);
      // 保留 error 事件留下的更具体死因
      if (!this.dead) this.dead = e;
      readyReject(this.dead!);
      this.rejectAll(this.dead!);
    });
  }

  private rejectAll(e: Error): void {
    for (const w of this.waiters.values()) {
      clearTimeout(w.timer);
      w.reject(e);
    }
    this.waiters.clear();
  }

  call<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise<T>((resolve, reject) => {
      const rid = this.nextRid++;
      const timer = setTimeout(() => {
        if (!this.waiters.has(rid)) return;
        this.waiters.delete(rid);
        const e = new Error(`shard worker RPC 超时（${this.timeoutMs}ms）：op=${op}`);
        if (!this.dead) this.dead = e;
        this.readyRejectFn?.(e);
        this.rejectAll(e);
        reject(e);
        // 卡死的 worker 线程无法再安全复用：直接终止，后续 call() 立刻以 dead 拒绝
        void this.worker.terminate().catch(() => {});
      }, this.timeoutMs);
      this.waiters.set(rid, {
        resolve: (v) => {
          clearTimeout(timer);
          (resolve as (v: unknown) => void)(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
        timer,
      });
      try {
        this.worker.postMessage({ rid, op, ...payload });
      } catch (err) {
        clearTimeout(timer);
        this.waiters.delete(rid);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (!this.dead) this.dead = new Error('shard worker 已关闭');
    // 若 ready 还在等待（启动阶段被关闭），也要 settle，避免 create() /调用方永远挂起
    this.readyRejectFn?.(this.dead);
    this.rejectAll(this.dead);
    await this.worker.terminate();
  }
}

export class WorkerCluster extends ShardedCluster {
  private constructor(seed: number, clients: Map<string, ShardCaller>) {
    super(seed, clients);
  }

  /** 起 worker 线程并等全部 shard ready（同时取回初始 stateHash） */
  static async create(opts: WorkerClusterOptions): Promise<WorkerCluster> {
    const seed = opts.seed >>> 0;
    const ids = opts.shards.map((s) => s.id);
    if (new Set(ids).size !== ids.length) throw new Error(`shard id 重复：${ids.join(', ')}`);
    const sorted = [...ids].sort();
    const clients = new Map<string, ShardCaller>();
    const timeoutMs = opts.timeoutMs ?? 10000;
    const readyTimeoutMs = opts.readyTimeoutMs ?? 10000;
    for (const spec of opts.shards) {
      clients.set(
        spec.id,
        new ShardWorker(
          {
            shardId: spec.id,
            seed: spec.seed ?? deriveShardSeed(seed, spec.id),
            // 与进程内 Cluster 同一条 id 段规则：rank = shardIds（字典序）里的序号 → idBase = 1 + rank × ID_STRIDE
            nextIdBase: 1 + sorted.indexOf(spec.id) * ID_STRIDE,
            modulesEntry: spec.modulesEntry,
            modulesConfig: spec.modulesConfig ?? null,
          },
          timeoutMs,
          readyTimeoutMs,
        ),
      );
    }
    try {
      await Promise.all([...clients.values()].map((c) => (c as ShardWorker).ready));
      const cluster = new WorkerCluster(seed, clients);
      await cluster.initHashes();
      return cluster;
    } catch (err) {
      await Promise.all([...clients.values()].map((c) => c.close().catch(() => {})));
      throw err;
    }
  }
}