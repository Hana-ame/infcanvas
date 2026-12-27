/**
 * gameplays/contracts.ts —— 玩法插件之间的「公共契约」薄层（不是玩法、不注册任何系统/命令/状态）。
 *
 * 为什么需要它：
 *  - 每个玩法插件只建在引擎（src/engine）上：`requires` 为空，不 import 别的玩法目录。
 *  - 玩法之间要协作（谁贡献一张卡、谁读共享库存、谁让棋子结束当前卡）时，只通过：
 *      1) 引擎 extend()/extensions() 的命名扩展点（卡表 / 权重钩子 …）← 这里定义点名与类型
 *      2) 引擎 onSignal()/signal() 的命名信号（结束当前卡 / 棋子已生成 …）← 这里定义信号名与助手
 *      3) 引擎 tryApi() 的可选端口（共享库存 / 世界）← 这里定义最小端口接口与降级助手
 *  - 所以插件可以任意子集、任意顺序叠：提供方没挂时，消费方降级（不抛错）；挂上就生效。
 */
import type { Entity, Kernel } from '../engine';

// ======================= 抽卡插件公开的契约 =======================

export interface CardDef {
  id: string;
  label: string;
  /** 系列词汇（旧 SER_* 约定：gather / build / eat / heal …）：权重钩子与特质乘数按它命中 */
  series: string;
  /** 基础权重（≥0）。最终权重 = base × ∏ weightHook × (0.5 + 有效熟练度/100) */
  weight: number;
  /** 承诺秒数；缺省用模块选项 defaultDurationSec（旧 tuning.pawn.defaultCardSec = 4） */
  duration?: number;
  /** 不满足 = 本轮不可抽（候选过滤）。可以读写棋盘（actor 的字段 + k 任意查询） */
  condition?: (actor: Entity, k: Kernel) => boolean;
  /** 卡期内每 tick 调一次（承诺的那一 tick 也会调）。action 自己声明路径/结算，重复执行安全 */
  action?: (actor: Entity, k: Kernel, dt: number) => void;
}

/** 权重乘数钩子：返回 ≥0 的乘数（旧 registerHook('cardWeight')） */
export type CardWeightHook = (actor: Entity, card: CardDef, k: Kernel) => number;

/** 承诺前闸：任一返回 false → 这张卡被否决，落回 `_stun` */
export type CardBeforeCommitHook = (actor: Entity, card: CardDef, k: Kernel) => boolean;

export type CardEndReason = 'expired' | 'replaced' | 'unenroll' | 'vetoed' | 'finished';
export type CardEndHook = (actor: Entity, card: CardDef, reason: CardEndReason, k: Kernel) => void;

/** 抽卡闸：任一返回 false → 本 tick 不抽（也不结束旧卡） */
export type CardDrawGate = (actor: Entity, k: Kernel) => boolean;

/** 抽卡插件读取的命名扩展点（贡献方用 k.extend(CARD_POINT.xxx, item) 投稿） */
export const CARD_POINT = {
  cards: 'card-draw.cards',
  weightHooks: 'card-draw.weightHooks',
  beforeCommit: 'card-draw.beforeCommit',
  onEnd: 'card-draw.onEnd',
  drawGates: 'card-draw.drawGates',
} as const;

/** 跨插件命名信号（k.onSignal / k.signal） */
export const SIGNAL = {
  /** 结束 actor 当前卡（card-draw 订阅；等价旧 finishCard） */
  cardFinish: 'card-draw.finish',
  /** 一只棋子已通过 pawn.spawnPawn 生成（card-draw 订阅并 enroll 进抽卡） */
  pawnSpawned: 'pawn.spawned',
} as const;

/** 让 actor 结束当前卡（下一 tick 重抽）；没有订阅 card-draw 时自动无操作 */
export function finishCard(k: Kernel, actorId: number): void {
  k.signal(SIGNAL.cardFinish, actorId);
}

// ======================= 共享库存端口（stockpile 插件提供） =======================

/** 常用库存键（旧 contracts.ts 的 K_STOCK_*） */
export const STOCK_FOOD = 'food';
export const STOCK_WOOD = 'wood';

/** stockpile 插件对外的最小端口（api id = 'stockpile'） */
export interface StockpilePort {
  /** 加 n 份（n 可负、可小数；非有限数忽略） */
  add(key: string, n: number): void;
  /** 现有份数（没有这个键 = 0） */
  count(key: string): number;
  /** 够 n 份才扣，返回是否扣成（不够 = false，库存不变） */
  take(key: string, n: number): boolean;
}

export const STOCKPILE_API_ID = 'stockpile';

export function stockOf(k: Kernel): StockpilePort | undefined {
  return k.tryApi<StockpilePort>(STOCKPILE_API_ID);
}

/** 共享库存读数（stockpile 没挂 = 0） */
export function stockCount(k: Kernel, key: string): number {
  return stockOf(k)?.count(key) ?? 0;
}

/** 往共享库存加（stockpile 没挂 = 无操作） */
export function stockAdd(k: Kernel, key: string, n: number): void {
  stockOf(k)?.add(key, n);
}

/** 从共享库存扣（stockpile 没挂 = 扣失败 false） */
export function stockTake(k: Kernel, key: string, n: number): boolean {
  return stockOf(k)?.take(key, n) ?? false;
}

// ======================= 世界端口（world 插件提供） =======================

export type FeatureType = 'berry' | 'tree';

export interface Pos {
  x: number;
  y: number;
}

/** 取实体坐标（没有 pos 字段 = 原点） */
export function posOf(actor: Entity): Pos {
  const p = actor.pos as Pos | undefined;
  return p && typeof p.x === 'number' && typeof p.y === 'number' ? p : { x: 0, y: 0 };
}

/** world 插件对外的最小端口（api id = 'world'；采集等玩法只用这三件事） */
export interface WorldPort {
  /** 半径 maxRadius 内、还有储量（amount > 0）的最近资源点；没有返回 null */
  nearestFeature(type: FeatureType, x: number, y: number, maxRadius: number): Entity | null;
  /** 朝 (tx, ty) 直线走至多 maxDist 格，返回走完这一步后离目标的剩余距离 */
  moveToward(actor: Entity, tx: number, ty: number, maxDist: number): number;
  /** 从资源点采 1 份：无效 / 已采空返回 -1；否则返回剩余份数 */
  takeOne(featureId: number): number;
}

export const WORLD_API_ID = 'world';

export function worldOf(k: Kernel): WorldPort | undefined {
  return k.tryApi<WorldPort>(WORLD_API_ID);
}