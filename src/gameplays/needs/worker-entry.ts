/**
 * gameplays/needs/worker-entry.ts —— 演示世界（抽卡 + 棋子 + 库存 + 世界 + 需求 + 采集 + 塔防 + 回合制战棋）的 worker 入口。
 *
 * worker 里不能传模块对象（函数不能 structuredClone）→ 只传入口文件 + JSON 配置，worker 侧自己重建同构模块：
 * default 导出 ({ shardId, config }) => GameplayModule[]。
 * 浏览器侧（scripts/demo-playable-page.html）按同一份模块表 + 同一份 config 建副本（同构）。
 */
import type { GameplayModule } from '../../engine';
import { createCardDrawModule } from '../card-draw';
import { createGatheringModule, type GatheringOptions } from '../gathering';
import { createPawnModule } from '../pawn';
import { createStockpileModule, type StockpileOptions } from '../stockpile';
import { createTowerDefenseModule, type TowerDefenseOptions } from '../tower-defense';
import { createTurnTacticsModule, type TurnTacticsOptions } from '../turn-tactics';
import { createWorldModule, type WorldOptions } from '../world';
import { createNeedsModule, type NeedsOptions } from './index';

/** 演示世界的配置（JSON）：分块给各模块的选项 */
export interface PlayConfig {
  needs?: NeedsOptions;
  stockpile?: StockpileOptions;
  world?: WorldOptions;
  gathering?: GatheringOptions;
  towerDefense?: TowerDefenseOptions;
  turnTactics?: TurnTacticsOptions;
}

export default function needsWorkerEntry(ctx: { shardId: string | null; config: unknown }): GameplayModule[] {
  const cfg = (ctx.config ?? {}) as PlayConfig | null;
  return [
    createCardDrawModule(),
    createPawnModule(),
    createStockpileModule(cfg?.stockpile ?? {}),
    createWorldModule(cfg?.world ?? {}),
    createNeedsModule(cfg?.needs ?? {}),
    createGatheringModule(cfg?.gathering ?? {}),
    createTowerDefenseModule(cfg?.towerDefense ?? {}),
    createTurnTacticsModule(cfg?.turnTactics ?? {}),
  ];
}