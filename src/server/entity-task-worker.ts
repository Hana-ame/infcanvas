/**
 * server/entity-task-worker.ts —— NodeParallelExecutor 的 worker：按实体并行纯函数任务的执行端。
 *
 * 启动时（workerData.modulesEntry）加载玩法模块 → 收集所有模块的 parallelTasks（taskId → 纯函数）。
 * 收 { rid, op:'run', req: ParallelRunRequest } → 对 req.entities 逐个跑
 *   fn(entity, entityRndStream(seed, tick, domain, eid), params)
 * → 回 { rid, ok:true, result: patches }（与 req.entities 等长）。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { entityRndStream, type EntityPatch, type EntityTaskFn, type ParallelRunRequest } from '../engine';
import { loadWorkerModules } from './worker-modules';

interface InitData {
  modulesEntry: string;
  modulesConfig?: unknown;
}

const port = parentPort!;
let tasks: Map<string, EntityTaskFn> | null = null;
let loading: Promise<Map<string, EntityTaskFn>> | null = null;

function ensureTasks(): Promise<Map<string, EntityTaskFn>> {
  if (tasks) return Promise.resolve(tasks);
  if (!loading) {
    loading = (async () => {
      const data = workerData as InitData;
      const modules = await loadWorkerModules(data.modulesEntry, { shardId: null, config: data.modulesConfig ?? null });
      const map = new Map<string, EntityTaskFn>();
      for (const m of modules) {
        for (const [id, fn] of Object.entries(m.parallelTasks ?? {})) map.set(id, fn);
      }
      tasks = map;
      return map;
    })();
  }
  return loading;
}

port.on('message', async (msg: { rid: number; op: string; req?: ParallelRunRequest }) => {
  try {
    // ping = 预热：只加载模块任务表
    if (msg.op === 'ping') {
      await ensureTasks();
      port.postMessage({ rid: msg.rid, ok: true, result: true });
      return;
    }
    if (msg.op !== 'run' || !msg.req) throw new Error(`未知 op：${msg.op}`);
    const map = await ensureTasks();
    const fn = map.get(msg.req.taskId);
    if (!fn) throw new Error(`并行任务未注册：${msg.req.taskId}`);
    const { seed, tick, domain, entities, params } = msg.req;
    const patches: (EntityPatch | null)[] = entities.map((e) =>
      fn(e, entityRndStream(seed, tick, domain, e.id as number), params),
    );
    port.postMessage({ rid: msg.rid, ok: true, result: patches });
  } catch (err) {
    port.postMessage({ rid: msg.rid, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});