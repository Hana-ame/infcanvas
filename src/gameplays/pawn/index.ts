/**
 * gameplays/pawn —— 棋子（pawn）生命周期基座：生成 / 销毁 / 纳入抽卡 / 生成钩子。
 *
 * 为什么单独拆出来（Gemini 评审 P1-1 提到的越界点）：
 *  - needs 模块之前顺手注册了全局命令 `spawnPawn` 并负责 `k.spawn('pawn')` + `cd.enroll(e.id)`。
 *    以后 pawn / combat / genetics 等模块迁进来，谁都想「生成一只棋子」，命令归属立刻打架。
 *  - 现在生成棋子的唯一出口在这里；needs 等模块只挂 `addSpawnHook` 给新棋子补自己的默认字段
 *    （例如 needs 的初始四维），不碰生成流程本身。
 *
 * 做什么（就这几件）：
 *  1. spawnPawn(fields)：k.spawn('pawn', {...默认字段, ...fields}) → enroll 进抽卡 → 按注册序跑生成钩子
 *  2. despawnPawn(eid)：k.despawn(eid)（card-draw 的 onDespawn 钩子会顺手清它的抽卡账本）
 *  3. pawns()：当前存活的棋子（生成序）
 *  4. addSpawnHook(fn)：别的模块在这里给新棋子补默认字段
 *  5. 全局命令 `spawnPawn`（args 直接当字段：{ name?, needs? … }）—— 服务器 / Sequencer 的白名单命令
 *
 * 不做什么：需求衰减、抽卡规则、权重、具体卡 —— 全部在各自玩法模块里。
 * 也不认识别的玩法插件：生成后只发引擎信号 SIGNAL.pawnSpawned（抽卡插件自己订阅来 enroll）。
 */
import type { Entity, GameplayModule, Kernel } from '../../engine';
import { SIGNAL } from '../contracts';

export const PAWN_MODULE_ID = 'pawn';

export interface PawnOptions {
  /** 新棋子的默认字段（合并顺序：默认字段 < spawnPawn 传入字段；各玩法再在 addSpawnHook 里补自己的默认值） */
  initialFields?: Record<string, unknown>;
  /** 新棋子的默认名字（旧 sim.spawnPawn / needs 的 '鼠'） */
  defaultName?: string;
}

/** 生成钩子：pawn 已 spawn、已 enroll 进抽卡之后调用（模块在这里给新棋子补默认字段，如 needs 的初始四维） */
export type PawnSpawnHook = (actor: Entity, k: Kernel) => void;

/** 模块对外 API（k.api<PawnApi>('pawn') 取） */
export interface PawnApi {
  /** 生成一只棋子：spawn('pawn', 字段) → enroll 进抽卡 → 跑生成钩子 */
  spawnPawn(fields?: Record<string, unknown>): Entity;
  /** 销毁棋子；抽卡账本由 card-draw 的 onDespawn 钩子清掉。棋子不存在返回 false */
  despawnPawn(eid: number): boolean;
  /** 当前存活的棋子（生成序） */
  pawns(): readonly Entity[];
  /** 注册生成钩子（模块 setup 时调用，按注册序执行） */
  addSpawnHook(fn: PawnSpawnHook): void;
}

export function getPawn(k: Kernel): PawnApi {
  return k.api<PawnApi>(PAWN_MODULE_ID);
}

/** 创建棋子生命周期模块。返回的模块对象无内部状态 —— 同一对象可挂多个 Kernel（setup 各自新建钩子表） */
export function createPawnModule(opts: PawnOptions = {}): GameplayModule {
  const initialFields = { ...(opts.initialFields ?? {}) };
  const defaultName = opts.defaultName ?? '鼠';

  return {
    id: PAWN_MODULE_ID,
    // 插件独立：不 requires 任何别的玩法（抽卡插件挂了会订阅 SIGNAL.pawnSpawned 自动 enroll；没挂也能生成棋子）
    setup(k: Kernel) {
      const spawnHooks: PawnSpawnHook[] = [];

      function spawnPawn(fields: Record<string, unknown> = {}): Entity {
        // k.spawn 里会跑引擎级 onSpawn('pawn') 钩子（world/needs 等插件挂的默认字段）
        const e = k.spawn('pawn', { ...initialFields, name: defaultName, ...fields });
        // 引擎信号：订阅方（card-draw）把棋子纳入抽卡；没订阅 = 无操作
        k.signal(SIGNAL.pawnSpawned, e);
        for (const h of spawnHooks) h(e, k);
        return e;
      }

      // 命令 spawnPawn：args 直接当字段（服务器 / Sequencer 的 TickCommand：target 某 shard）
      k.onCommand('spawnPawn', (_kk, args) => {
        spawnPawn({ ...(args as Record<string, unknown>) });
      });

      const api: PawnApi = {
        spawnPawn,
        despawnPawn: (eid) => k.despawn(eid),
        pawns: () => k.entities('pawn'),
        addSpawnHook: (fn) => {
          spawnHooks.push(fn);
        },
      };
      k.provide(PAWN_MODULE_ID, api);
    },
  };
}