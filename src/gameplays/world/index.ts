/**
 * gameplays/world —— 最小世界基座：棋子坐标 + 资源点（浆果丛 / 树）+ 采空再生 + 直线走位。
 *
 * 为什么先做这个（迁 gathering 的前置）：
 *  - 旧 gathering 是「磁铁范式」：condition 看感知半径内有没有资源点（决定这张卡进不进候选池），
 *    action 里不在旁边就先走过去（旧版 A* 寻路），到位再每 tick 采 1 份（旧 world.takeOne）。
 *  - v4 还没有地图 / 障碍 / 寻路；这轮先落**最小可玩版**：资源点是实体（kind='feature'，带坐标与储量），
 *    棋子在实体字段 `pos = {x, y}` 上直线走位（没有障碍与地形）。等 world 的地形/寻路迁入后再替换
 *    moveToward 的实现，卡片的 condition/action 写法不变。
 *  - 未迁（注明）：无限确定性地形（fBm/水/岩/丘陵）、多格特征（2×2 树）、区块 64×64 索引、A* / HPA*、
 *    营地射程（maxForageDist，靠火堆建筑，building 迁入后再接）、避让 avoidFeat（无寻路就无「够不着」）。
 *
 * 做什么：
 *  1. 棋子出生补默认 `pos = {x: 0, y: 0}`（pawn.addSpawnHook；spawnPawn 显式传 pos 则用传的）
 *  2. 资源点实体 `feature`：`{ type: 'berry' | 'tree', x, y, amount, maxAmount, regrowSec, regrowAt }`
 *     - `regrowAt = -1` 表示没在再生；采到 0 份时记 `regrowAt = now + regrowSec`
 *  3. 系统 `world.regrow.sys`：到点的资源点回满（旧 world.harvestRegenSec = 90s）
 *  4. api：addFeature / features / nearestFeature / takeOne / moveToward
 *  5. 选项 initialFeatures：开局撒点（用 slice 的 seeded 标记只做一次 —— 快照续跑 / 副本重建不重复撒）
 */
import type { Entity, GameplayModule, Kernel, SystemDef } from '../../engine';
import { getPawn } from '../pawn';

export const WORLD_MODULE_ID = 'world';

export type FeatureType = 'berry' | 'tree';

export interface Pos {
  x: number;
  y: number;
}

export interface FeatureInit {
  type: FeatureType;
  x: number;
  y: number;
  /** 储量（缺省用 defaultAmount：浆果 4 / 树 5） */
  amount?: number;
  /** 采空后再生秒数（缺省用模块选项 regrowSec = 90；0 = 不再生） */
  regrowSec?: number;
}

export interface WorldOptions {
  /** 开局撒点（只在世界第一次创建时执行） */
  initialFeatures?: readonly FeatureInit[];
  /** 资源点采空后的默认再生秒数（旧 world.harvestRegenSec = 90） */
  regrowSec?: number;
  /** 未指定 amount 时的默认储量 */
  defaultAmount?: Partial<Record<FeatureType, number>>;
}

export interface WorldApi {
  addFeature(type: FeatureType, x: number, y: number, opts?: { amount?: number; regrowSec?: number }): Entity;
  /** 全部资源点（可按类型过滤，按生成序） */
  features(type?: FeatureType): readonly Entity[];
  /**
   * 半径 maxRadius 内、还有储量（amount > 0）的最近资源点；没有返回 null。
   * 平手时取 id 小的（确定性）；距离用 Math.hypot，与坐标同口径。
   */
  nearestFeature(type: FeatureType, x: number, y: number, maxRadius: number): Entity | null;
  /**
   * 朝 (tx, ty) 直线走至多 maxDist 格（原地改 actor.pos；actor 没有 pos 就先补 {0,0}）。
   * 返回走完这一步后离目标的剩余距离（0 = 已到）。
   */
  moveToward(actor: Entity, tx: number, ty: number, maxDist: number): number;
  /** 从资源点采 1 份：无效 / 已采空返回 -1；否则返回剩余份数（到 0 时开始再生倒计时） */
  takeOne(featureId: number): number;
}

interface WorldState {
  /** 开局撒点只做一次：新世界 slice 初始为 false → setup 里撒完置 true；快照续跑时 slice 已存在 → 不会再撒 */
  seeded: boolean;
}

const DEFAULT_AMOUNT: Record<FeatureType, number> = { berry: 4, tree: 5 };

