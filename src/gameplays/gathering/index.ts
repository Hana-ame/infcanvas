/**
 * gameplays/gathering —— 采集（旧 src/mods/packs/gathering.ts 的第一块迁移）：采野果 → 食物，砍树 → 木材。
 *
 * 插件纪律（每个玩法只建在引擎上，可任意叠）：
 *  - requires 为空；只 import 引擎（../../engine）与公共契约（../contracts），不 import 别的玩法。
 *  - 两张卡通过引擎扩展点 k.extend(CARD_POINT.cards, …) 投稿给抽卡插件（抽卡没挂 = 投稿闲置，不抛错）。
 *  - 世界 / 库存通过引擎 tryApi 的可选端口（worldOf / stockAdd）现取；没挂就降级：
 *    没 world → 条件不成立 / 动作收工；没 stockpile → 采集照跑但入库为无操作。
 *  - 结束当前卡走契约助手 finishCard(k, actorId)（引擎信号，抽卡插件订阅）。
 *
 * 旧包语义（照搬，数值同旧 tuning）：
 *  - 无任务队列：谁抽到卡谁来干；两鼠同时盯一丛浆果就一起采 —— 拥挤与竞争是涌现。
 *  - 工作 = 走到目标旁 + 每 tick 采 1 份入库；采空进入再生冷却（world.takeOne）。
 *  - 磁铁范式（旧版 2026-10-06 订正后的写法，本游戏踩过 5 次的坑）：
 *      condition 用**感知半径**（gathering.senseRadius = 10：看得见就值得抽上），
 *      action 里离目标 > workRadius（1.5 格）就用 world.moveToward 走过去，到位才采。
 *    若 condition 与到位判定共用一个贴身半径，鼠群一迁移，资源点就永远不在候选池 → 死卡。
 *
 * 对照旧实现（未迁 / 改写，写明）：
 *  - 旧 ctx.setPath（A* / HPA*，避水岩障碍）→ 本轮 v4 无地形/障碍，world.moveToward 直线走（速度 = 旧 pawn.speed 4.5 格/s）
 *  - 旧 2×2 大树（到占地矩形距离 ≤1.5）→ v4 资源点按点算（到 (x,y) 距离 ≤1.5）
 *  - 旧「营地射程」maxForageDist（靠最近火堆建筑，防鼠群无限扩散）→ building 模块未迁，暂缺
 *  - 旧「避让 avoidFeat 30s」（寻路不可达时拉黑目标）→ 无寻路就无「看得见够不着」，暂缺
 *  - 旧 stockpile[K_STOCK_FOOD / K_STOCK_WOOD] → 契约库存端口（stockAdd(k, 'food' | 'wood', 1)）
 *  - 旧 action 里读 ctx.time / finishCard → k.state.time / finishCard(k, actor.id)
 */
import type { Entity, GameplayModule, Kernel } from '../../engine';
import {
  CARD_POINT,
  STOCK_FOOD,
  STOCK_WOOD,
  finishCard,
  posOf,
  stockAdd,
  worldOf,
  type CardDef,
  type FeatureType,
} from '../contracts';

export const GATHERING_MODULE_ID = 'gathering';

export interface GatheringOptions {
  /** 磁铁半径 / 候选池感知半径（旧 tuning.gathering.senseRadius = 10） */
  magnetRadius?: number;
  /** 伸手可及距离：离资源点多近才算「到位开干」（旧 gather workRadius = 1.5） */
  workRadius?: number;
  /** 走路速度 格 / 秒（旧 tuning.pawn.speed = 4.5） */
  moveSpeed?: number;
}

const DEFAULTS = { magnetRadius: 10, workRadius: 1.5, moveSpeed: 4.5 };

export function createGatheringModule(opts: GatheringOptions = {}): GameplayModule {
  const magnetRadius = opts.magnetRadius ?? DEFAULTS.magnetRadius;
  const workRadius = opts.workRadius ?? DEFAULTS.workRadius;
  const moveSpeed = opts.moveSpeed ?? DEFAULTS.moveSpeed;

  return {
    id: GATHERING_MODULE_ID,

    setup(k: Kernel) {
      /** 两张采集卡共享的工作循环：不在目标旁 → 走过去；在旁 → 采 1 份入库；采空 / 目标没了 → 收工重抽 */
      function work(actor: Entity, ftype: FeatureType, stockKey: string, dt: number): void {
        const world = worldOf(k);
        if (!world) {
          finishCard(k, actor.id); // 世界插件没挂：无事可干，收工
          return;
        }
        const pos = posOf(actor);
        const f = world.nearestFeature(ftype, pos.x, pos.y, magnetRadius);
        if (!f) {
          finishCard(k, actor.id); // 目标没了（被别人采光 / 进再生冷却）：收工，下回合重抽
          return;
        }
        const fx = Number(f.x);
        const fy = Number(f.y);
        const d = Math.hypot(fx - pos.x, fy - pos.y);
        if (d > workRadius) {
          world.moveToward(actor, fx, fy, moveSpeed * dt); // 路上：本 tick 只走路
          return;
        }
        const left = world.takeOne(f.id);
        if (left < 0) {
          finishCard(k, actor.id); // 恰好失效（竞态 / 冷却）：下回合重抽
          return;
        }
        stockAdd(k, stockKey, 1); // 共享库存插件没挂 → 无操作（不抛错）
        if (left === 0) finishCard(k, actor.id); // 采空：收工
      }

      /** 投稿一张卡到引擎扩展点（抽卡插件现取；抽卡没挂 = 闲置在那里） */
      const contributeCard = (card: CardDef): void => {
        k.extend(CARD_POINT.cards, card);
      };

      // ---- 卡：采野果（→ 食物；旧 weight 10 / duration 8s / series gather） ----
      contributeCard({
        id: 'gather_berry',
        label: '采野果',
        series: 'gather',
        weight: 10,
        duration: 8,
        condition: (actor) => {
          const world = worldOf(k);
          if (!world) return false;
          const pos = posOf(actor);
          return world.nearestFeature('berry', pos.x, pos.y, magnetRadius) !== null;
        },
        action: (actor, _kk, dt) => work(actor, 'berry', STOCK_FOOD, dt),
      });

      // ---- 卡：砍树（→ 木材；旧 weight 9 / duration 6s / series wood） ----
      contributeCard({
        id: 'chop_tree',
        label: '砍树',
        series: 'wood',
        weight: 9,
        duration: 6,
        condition: (actor) => {
          const world = worldOf(k);
          if (!world) return false;
          const pos = posOf(actor);
          return world.nearestFeature('tree', pos.x, pos.y, magnetRadius) !== null;
        },
        action: (actor, _kk, dt) => work(actor, 'tree', STOCK_WOOD, dt),
      });
    },
  };
}