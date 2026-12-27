/**
 * gameplays/card-draw —— 抽卡玩法：只做抽卡。
 *
 * 做什么（就这六件）：
 *  1. 卡注册表             register / card / cards
 *  2. 权重管线             base × ∏ weightHook × (0.5 + 有效熟练度 / 100)
 *  3. 候选过滤 + 轮盘赌     condition 通过且权重 > 0 的卡里按权重抽 1 张（随机用无状态 k.rand('card-draw.draw', actor.id)：
 *                           只跟 seed/tick/角色 id 有关，别的角色 enroll/迁移/销毁都不会让它的抽卡序列偏移）
 *  4. 承诺与到期           cardId / busyUntil / uses / 熟练度，每 tick 调 action，到期重抽
 *  5. 熟练度惰性衰减        读时按 (now - 上次触碰时间) × decay 折算，O(1)、不遍历
 *  6. 兜底卡 `_stun`        无候选 / 全被否决时的引擎安全网（权重 0、无动作）
 *
 * 不做什么（全部由别的玩法用钩子/注册表贡献，本模块零知识）：
 *  - 任何一张具体卡：26 张卡由各自玩法 register（这里只有 `_stun`）
 *  - 需求 / 特质 / 饥饿 → addWeightHook
 *  - 抽中时要预占的资源（旧 systems.ts 里 heal 的草药预留特判）→ addBeforeCommit + addOnEnd
 *  - 「被玩家命令接管，暂时别抽」 → addDrawGate
 *  - 移动 / 冷却 / 攻击 / 寻路 → 各玩法自己的 system（旧 stepPawn 里的 atkCd/moveStep 不再归抽卡）
 *
 * 对照旧实现（为什么要这么切）：
 *  - 旧 src/sim/systems.ts 的 stepPawn 在抽卡内核里写死了 `card.id === 'heal'` 的草药预留
 *    （tryReserveHerb / releaseHerbReservation，写 scratch['medicine.herbReserved.<eid>']）——
 *    抽卡内核因此知道了 medicine 包、heal 卡、草药键。新写法里 medicine 模块自己注册
 *    addBeforeCommit（不够料就返回 false → 落回 _stun）与 addOnEnd（卡结束归还预留）。
 *  - 旧 src/sim/cards.ts 用模块级 scratchCandidates / scratchWeights 缓冲，并要求「drawCard
 *    必须同步非重入」；这里每次用局部数组，不共享缓冲（先保正确，热点真到了再谈复用）。
 *  - 旧 behavior 还顺手推进 atkCd / interactCd / moveStep —— 那是棋子层的活，不是抽卡；
 *    本模块只「抽、承诺、调 action、到期」。
 */
import type { Entity, GameplayModule, Kernel, SystemDef } from '../../engine';
import {
  CARD_POINT,
  SIGNAL,
  type CardBeforeCommitHook,
  type CardDef,
  type CardDrawGate,
  type CardEndHook,
  type CardEndReason,
  type CardWeightHook,
} from '../contracts';

// 卡定义与钩子类型归公共契约（contracts.ts），这里原样再导出，保证既有引用（测试 / 页面）不变
export type { CardBeforeCommitHook, CardDef, CardDrawGate, CardEndHook, CardEndReason, CardWeightHook };

/** 熟练度账本：v = 值（0..masteryCap），t = 上次触碰的 time（惰性衰减的锚点）。随 state 走 */
export interface MasteryEntry {
  v: number;
  t: number;
}

/** 单个 actor 的抽卡账本（存在 card-draw 的 state 条目里，随存档） */
export interface CardActorState {
  cardId: string | null;
  busyUntil: number;
  uses: Record<string, number>;
  mastery: Record<string, MasteryEntry>;
}

export const CARD_DRAW_MODULE_ID = 'card-draw';

