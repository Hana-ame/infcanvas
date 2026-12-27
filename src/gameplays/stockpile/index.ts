/**
 * gameplays/stockpile —— 共享库存（旧 ctx.stockpile 的 v4 落点）：聚落资源一本账。
 *
 * 为什么要单独一个模块（而不是让每个玩法各自存一份）：
 *  - 采集（野果 → food、砍树 → wood）、吃饭（扣 food）、以后烹饪/建造都要读写**同一本账**；
 *  - 库存是「分区（shard）级」状态：一个 shard 一份 slice，随快照走；跨分片调拨是以后的事。
 *
 * 做什么（就这几件）：
 *  1. slice `stockpile` = `{ counts: Record<key, number> }`（JSON 可序列化，进 stateHash）
 *  2. api：add / count / take（够扣才扣）
 *  3. 全局命令：`addFood`（{ n } → food，兼容可玩页旧按钮）、`addStock`（{ key, n } 通用）
 *
 * 不做什么：库存怎么花（吃 / 造 / 烤）归各玩法；这里只记数。
 */
import type { GameplayModule, Kernel } from '../../engine';

export const STOCKPILE_MODULE_ID = 'stockpile';

/** 常用库存键（旧 contracts.ts 的 K_STOCK_*） */
export const STOCK_FOOD = 'food';
export const STOCK_WOOD = 'wood';

export interface StockpileOptions {
  /** 初始库存（开局口粮等）：只在 slice 首次创建时生效（读档 / 快照续跑不会重复加） */
  initial?: Record<string, number>;
}

export interface StockpileApi {
  /** 加 n 份（n 可负、可小数；非有限数忽略） */
  add(key: string, n: number): void;
  /** 现有份数（没有这个键 = 0） */
  count(key: string): number;
  /** 够 n 份才扣，返回是否扣成（不够 = false，库存不变） */
  take(key: string, n: number): boolean;
}

interface StockpileState {
  counts: Record<string, number>;
}

export function getStockpile(k: Kernel): StockpileApi {
  return k.api<StockpileApi>(STOCKPILE_MODULE_ID);
}

export function createStockpileModule(opts: StockpileOptions = {}): GameplayModule {
  const initial = { ...(opts.initial ?? {}) };
  return {
    id: STOCKPILE_MODULE_ID,
    setup(k: Kernel) {
      const state = k.slice<StockpileState>(STOCKPILE_MODULE_ID, () => ({ counts: { ...initial } }));

      const add = (key: string, n: number): void => {
        if (typeof key !== 'string' || key === '' || !Number.isFinite(n) || n === 0) return;
        state.counts[key] = (state.counts[key] ?? 0) + n;
      };

      // 命令 addFood / addStock（服务器 / Sequencer 的 TickCommand：target 某 shard）
      k.onCommand('addFood', (_kk, args) => {
        const n = Number(args.n);
        if (Number.isFinite(n)) add(STOCK_FOOD, n);
      });
      k.onCommand('addStock', (_kk, args) => {
        if (typeof args.key !== 'string') return;
        const n = Number(args.n);
        if (Number.isFinite(n)) add(args.key, n);
      });

      const api: StockpileApi = {
        add,
        count: (key) => state.counts[key] ?? 0,
        take(key, n) {
          if (!Number.isFinite(n) || n < 0) return false;
          const cur = state.counts[key] ?? 0;
          if (cur < n) return false;
          state.counts[key] = cur - n;
          return true;
        },
      };
      k.provide(STOCKPILE_MODULE_ID, api);
    },
  };
}