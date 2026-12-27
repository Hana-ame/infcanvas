/**
 * gameplays/needs —— 需求衰减 + 吃/睡/闲逛种子卡 + 饥饿疲惫权重调制（v4 第一个真实玩法模块）。
 *
 * 从旧 `src/mods/packs/needs.ts` 迁来的第一块，原则不变：
 *  - 饥饿 / 疲惫不构成「必须吃 / 必须睡」的规则 —— 只通过 cardWeight 钩子推高对应系列的权重，抽不到就继续饿；
 *  - 需求衰减时间只走 `k.state.time`（tick dt），不读墙钟；
 *  - 衰减走「按实体并行」：`parallelTasks['needs.decay']` 是纯函数（只读实体视图 + params 里的 dt 与四个衰减率），
 *    系统 `needs.decay.sys` 声明 parallel + access，`await k.parallelForEach('pawn', 'needs.decay', …)`：
 *    不配 executor → 本线程内联串行；配 NodeParallelExecutor → worker 线程池跑同一份纯函数 —— 结果逐位一致
 *    （与 engine-parallel.test.ts 的约定相同；衰减本身不用随机，随机流参数保留只是守 parallelTasks 契约）。
 *  - 旧版依赖地图 / 寻路 / 火堆 / 棚屋的部分（睡觉卡「磁铁找火」、闲逛随机走格）尚未迁移 —— v4 还没有 world /
 *    寻路 / building 模块：这里只保留不依赖棋盘的行为（原地睡 = 旧 sleepRestWild 数值；闲逛只回一点心情），
 *    等 building/world 迁入后再按旧 needs.ts 的磁铁范式接「走到火边再睡」。
 *  - 旧版三种食物（熟食 meal / 肉 meat / 生食 food）是 cooking / hunting 迁入后的事：这里先只有 `food`。
 *
 * 契约映射（旧 → v4）：
 *  - 旧 `p.needs.{food,rest,mood,san}` → 实体字段 `needs: NeedsValues`（随实体走 → handoff 自动带走）
 *  - 旧 `ctx.stockpile.food` → 共享库存模块 `stockpile`（src/gameplays/stockpile；api.addFood / food 转发过去）
 * 插件解耦后（每个玩法只建在引擎上）：
 *  - 旧 `registerHook('cardWeight', …)` → k.extend(CARD_POINT.weightHooks, fn)（4 条逐条照搬，抽卡插件现取）
 *  - 旧 `registerCard(...)` → k.extend(CARD_POINT.cards, def)
 *  - 旧 `ctx.finishCard(p)` → finishCard(k, actorId)（引擎信号，抽卡插件订阅 → finish，结束当前卡，下一 tick 重抽）
 *  - 旧 `ctx.stockpile.food` → 契约库存端口 stockCount / stockTake / stockAdd（stockpile 插件挂了才生效）
 *  - 新棋子默认四维 → k.onSpawn('pawn', …)（引擎级生成钩子，不依赖 pawn 模块）
 *  - 旧 spawnPawn（生成鼠 + enroll）→ 归 pawn 基座模块（src/gameplays/pawn）；本模块只 `addSpawnHook`
 *    给新棋子补默认需求四维，不再自己 spawn / enroll（避免以后 pawn/combat/genetics 抢同一条命令）
 *  - 旧 `tuning.needs.*` → NeedsOptions 的默认值（与旧 src/sim/tuning/defaults/core.ts 同数）
 */
import type { EntityTaskFn, GameplayModule, Kernel, SystemDef } from '../../engine';
import {
  CARD_POINT,
  STOCK_FOOD,
  finishCard,
  stockAdd,
  stockCount,
  stockTake,
  type CardDef,
  type CardWeightHook,
} from '../contracts';

export const NEEDS_MODULE_ID = 'needs';

/** 需求四维：0..100，100 = 完全满足（与旧 src/sim/types.ts 的 Needs 同口径） */
export interface NeedsValues {
  food: number;
  rest: number;
  mood: number;
  san: number;
}

export interface NeedsOptions {
  foodDecay?: number;
  restDecay?: number;
  moodDecay?: number;
  sanDecay?: number;
  eatFoodGain?: number;
  eatMoodGain?: number;
  /** 原地睡的恢复速率 / 秒（旧 sleepRestWild；火旁睡 sleepRestNearFire 等火堆/建筑模块迁入后再接） */
  sleepRestWild?: number;
  /** 新鼠的初始需求（旧 sim.ts:141 = { food: 90, rest: 90, mood: 70, san: 90 }） */
  initialNeeds?: Partial<NeedsValues>;
}