export interface CardDrawOptions {
  /** 卡 duration 缺省时的承诺秒数（旧 tuning.pawn.defaultCardSec） */
  defaultDurationSec?: number;
  /** 每触碰一次熟练度 +（旧 masteryGain = 1.5） */
  masteryGain?: number;
  /** 久不用的熟练度惰性衰减 / 秒（旧 masteryDecayPerSec = 0.02） */
  masteryDecayPerSec?: number;
  /** 熟练度上限（旧 100） */
  masteryCap?: number;
}

/** 模块对外 API（k.api<CardDrawApi>('card-draw') 取） */
export interface CardDrawApi {
  register(card: CardDef): void;
  card(id: string): CardDef | undefined;
  cards(): readonly CardDef[];
  addWeightHook(fn: CardWeightHook): void;
  addBeforeCommit(fn: CardBeforeCommitHook): void;
  addOnEnd(fn: CardEndHook): void;
  addDrawGate(fn: CardDrawGate): void;
  /** 把实体纳入抽卡（同一条实体可以反复调，幂等）。返回值就是它的账本对象 */
  enroll(actorId: number): CardActorState;
  /** 退出抽卡：先对当前卡发 onEnd('unenroll')，再删账本 */
  unenroll(actorId: number): void;
  actor(actorId: number): CardActorState | undefined;
  effectiveMastery(actorId: number, cardId: string): number;
  cardWeight(actorId: number, cardId: string): number;
  /** 调试/测试口：强制一张卡（对旧卡发 onEnd('replaced')，走同一份 beforeCommit 闸与 commit） */
  forceCard(actorId: number, cardId: string): boolean;
  /**
   * 提前结束当前卡（旧 sim 的 finishCard；「吃一口就完事」这类即时卡用）：
   * 对旧卡发 onEnd('finished')，busyUntil 拨到当前时刻 → 下一 tick 立刻重抽。当前无卡返回 false。
   */
  finish(actorId: number): boolean;
  /** 只跑「候选 + 权重 + 轮盘」：不 commit、不调钩子、不写熟练度。无候选返回 null（同一 tick 同一角色结果是同一个） */
  draw(actorId: number): CardDef | null;
}

/** card-draw 的持久状态岛（k.slice('card-draw')）：全部可 JSON 序列化 */
interface CardDrawState {
  /** 纳入抽卡的实体 id，按 enroll 顺序（= 每 tick 的处理顺序 = 确定性） */
  order: number[];
  /** 实体 id → 账本 */
  actors: Record<number, CardActorState>;
}

export function getCardDraw(k: Kernel): CardDrawApi {
  return k.api<CardDrawApi>(CARD_DRAW_MODULE_ID);
}

/**
 * 创建抽卡玩法模块。返回的模块对象无内部状态 —— 同一对象可以挂到多个 Kernel 上
 * （每个 Kernel 的 setup 各自新建注册表/钩子/状态岛，互不串味）。
 */
