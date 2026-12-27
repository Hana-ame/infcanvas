/**
 * server/parallel-node.ts —— Node 版 ParallelExecutor：worker_threads 线程池跑「按实体并行」纯函数任务。
 *
 * 用法：Kernel.create({ seed, modules, executor: await NodeParallelExecutor.create({ size, modulesEntry }) })
 *  - worker 侧从 modulesEntry 加载同一套玩法模块 → 收集 parallelTasks（taskId → 纯函数）；
 *  - run(req) 把 req.entities 按 ceil(n / size) 切块分给各 worker，结果按块序拼回（与输入顺序一一对应）；
 *  - 每块的结果只由 (seed, tick, domain, eid, 实体字段, params) 决定 → 与 Kernel 内联串行逐位一致。
 */
import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import type { EntityPatch, EntityView, ParallelExecutor, ParallelRunRequest } from '../engine';

export interface NodeParallelExecutorOptions {
  /** worker 线程数（缺省 min(4, max(1, 核数 - 1))） */
  size?: number;
  /** worker 侧模块入口（同 WorkerCluster.modulesEntry）：default 导出 ({ shardId, config }) => GameplayModule[] */
  modulesEntry: string;
  modulesConfig?: unknown;
}

interface Reply {
  rid: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface Waiter {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

export class NodeParallelExecutor implements ParallelExecutor {
  private readonly workers: Worker[] = [];
  private readonly waiters: Map<number, Waiter>[] = [];
  private readonly dead: (Error | null)[] = [];
  private nextRid = 1;
  private closed = false;

  private constructor(
    private readonly size: number,
    modulesEntry: string,
    modulesConfig: unknown,
  ) {
    const workerData = { modulesEntry, modulesConfig: modulesConfig ?? null };
    for (let i = 0; i < size; i++) {
      const w = new Worker(new URL('./entity-task-worker.ts', import.meta.url), {
        workerData,
        execArgv: ['--import', 'tsx'],
      });
      const idx = i;
      this.waiters.push(new Map());
      this.dead.push(null);
      w.on('message', (msg: Reply) => {
        const waiter = this.waiters[idx]?.get(msg.rid);
        if (!waiter) return;
        this.waiters[idx].delete(msg.rid);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(new Error(msg.error ?? 'worker 错误'));
      });
      w.on('error', (err) => {
        const e = err instanceof Error ? err : new Error(String(err));
        if (!this.dead[idx]) this.dead[idx] = e;
        this.rejectAll(idx, e);
      });
      // worker 崩溃退出（OOM / process.exit）不会触发 error：必须监听 exit，否则 run() 的 Promise 永久挂起
      w.on('exit', (code) => {
        if (this.closed || this.dead[idx]) return;
        const e = new Error(`entity-task worker 异常退出（code=${code}）`);
        this.dead[idx] = e;
        this.rejectAll(idx, e);
      });
      this.workers.push(w);
    }
  }

  static async create(opts: NodeParallelExecutorOptions): Promise<NodeParallelExecutor> {
    const size = Math.max(1, opts.size ?? Math.min(4, Math.max(1, availableParallelism() - 1)));
    const ex = new NodeParallelExecutor(size, opts.modulesEntry, opts.modulesConfig);
    // 预热：让每个 worker 先加载模块，避免第一次 run 把加载耗时算进并行段
    try {
      await Promise.all(ex.workers.map((w, i) => ex.call(i, { op: 'ping' })));
    } catch (err) {
      await ex.terminate().catch(() => {});
      throw err;
    }
    return ex;
  }

  private rejectAll(idx: number, err: Error): void {
    const list = this.waiters[idx];
    if (!list) return;
    for (const w of list.values()) w.reject(err);
    list.clear();
  }

  private call(wi: number, payload: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('NodeParallelExecutor 已关闭'));
    if (this.dead[wi]) return Promise.reject(this.dead[wi]!);
    return new Promise((resolve, reject) => {
      const rid = this.nextRid++;
      this.waiters[wi].set(rid, { resolve, reject });
      try {
        this.workers[wi].postMessage({ rid, ...payload });
      } catch (err) {
        this.waiters[wi].delete(rid);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async run(req: ParallelRunRequest): Promise<(EntityPatch | null)[]> {
    if (this.closed) throw new Error('NodeParallelExecutor 已关闭');
    const n = req.entities.length;
    if (n === 0) return [];
    const size = this.size;
    const chunkSize = Math.max(1, Math.ceil(n / size));
    const chunks: EntityView[][] = [];
    for (let i = 0; i < n; i += chunkSize) chunks.push(req.entities.slice(i, i + chunkSize));
    const replies = await Promise.all(
      chunks.map((entities, i) => this.call(i % size, { op: 'run', req: { ...req, entities } })),
    );
    const out: (EntityPatch | null)[] = [];
    for (const r of replies) {
      if (!Array.isArray(r)) throw new Error('entity-task-worker 返回的不是数组');
      out.push(...(r as (EntityPatch | null)[]));
    }
    if (out.length !== n) throw new Error(`NodeParallelExecutor 结果数不对：${out.length} ≠ ${n}`);
    return out;
  }

  async terminate(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.workers.forEach((w, i) => this.rejectAll(i, new Error('NodeParallelExecutor 已关闭')));
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}