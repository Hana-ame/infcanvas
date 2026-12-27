/**
 * server/worker-modules.ts —— 在 worker 线程里重建玩法模块。
 *
 * worker_threads 不能收函数（只能 structuredClone 数据），所以主线程不传模块对象，
 * 只传「模块入口文件 + 纯 JSON 配置」：入口文件 default 导出
 *   ({ shardId, config }) => GameplayModule[] | Promise<GameplayModule[]>
 * worker 与主线程各自调同一个入口 build 出「同构」的模块（同样的 id / 系统 / 任务表）。
 */
import { pathToFileURL } from 'node:url';
import type { GameplayModule } from '../engine';

export interface WorkerModulesContext {
  /** shard id（实体任务 worker 没有 shard 概念，传 null） */
  shardId: string | null;
  config: unknown;
}

export type WorkerModulesFactory = (ctx: WorkerModulesContext) => GameplayModule[] | Promise<GameplayModule[]>;

export async function loadWorkerModules(entry: string, ctx: WorkerModulesContext): Promise<GameplayModule[]> {
  const url = entry.startsWith('file:') ? entry : pathToFileURL(entry).href;
  const mod = (await import(url)) as { default?: unknown; createWorkerModules?: unknown };
  const fn = (typeof mod.default === 'function' ? mod.default : mod.createWorkerModules) as WorkerModulesFactory | undefined;
  if (typeof fn !== 'function') {
    throw new Error(`modulesEntry 没有 default 导出函数（{ shardId, config } => GameplayModule[]）：${entry}`);
  }
  const out = await fn(ctx);
  if (!Array.isArray(out)) throw new Error(`modulesEntry 的 default 导出必须返回模块数组：${entry}`);
  return out;
}