/** 模块对外 API（k.api<NeedsApi>('needs') 取） */
export interface NeedsApi {
  needsOf(eid: number): NeedsValues | undefined;
  /** 测试 / 调试用：直接改需求（自动 clamp 到 0..100） */
  setNeeds(eid: number, patch: Partial<NeedsValues>): boolean;
  /** 往共享库存加粮 / 查现有口粮（转发到 stockpile 模块；初始库存用 stockpile 模块的 initial 选项） */
  addFood(n: number): void;
  food(): number;
}

const DEFAULTS = {
  foodDecay: 0.15,
  restDecay: 0.15,
  moodDecay: 0.05,
  sanDecay: 0.03,
  eatFoodGain: 40,
  eatMoodGain: 2,
  sleepRestWild: 3,
  initialNeeds: { food: 90, rest: 90, mood: 70, san: 90 } as NeedsValues,
};

export function clamp100(v: number): number {
  return v < 0 ? 0 : v > 100 ? 100 : v;
}

/**
 * 需求衰减纯函数（parallelTasks['needs.decay']）：worker 线程池与内联串行共用同一份。
 * 只依赖 (entity 只读视图, params{dt, rates}) —— 不用随机流（参数保留只为满足 EntityTaskFn 签名）。
 */
export const needsDecayTask: EntityTaskFn = (e, _rnd, params) => {
  const p = (params ?? {}) as { dt?: number; rates?: Partial<NeedsValues> };
  const dt = p.dt ?? 0;
  const r = p.rates ?? {};
  const cur = (e.needs ?? {}) as Partial<NeedsValues>;
  const next: NeedsValues = {
    food: clamp100((cur.food ?? 0) - (r.food ?? 0) * dt),
    rest: clamp100((cur.rest ?? 0) - (r.rest ?? 0) * dt),
    mood: clamp100((cur.mood ?? 0) - (r.mood ?? 0) * dt),
    san: clamp100((cur.san ?? 0) - (r.san ?? 0) * dt),
  };
  return { needs: next };
};

export function getNeeds(k: Kernel): NeedsApi {
  return k.api<NeedsApi>(NEEDS_MODULE_ID);
}

