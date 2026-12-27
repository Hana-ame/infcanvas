/**
 * gameplays/needs/worker-entry.ts —— needs 的 worker 入口（WorkerCluster / NodeParallelExecutor 的 modulesEntry）。
 *
 * worker 里不能传模块对象（函数不能 structuredClone）→ 只传入口文件 + JSON 配置，worker 侧自己重建同构模块：
 * default 导出 ({ shardId, config }) => GameplayModule[]。
 */
import type { GameplayModule } from '../../engine';
import { createCardDrawModule } from '../card-draw';
import { createPawnModule } from '../pawn';
import { createNeedsModule, type NeedsOptions } from './index';

export default function needsWorkerEntry(ctx: { shardId: string | null; config: unknown }): GameplayModule[] {
  const cfg = (ctx.config ?? {}) as { needs?: NeedsOptions } | null;
  return [createCardDrawModule(), createPawnModule(), createNeedsModule(cfg?.needs ?? {})];
}