export function createCardDrawModule(opts: CardDrawOptions = {}): GameplayModule {
  const defaultDurationSec = opts.defaultDurationSec ?? 4;
  const masteryGain = opts.masteryGain ?? 1.5;
  const masteryDecayPerSec = opts.masteryDecayPerSec ?? 0.02;
  const masteryCap = opts.masteryCap ?? 100;

  return {
    id: CARD_DRAW_MODULE_ID,
    setup(k: Kernel) {
      // ---- 注册表与钩子：都是「代码注册面」，每次 setup 都重新建（不进 state） ----
      const state = k.slice<CardDrawState>(CARD_DRAW_MODULE_ID, () => ({ order: [], actors: {} }));
      const cards: CardDef[] = [];
      const cardMap = new Map<string, CardDef>();
      const weightHooks: CardWeightHook[] = [];
      const beforeCommitHooks: CardBeforeCommitHook[] = [];
      const endHooks: CardEndHook[] = [];
      const drawGates: CardDrawGate[] = [];

      /** 引擎安全网：无候选 / 全被否决时的兜底卡。不是玩法内容（权重 0、无动作） */
      const STUN: CardDef = { id: '_stun', label: '愣住', series: '_none', weight: 0 };

      function register(card: CardDef): void {
        if (cardMap.has(card.id)) throw new Error(`卡已存在：${card.id}`);
        if (!(card.weight >= 0) || !Number.isFinite(card.weight)) {
          throw new Error(`卡 ${card.id} 的基础权重必须是 ≥0 的有限数：${card.weight}`);
        }
        cardMap.set(card.id, card);
        cards.push(card);
      }
      register(STUN);

      // ---- 插件扩展点：别的玩法模块只 import 引擎/契约，用 k.extend(CARD_POINT.xxx, …) 投稿 ----
      // 现取（不缓存）：先挂后挂都生效，模块按任意顺序叠都能装配。
      const extCards = (): readonly CardDef[] => k.extensions<CardDef>(CARD_POINT.cards);
      const allCards = (): CardDef[] => {
        const ext = extCards();
        return ext.length === 0 ? cards : [...cards, ...ext];
      };
      const findCard = (id: string): CardDef | undefined => cardMap.get(id) ?? extCards().find((c) => c.id === id);

      // ---- 熟练度（惰性衰减：读时折算，O(1)） ----
      function effectiveMastery(a: CardActorState, cardId: string, time: number): number {
        const e = a.mastery[cardId];
        if (!e) return 0;
        return Math.max(0, e.v - masteryDecayPerSec * Math.max(0, time - e.t));
      }

      function touchMastery(a: CardActorState, cardId: string, time: number): void {
        const next = Math.min(masteryCap, effectiveMastery(a, cardId, time) + masteryGain);
        a.mastery[cardId] = { v: next, t: time };
      }

      // ---- 权重管线：基础 × 钩子 × 熟练度因子（顺序固定，可解释可测试） ----
      function weightOf(actor: Entity, a: CardActorState, card: CardDef): number {
        let w = card.weight;
        for (const hook of weightHooks) w *= hook(actor, card, k);
        for (const hook of k.extensions<CardWeightHook>(CARD_POINT.weightHooks)) w *= hook(actor, card, k);
        w *= 0.5 + effectiveMastery(a, card.id, k.state.time) / 100;
        return Number.isFinite(w) ? Math.max(0, w) : 0;
      }

      // ---- 抽：候选过滤 → 权重 → 轮盘赌 ----
      function drawFor(actor: Entity, a: CardActorState): CardDef | null {
        // 局部数组：不共享缓冲（旧 cards.ts 的模块级 scratch 要求「drawCard 同步非重入」）
        const cands: CardDef[] = [];
        const ws: number[] = [];
        let total = 0;
        for (const c of allCards()) {
          if (c.condition && !c.condition(actor, k)) continue;
          const w = weightOf(actor, a, c);
          if (!(w > 0)) continue;
          cands.push(c);
          ws.push(w);
          total += w;
        }
        if (cands.length === 0 || !(total > 0)) return null;
        // 无状态随机：按 (seed, tick, 域, actor.id) 取值 —— 与别的角色、enroll 顺序、handoff 无关，别人怎么动都不偏自己的序列。
        // 同一角色同一 tick 重复调用拿到同一个数（draw() 只是预览；behavior 里每个角色每 tick 至多抽一次）
        let r = k.rand('card-draw.draw', actor.id) * total;
        for (let i = 0; i < cands.length; i++) {
          r -= ws[i];
          if (r <= 0) return cands[i];
        }
        return cands[cands.length - 1]; // 浮点兜底：必返一张已算过的
      }

      function commit(a: CardActorState, card: CardDef): void {
        a.cardId = card.id;
        a.busyUntil = k.state.time + (card.duration ?? defaultDurationSec);
        a.uses[card.id] = (a.uses[card.id] ?? 0) + 1;
        touchMastery(a, card.id, k.state.time);
      }

      /** 结束当前卡并通知 onEnd 钩子（先把 cardId 置空再回调：钩子里重入读到的是「无卡」） */
      function endCurrent(actor: Entity, a: CardActorState, reason: CardEndReason): void {
        if (a.cardId === null) return;
        const c = findCard(a.cardId);
        a.cardId = null;
        if (c) {
          for (const h of endHooks) h(actor, c, reason, k);
          for (const h of k.extensions<CardEndHook>(CARD_POINT.onEnd)) h(actor, c, reason, k);
        }
      }

      /** 走一遍 beforeCommit 钩子；返回被否决的卡（null = 通过）。否决时对 onEnd 发 'vetoed' */
      function gateCommit(actor: Entity, card: CardDef): boolean {
        const vetoed = (): void => {
          for (const eh of endHooks) eh(actor, card, 'vetoed', k);
          for (const eh of k.extensions<CardEndHook>(CARD_POINT.onEnd)) eh(actor, card, 'vetoed', k);
        };
        for (const h of beforeCommitHooks) {
          if (!h(actor, card, k)) {
            vetoed();
            return false;
          }
        }
        for (const h of k.extensions<CardBeforeCommitHook>(CARD_POINT.beforeCommit)) {
          if (!h(actor, card, k)) {
            vetoed();
            return false;
          }
        }
        return true;
      }

      // 实体被销毁（despawn / parallelForEach 的 $remove）：摘掉它的抽卡账本，别留僵尸数据。
      // handoff 迁出时 handoffOut 已先把账本摘走并打包，这里查不到就跳过（迁入后抽卡账本照旧恢复）。
      k.onDespawn((e) => {
        const a = state.actors[e.id];
        if (!a) return;
        endCurrent(e, a, 'unenroll');
        delete state.actors[e.id];
        state.order = state.order.filter((x) => x !== e.id);
      });

      // ---- 唯一的系统：抽卡（旧 behavior / stepPawn 的纯抽卡部分） ----
      const behavior: SystemDef = {
        id: 'card-draw.behavior',
        update(kk: Kernel, dt: number): void {
          const now = kk.state.time;
          for (const id of state.order) {
            const a = state.actors[id];
            if (!a) continue;
            const actor = kk.entity(id);
            if (!actor) continue; // 实体已消失：等它的 owner 调 unenroll
            const gateOpen =
              drawGates.every((g) => g(actor, kk)) &&
              k.extensions<CardDrawGate>(CARD_POINT.drawGates).every((g) => g(actor, kk));
            if (now >= a.busyUntil && gateOpen) {
              if (a.cardId !== null) endCurrent(actor, a, 'expired');
              let picked = drawFor(actor, a);
              if (picked && !gateCommit(actor, picked)) picked = null; // 被否决 → 落回 _stun
              commit(a, picked ?? STUN);
            }
            if (a.cardId !== null) {
              const cur = findCard(a.cardId);
              if (!cur) {
                // 卡被移除/缺失：安全落地，下一 tick 重抽
                a.cardId = null;
                a.busyUntil = now;
              } else {
                cur.action?.(actor, kk, dt);
              }
            }
          }
        },
      };

      // ---- API ----
      const api: CardDrawApi = {
        register,
        card: (id) => findCard(id),
        cards: () => allCards(),
        addWeightHook: (fn) => {
          weightHooks.push(fn);
        },
        addBeforeCommit: (fn) => {
          beforeCommitHooks.push(fn);
        },
        addOnEnd: (fn) => {
          endHooks.push(fn);
        },
        addDrawGate: (fn) => {
          drawGates.push(fn);
        },
        enroll(actorId: number): CardActorState {
          const existing = state.actors[actorId];
          if (existing) return existing;
          const a: CardActorState = { cardId: null, busyUntil: 0, uses: {}, mastery: {} };
          state.actors[actorId] = a;
          state.order.push(actorId);
          return a;
        },
        unenroll(actorId: number): void {
          const a = state.actors[actorId];
          if (!a) return;
          const actor = k.entity(actorId);
          if (actor) endCurrent(actor, a, 'unenroll');
          else a.cardId = null;
          delete state.actors[actorId];
          state.order = state.order.filter((x) => x !== actorId);
        },
        actor: (actorId) => state.actors[actorId],
        effectiveMastery: (actorId, cardId) => {
          const a = state.actors[actorId];
          return a ? effectiveMastery(a, cardId, k.state.time) : 0;
        },
        cardWeight: (actorId, cardId) => {
          const actor = k.entity(actorId);
          const a = state.actors[actorId];
          const card = findCard(cardId);
          if (!actor || !a || !card) return 0;
          return weightOf(actor, a, card);
        },
        forceCard(actorId: number, cardId: string): boolean {
          const actor = k.entity(actorId);
          const a = state.actors[actorId];
          const card = findCard(cardId);
          if (!actor || !a || !card) return false;
          if (a.cardId !== null) endCurrent(actor, a, 'replaced');
          if (!gateCommit(actor, card)) {
            a.busyUntil = k.state.time; // 下一 tick 走正常抽卡
            return false;
          }
          commit(a, card);
          return true;
        },
        finish(actorId: number): boolean {
          const actor = k.entity(actorId);
          const a = state.actors[actorId];
          if (!actor || !a || a.cardId === null) return false;
          endCurrent(actor, a, 'finished');
          a.busyUntil = k.state.time; // 下一 tick：now >= busyUntil → 重抽
          return true;
        },
        draw: (actorId) => {
          const actor = k.entity(actorId);
          const a = state.actors[actorId];
          if (!actor || !a) return null;
          return drawFor(actor, a);
        },
      };

      k.addSystem(behavior);
      k.provide(CARD_DRAW_MODULE_ID, api);

      // ---- 引擎信号接入：别的玩法不 import 本模块，只通过引擎信号协作 ----
      // 1) 结束当前卡：契约助手 finishCard(k, actorId) → signal('card-draw.finish', actorId)
      k.onSignal(SIGNAL.cardFinish, (actorId) => api.finish(Number(actorId)));
      // 2) 棋子生成（pawn.spawnPawn 发 signal('pawn.spawned', actor)）→ 自动纳入抽卡
      k.onSignal(SIGNAL.pawnSpawned, (actor) => {
        const e = actor as Entity | undefined;
        if (e && typeof e.id === 'number') api.enroll(e.id);
      });
    },

    /** 实体迁出（handoff 第一步）：把该 actor 的抽卡状态打包，并从源 shard 的队列/actor 表摘除；没 enroll 过则无状态可带 */
    handoffOut(k: Kernel, eid: number): unknown {
      const state = k.slice<CardDrawState>(CARD_DRAW_MODULE_ID, () => ({ order: [], actors: {} }));
      const a = state.actors[eid];
      if (!a) return undefined;
      const orderIndex = state.order.indexOf(eid);
      delete state.actors[eid];
      state.order = state.order.filter((x) => x !== eid);
      return { actor: JSON.parse(JSON.stringify(a)), orderIndex };
    },

    /** 实体迁入（handoff 第二步）：恢复 actor 状态，并尽量回到原队列位置（orderIndex 夹取到当前长度） */
    handoffIn(k: Kernel, eid: number, data: unknown): void {
      const state = k.slice<CardDrawState>(CARD_DRAW_MODULE_ID, () => ({ order: [], actors: {} }));
      const pack = data as { actor: CardActorState; orderIndex: number };
      state.actors[eid] = JSON.parse(JSON.stringify(pack.actor)) as CardActorState;
      if (!state.order.includes(eid)) {
        const at = Math.max(0, Math.min(state.order.length, pack.orderIndex ?? state.order.length));
        state.order.splice(at, 0, eid);
      }
    },
  };
}