export function createNeedsModule(opts: NeedsOptions = {}): GameplayModule {
  const rates: NeedsValues = {
    food: opts.foodDecay ?? DEFAULTS.foodDecay,
    rest: opts.restDecay ?? DEFAULTS.restDecay,
    mood: opts.moodDecay ?? DEFAULTS.moodDecay,
    san: opts.sanDecay ?? DEFAULTS.sanDecay,
  };
  const eatFoodGain = opts.eatFoodGain ?? DEFAULTS.eatFoodGain;
  const eatMoodGain = opts.eatMoodGain ?? DEFAULTS.eatMoodGain;
  const sleepRestWild = opts.sleepRestWild ?? DEFAULTS.sleepRestWild;
  const initialNeeds: NeedsValues = { ...DEFAULTS.initialNeeds, ...(opts.initialNeeds ?? {}) };

  return {
    id: NEEDS_MODULE_ID,
    // 插件独立：requires 为空，不 import 别的玩法。
    //  - 卡 / 权重钩子 → 引擎扩展点（CARD_POINT，抽卡插件现取）
    //  - 吃/存粮 → 引擎可选端口（stockCount / stockTake / stockAdd；stockpile 没挂 = 没粮可吃）
    //  - 新棋子默认四维 → 引擎 onSpawn('pawn') 钩子
    parallelTasks: { 'needs.decay': needsDecayTask },

    setup(k: Kernel) {
      const stockFood = (): number => stockCount(k, STOCK_FOOD);
      /** 投稿一张卡到引擎扩展点（抽卡插件没挂 = 闲置，不抛错） */
      const registerCard = (card: CardDef): void => {
        k.extend(CARD_POINT.cards, card);
      };
      /** 投稿权重钩子到引擎扩展点 */
      const addWeightHook = (fn: CardWeightHook): void => {
        k.extend(CARD_POINT.weightHooks, fn);
      };

      // 新棋子默认带一份需求四维；spawnPawn 传进来的 needs（部分字段）覆盖默认值（旧 spawnPawn 的语义）
      k.onSpawn('pawn', (actor) => {
        const partial = (actor.needs ?? {}) as Partial<NeedsValues>;
        actor.needs = { ...initialNeeds, ...partial };
      });

      function needsOf(eid: number): NeedsValues | undefined {
        const e = k.entity(eid);
        return e ? (e.needs as NeedsValues | undefined) : undefined;
      }

      // ---- 系统：需求随时间衰减（按实体并行；内联 = worker 线程池，逐位一致） ----
      const decaySys: SystemDef = {
        id: 'needs.decay.sys',
        parallel: true,
        access: { reads: ['entity:pawn'], writes: ['entity:pawn'] },
        async update(kk, dt) {
          await kk.parallelForEach('pawn', 'needs.decay', { dt, rates }, { domain: 'needs.decay' });
        },
      };
      k.addSystem(decaySys);

      // ---- 权重钩子：需求只是权重输入（旧 4 条 registerHook('cardWeight') 逐条照搬） ----
      addWeightHook((actor, card) => {
        const n = actor.needs as NeedsValues | undefined;
        if (!n) return 1;
        if (card.series === 'eat') return n.food < 45 ? 4 : n.food < 55 ? 1.8 : 1;
        if (card.series === 'gather') return n.food < 45 ? 2.5 : n.food < 55 ? 1.4 : 1;
        return 1;
      });
      addWeightHook((actor, card) => {
        const n = actor.needs as NeedsValues | undefined;
        if (!n || card.series !== 'rest') return 1;
        return n.rest < 35 ? 5 : n.rest < 50 ? 2 : 1;
      });
      addWeightHook((actor, card) => {
        const n = actor.needs as NeedsValues | undefined;
        if (!n || n.mood >= 70) return 1;
        if (card.series === 'social') return 2; // 低落找同伴
        if (card.series === 'wander') return 1.5;
        return 1;
      });
      addWeightHook((actor, card) => {
        const n = actor.needs as NeedsValues | undefined;
        if (!n || n.san >= 40) return 1;
        // 崩溃边缘：不想打架、只想缩起来
        if (card.series === 'fight') return 0.5;
        if (card.series === 'rest') return 1.5;
        return 1;
      });

      // ---- 卡：闲逛（无活可干时的种子行为；v4 暂无棋盘，先只回一点心情） ----
      registerCard({
        id: 'wander',
        label: '闲逛',
        series: 'wander',
        weight: 3,
        duration: 3,
        action(actor, _kk, dt) {
          const n = actor.needs as NeedsValues | undefined;
          if (!n) return;
          n.mood = clamp100(n.mood + 0.5 * dt); // 散步的微小治愈（旧数值）
        },
      });

      // ---- 卡：吃东西（即时卡：吃一口 → 扣库存 → 回饱食 / 心情 → finish，下一 tick 重抽） ----
      registerCard({
        id: 'eat',
        label: '吃东西',
        series: 'eat',
        weight: 8,
        duration: 4,
        condition: (actor) => {
          const n = actor.needs as NeedsValues | undefined;
          return !!n && n.food < 95 && stockFood() > 0;
        },
        action(actor) {
          const n = actor.needs as NeedsValues | undefined;
          if (!n) return;
          if (!stockTake(k, STOCK_FOOD, 1)) {
            finishCard(k, actor.id);
            return;
          }
          n.food = clamp100(n.food + eatFoodGain);
          n.mood = clamp100(n.mood + eatMoodGain);
          finishCard(k, actor.id);
        },
      });

      // ---- 卡：睡觉（旧版「磁铁找火」需 world/building 模块；先原地睡，数值 = 旧 sleepRestWild） ----
      registerCard({
        id: 'sleep',
        label: '睡觉',
        series: 'rest',
        weight: 6,
        duration: 10,
        condition: (actor) => {
          const n = actor.needs as NeedsValues | undefined;
          return !!n && n.rest < 70;
        },
        action(actor, _kk, dt) {
          const n = actor.needs as NeedsValues | undefined;
          if (!n) return;
          n.rest = clamp100(n.rest + sleepRestWild * dt);
          if (n.rest >= 98) finishCard(k, actor.id); // 睡饱即醒
        },
      });

      // ---- 命令：addFood 归 stockpile 模块；生成 / 销毁棋子命令（spawnPawn）归 pawn 基座模块 ----

      // ---- API ----
      const api: NeedsApi = {
        needsOf,
        setNeeds(eid, patch) {
          const n = needsOf(eid);
          if (!n) return false;
          if (typeof patch.food === 'number') n.food = clamp100(patch.food);
          if (typeof patch.rest === 'number') n.rest = clamp100(patch.rest);
          if (typeof patch.mood === 'number') n.mood = clamp100(patch.mood);
          if (typeof patch.san === 'number') n.san = clamp100(patch.san);
          return true;
        },
        addFood(n: number) {
          stockAdd(k, STOCK_FOOD, n);
        },
        food: () => stockFood(),
      };
      k.provide(NEEDS_MODULE_ID, api);
    },
  };
}