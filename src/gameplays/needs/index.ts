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
 *  - 旧 `ctx.stockpile.food` → 本模块 slice `needs` 的 `{ food }`（随 snapshot 走；api.addFood / food 读写）
 *  - 旧 `registerHook('cardWeight', …)` → `getCardDraw(k).addWeightHook(…)`（4 条逐条照搬）
 *  - 旧 `registerCard(...)` → `getCardDraw(k).register(...)`
 *  - 旧 `ctx.finishCard(p)` → card-draw 新增的 `finish(actorId)`（结束当前卡，下一 tick 重抽）
 *  - 旧 `tuning.needs.*` → NeedsOptions 的默认值（与旧 src/sim/tuning/defaults/core.ts 同数）
 */
import type { Entity, EntityTaskFn, GameplayModule, Kernel, SystemDef } from '../../engine';
import { getCardDraw } from '../card-draw';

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
  /** 聚落初始食物库存 */
  initialFood?: number;
}

export interface SpawnPawnFields {
  name?: string;
  needs?: Partial<NeedsValues>;
}

/** 模块对外 API（k.api<NeedsApi>('needs') 取） */
export interface NeedsApi {
  /** 生成一只鼠（带 needs 字段并自动 enroll 进抽卡） */
  spawnPawn(fields?: SpawnPawnFields): Entity;
  needsOf(eid: number): NeedsValues | undefined;
  /** 测试 / 调试用：直接改需求（自动 clamp 到 0..100） */
  setNeeds(eid: number, patch: Partial<NeedsValues>): boolean;
  addFood(n: number): void;
  food(): number;
}

interface NeedsSlice {
  food: number;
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
    requires: ['card-draw'],
    parallelTasks: { 'needs.decay': needsDecayTask },

    setup(k: Kernel) {
      const cd = getCardDraw(k);
      const stock = k.slice<NeedsSlice>(NEEDS_MODULE_ID, () => ({ food: opts.initialFood ?? 0 }));

      function spawnPawn(fields: SpawnPawnFields = {}): Entity {
        const needs: NeedsValues = { ...initialNeeds, ...(fields.needs ?? {}) };
        const e = k.spawn('pawn', { name: fields.name ?? '鼠', needs });
        cd.enroll(e.id);
        return e;
      }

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
      cd.addWeightHook((actor, card) => {
        const n = actor.needs as NeedsValues | undefined;
        if (!n) return 1;
        if (card.series === 'eat') return n.food < 45 ? 4 : n.food < 55 ? 1.8 : 1;
        if (card.series === 'gather') return n.food < 45 ? 2.5 : n.food < 55 ? 1.4 : 1;
        return 1;
      });
      cd.addWeightHook((actor, card) => {
        const n = actor.needs as NeedsValues | undefined;
        if (!n || card.series !== 'rest') return 1;
        return n.rest < 35 ? 5 : n.rest < 50 ? 2 : 1;
      });
      cd.addWeightHook((actor, card) => {
        const n = actor.needs as NeedsValues | undefined;
        if (!n || n.mood >= 70) return 1;
        if (card.series === 'social') return 2; // 低落找同伴
        if (card.series === 'wander') return 1.5;
        return 1;
      });
      cd.addWeightHook((actor, card) => {
        const n = actor.needs as NeedsValues | undefined;
        if (!n || n.san >= 40) return 1;
        // 崩溃边缘：不想打架、只想缩起来
        if (card.series === 'fight') return 0.5;
        if (card.series === 'rest') return 1.5;
        return 1;
      });

      // ---- 卡：闲逛（无活可干时的种子行为；v4 暂无棋盘，先只回一点心情） ----
      cd.register({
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
      cd.register({
        id: 'eat',
        label: '吃东西',
        series: 'eat',
        weight: 8,
        duration: 4,
        condition: (actor) => {
          const n = actor.needs as NeedsValues | undefined;
          return !!n && n.food < 95 && stock.food > 0;
        },
        action(actor) {
          const n = actor.needs as NeedsValues | undefined;
          if (!n) return;
          if (stock.food <= 0) {
            cd.finish(actor.id);
            return;
          }
          stock.food -= 1;
          n.food = clamp100(n.food + eatFoodGain);
          n.mood = clamp100(n.mood + eatMoodGain);
          cd.finish(actor.id);
        },
      });

      // ---- 卡：睡觉（旧版「磁铁找火」需 world/building 模块；先原地睡，数值 = 旧 sleepRestWild） ----
      cd.register({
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
          if (n.rest >= 98) cd.finish(actor.id); // 睡饱即醒
        },
      });

      // ---- 命令：spawnPawn / addFood（给服务器 / Sequencer 的 TickCommand 用：target 某 shard） ----
      k.onCommand('spawnPawn', (kk, args) => {
        spawnPawn({
          name: typeof args.name === 'string' ? args.name : undefined,
          needs: args.needs && typeof args.needs === 'object' ? (args.needs as Partial<NeedsValues>) : undefined,
        });
      });
      k.onCommand('addFood', (_kk, args) => {
        const n = Number(args.n);
        if (Number.isFinite(n)) stock.food += n;
      });

      // ---- API ----
      const api: NeedsApi = {
        spawnPawn,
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
          stock.food += n;
        },
        food: () => stock.food,
      };
      k.provide(NEEDS_MODULE_ID, api);
    },
  };
}