export function getWorld(k: Kernel): WorldApi {
  return k.api<WorldApi>(WORLD_MODULE_ID);
}

export function posOf(actor: Entity): Pos {
  const p = actor.pos as Pos | undefined;
  return p && typeof p.x === 'number' && typeof p.y === 'number' ? p : { x: 0, y: 0 };
}

export function createWorldModule(opts: WorldOptions = {}): GameplayModule {
  const defaultRegrowSec = opts.regrowSec ?? 90;
  const defaultAmount: Record<FeatureType, number> = {
    berry: opts.defaultAmount?.berry ?? DEFAULT_AMOUNT.berry,
    tree: opts.defaultAmount?.tree ?? DEFAULT_AMOUNT.tree,
  };
  const initialFeatures = opts.initialFeatures ?? [];

  return {
    id: WORLD_MODULE_ID,
    requires: ['pawn'],

    setup(k: Kernel) {
      const pawn = getPawn(k);
      const state = k.slice<WorldState>(WORLD_MODULE_ID, () => ({ seeded: false }));

      // 新棋子默认站在原点；spawnPawn 显式传了 pos 就不动它
      pawn.addSpawnHook((actor) => {
        if (!actor.pos) actor.pos = { x: 0, y: 0 };
      });

      function addFeature(
        type: FeatureType,
        x: number,
        y: number,
        o: { amount?: number; regrowSec?: number } = {},
      ): Entity {
        const amount = o.amount ?? defaultAmount[type];
        const regrowSec = o.regrowSec ?? defaultRegrowSec;
        return k.spawn('feature', {
          type,
          x,
          y,
          amount,
          maxAmount: amount,
          regrowSec,
          regrowAt: -1,
        });
      }

      // 开局撒点：只在 slice 首次创建时做一次（快照续跑 / 副本重建 slice 已在 → seeded=true → 不重复撒）
      if (!state.seeded) {
        for (const f of initialFeatures) addFeature(f.type, f.x, f.y, { amount: f.amount, regrowSec: f.regrowSec });
        state.seeded = true;
      }

      const regrowSys: SystemDef = {
        id: 'world.regrow.sys',
        update(kk: Kernel) {
          const now = kk.state.time;
          for (const f of kk.entities('feature')) {
            const amount = Number(f.amount);
            const regrowAt = Number(f.regrowAt);
            if (amount <= 0 && regrowAt >= 0 && now >= regrowAt) {
              f.amount = Number(f.maxAmount);
              f.regrowAt = -1;
            }
          }
        },
      };
      k.addSystem(regrowSys);

      const api: WorldApi = {
        addFeature,
        features(type?: FeatureType) {
          if (type === undefined) return k.entities('feature');
          return k.entities('feature').filter((e) => e.type === type);
        },
        nearestFeature(type, x, y, maxRadius) {
          let best: Entity | null = null;
          let bestD = Infinity;
          for (const f of k.entities('feature')) {
            if (f.type !== type) continue;
            if (!(Number(f.amount) > 0)) continue;
            const d = Math.hypot(Number(f.x) - x, Number(f.y) - y);
            if (d > maxRadius) continue;
            if (d < bestD || (d === bestD && best !== null && f.id < best.id)) {
              bestD = d;
              best = f;
            }
          }
          return best;
        },
        moveToward(actor, tx, ty, maxDist) {
          if (!actor.pos) actor.pos = { x: 0, y: 0 };
          const pos = actor.pos as Pos;
          const dx = tx - pos.x;
          const dy = ty - pos.y;
          const d = Math.hypot(dx, dy);
          const step = Math.max(0, maxDist);
          if (d <= step || d === 0) {
            pos.x = tx;
            pos.y = ty;
            return 0;
          }
          pos.x += (dx / d) * step;
          pos.y += (dy / d) * step;
          return d - step;
        },
        takeOne(featureId) {
          const f = k.entity(featureId);
          if (!f || f.kind !== 'feature') return -1;
          const amount = Number(f.amount);
          if (!(amount > 0)) return -1;
          const left = amount - 1;
          f.amount = left;
          const regrowSec = Number(f.regrowSec);
          if (left <= 0 && regrowSec > 0) f.regrowAt = k.state.time + regrowSec;
          return Math.max(0, left);
        },
      };
      k.provide(WORLD_MODULE_ID, api);
    },
  };
}