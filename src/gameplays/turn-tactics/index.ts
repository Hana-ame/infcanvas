/**
 * gameplays/turn-tactics —— 回合制战棋（第二个非 RimWorld 流派玩法插件）：证明同一套引擎原语也服务回合制/网格战棋。
 *
 * 插件纪律（和其余玩法完全同款）：
 *  - 只 import 引擎（../../engine），requires 为空；不认抽卡 / 棋子 / 需求 / 库存 / 世界 / 采集 / 塔防。
 *  - 自己带 slice `turn-tactics`（回合数 / 轮到谁 / 胜者）与一类实体 `ttUnit`：
 *      { team: 'player'|'enemy', x, y, hp, maxHp, atk, move, range }
 *  - 一个系统 `turn-tactics.enemy.sys`：只在轮到敌方时跑，按实体 id 顺序让每个敌人走位（贪心靠近，坐标平手按 y 再 x）并攻击射程内目标；全部行动完切回玩家并回合 +1。
 *  - 命令 `ttMove` { unitId, x, y }、`ttAttack` { unitId, targetId }、`ttEndTurn` {}、`ttReset` {}。
 *  - 全同步、全确定性（不读墙钟、不用 Math.random）；快照续跑 / 多副本对账逐位一致。
 */
import type { Entity, GameplayModule, Kernel, SystemDef } from '../../engine';

export const TURN_TACTICS_MODULE_ID = 'turn-tactics';

export interface TurnTacticsOptions {
  /** 棋盘边长（坐标 0..size-1，默认 6） */
  size?: number;
  playerHp?: number;
  playerAtk?: number;
  /** 玩家每回合可走的曼哈顿距离（默认 2） */
  playerMove?: number;
  /** 玩家攻击距离（曼哈顿，默认 2） */
  playerRange?: number;
  enemyHp?: number;
  enemyAtk?: number;
  /** 敌人每回合可走的曼哈顿距离（默认 1） */
  enemyMove?: number;
  /** 敌人攻击距离（曼哈顿，默认 1） */
  enemyRange?: number;
}

export type TurnTacticsTurn = 'player' | 'enemy' | 'over';

export interface TurnTacticsState {
  round: number;
  turn: TurnTacticsTurn;
  winner: 'player' | 'enemy' | null;
}

export interface TurnTacticsApi {
  /** 当前状态副本（改它不影响内部） */
  state(): TurnTacticsState;
  /** 全部存活单位（棋盘坐标） */
  units(): readonly Entity[];
  /** 找玩家单位（没死的话） */
  hero(): Entity | undefined;
  /** 玩家单位可走到的空格（曼哈顿距离 ≤ move，不穿墙/不重叠；按 y 再 x 排序） */
  reachable(unitId: number): Array<{ x: number; y: number }>;
  /** 玩家走一步（移动后轮到敌方） */
  move(unitId: number, x: number, y: number): boolean;
  /** 玩家攻击一个敌人（击杀或未击杀都会轮到敌方；清场则直接胜利） */
  attack(unitId: number, targetId: number): boolean;
  /** 玩家结束本回合（跳过行动，轮到敌方） */
  endTurn(): boolean;
  /** 清场重开：清掉所有单位，重新摆在初始位置 */
  reset(): void;
}

const DEFAULTS = {
  size: 6,
  playerHp: 12,
  playerAtk: 4,
  playerMove: 2,
  playerRange: 2,
  enemyHp: 5,
  enemyAtk: 2,
  enemyMove: 1,
  enemyRange: 1,
};

const TEAM_PLAYER = 'player';
const TEAM_ENEMY = 'enemy';

export function getTurnTactics(k: Kernel): TurnTacticsApi {
  return k.api<TurnTacticsApi>(TURN_TACTICS_MODULE_ID);
}

export function createTurnTacticsModule(opts: TurnTacticsOptions = {}): GameplayModule {
  const cfg = { ...DEFAULTS, ...opts };
  const size = Math.max(3, Math.floor(cfg.size));

  return {
    id: TURN_TACTICS_MODULE_ID,

    setup(k: Kernel) {
      const state = k.slice<TurnTacticsState>(TURN_TACTICS_MODULE_ID, () => ({
        round: 1,
        turn: 'player',
        winner: null,
      }));

      function inBounds(x: number, y: number): boolean {
        return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < size && y < size;
      }

      function playerHero(): Entity | undefined {
        const list = k.entities('ttUnit').filter((u) => u.team === TEAM_PLAYER);
        list.sort((a, b) => a.id - b.id);
        return list[0];
      }

      function enemyUnits(): Entity[] {
        const list = k.entities('ttUnit').filter((u) => u.team === TEAM_ENEMY);
        list.sort((a, b) => a.id - b.id);
        return list;
      }

      function occupiedByOther(x: number, y: number, selfId: number): boolean {
        for (const u of k.entities('ttUnit')) {
          if (u.id === selfId) continue;
          if (Number(u.x) === x && Number(u.y) === y) return true;
        }
        return false;
      }

      function spawnUnit(team: 'player' | 'enemy', x: number, y: number, hp: number, atk: number, move: number, range: number): Entity {
        return k.spawn('ttUnit', {
          team,
          x,
          y,
          hp,
          maxHp: hp,
          atk,
          move,
          range,
        });
      }

      function reset(): void {
        for (const u of [...k.entities('ttUnit')]) k.despawn(u.id);
        state.round = 1;
        state.turn = 'player';
        state.winner = null;
        spawnUnit(TEAM_PLAYER, 0, 0, cfg.playerHp, cfg.playerAtk, cfg.playerMove, cfg.playerRange);
        spawnUnit(TEAM_ENEMY, size - 1, size - 1, cfg.enemyHp, cfg.enemyAtk, cfg.enemyMove, cfg.enemyRange);
        spawnUnit(TEAM_ENEMY, size - 1, 0, cfg.enemyHp, cfg.enemyAtk, cfg.enemyMove, cfg.enemyRange);
      }

      // 只有全新开局的空世界才摆初始三单位；读档续跑（快照里已带 ttUnit）原样续上，不重摆
      if (k.entities('ttUnit').length === 0) reset();

      function dist(ax: number, ay: number, bx: number, by: number): number {
        return Math.abs(ax - bx) + Math.abs(ay - by);
      }

      function reachable(unitId: number): Array<{ x: number; y: number }> {
        const u = k.entity(unitId);
        if (!u || u.kind !== 'ttUnit' || u.team !== TEAM_PLAYER) return [];
        const startX = Number(u.x);
        const startY = Number(u.y);
        const maxSteps = Number(u.move);
        const seen = new Set<string>([startX + ',' + startY]);
        const out: Array<{ x: number; y: number }> = [];
        let frontier: Array<[number, number, number]> = [[startX, startY, 0]];
        const dirs = [
          [0, -1],
          [0, 1],
          [-1, 0],
          [1, 0],
        ];
        while (frontier.length > 0) {
          const next: Array<[number, number, number]> = [];
          for (const [x, y, d] of frontier) {
            for (const [dx, dy] of dirs) {
              const nx = x + dx;
              const ny = y + dy;
              if (d >= maxSteps || !inBounds(nx, ny)) continue;
              const key = nx + ',' + ny;
              if (seen.has(key)) continue;
              if (occupiedByOther(nx, ny, unitId)) continue;
              seen.add(key);
              out.push({ x: nx, y: ny });
              next.push([nx, ny, d + 1]);
            }
          }
          frontier = next;
        }
        out.sort((a, b) => a.y - b.y || a.x - b.x);
        return out;
      }

      function finishPlayerAction(): void {
        if (enemyUnits().length === 0) {
          state.turn = 'over';
          state.winner = 'player';
          return;
        }
        state.turn = TEAM_ENEMY;
      }

      function move(unitId: number, x: number, y: number): boolean {
        if (state.turn !== TEAM_PLAYER) return false;
        const u = k.entity(unitId);
        if (!u || u.kind !== 'ttUnit' || u.team !== TEAM_PLAYER) return false;
        if (!inBounds(x, y)) return false;
        if (occupiedByOther(x, y, unitId)) return false;
        const d = dist(Number(u.x), Number(u.y), x, y);
        if (d <= 0 || d > Number(u.move)) return false;
        u.x = x;
        u.y = y;
        finishPlayerAction();
        return true;
      }

      function attack(unitId: number, targetId: number): boolean {
        if (state.turn !== TEAM_PLAYER) return false;
        const u = k.entity(unitId);
        const target = k.entity(targetId);
        if (!u || !target || u.kind !== 'ttUnit' || target.kind !== 'ttUnit') return false;
        if (u.team !== TEAM_PLAYER || target.team !== TEAM_ENEMY) return false;
        const d = dist(Number(u.x), Number(u.y), Number(target.x), Number(target.y));
        if (d > Number(u.range)) return false;
        const hp = Number(target.hp) - Number(u.atk);
        target.hp = hp;
        if (hp <= 0) k.despawn(target.id);
        finishPlayerAction();
        return true;
      }

      function endTurn(): boolean {
        if (state.turn !== TEAM_PLAYER) return false;
        finishPlayerAction();
        return true;
      }

      // ---- 系统：敌方回合（按实体 id 顺序逐个行动；全确定） ----
      const enemySys: SystemDef = {
        id: 'turn-tactics.enemy.sys',
        update(kk: Kernel) {
          if (state.turn !== TEAM_ENEMY) return;
          const hero = playerHero();
          if (!hero) {
            state.turn = 'over';
            state.winner = TEAM_ENEMY;
            return;
          }
          const enemies = enemyUnits();
          for (const e of enemies) {
            const h = playerHero();
            if (!h) {
              state.turn = 'over';
              state.winner = TEAM_ENEMY;
              return;
            }
            let ex = Number(e.x);
            let ey = Number(e.y);
            const hx = Number(h.x);
            const hy = Number(h.y);
            const range = Number(e.range);
            let steps = Number(e.move);
            while (steps-- > 0 && dist(ex, ey, hx, hy) > range) {
              const candidates: Array<{ x: number; y: number; d: number; dy: number }> = [];
              for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
                const nx = ex + dx;
                const ny = ey + dy;
                if (!inBounds(nx, ny)) continue;
                if (occupiedByOther(nx, ny, e.id)) continue;
                candidates.push({ x: nx, y: ny, d: dist(nx, ny, hx, hy), dy: ny - ey });
              }
              candidates.sort((a, b) => a.d - b.d || a.dy - b.dy || a.x - b.x || a.y - b.y);
              if (candidates.length === 0) break;
              if (candidates[0].d >= dist(ex, ey, hx, hy)) break;
              ex = candidates[0].x;
              ey = candidates[0].y;
            }
            e.x = ex;
            e.y = ey;
            if (dist(ex, ey, hx, hy) <= range) {
              const hp = Number(h.hp) - Number(e.atk);
              h.hp = hp;
              if (hp <= 0) {
                kk.despawn(h.id);
                state.turn = 'over';
                state.winner = TEAM_ENEMY;
                return;
              }
            }
          }
          state.round += 1;
          state.turn = TEAM_PLAYER;
        },
      };
      k.addSystem(enemySys);

      // 命令：玩家操作（网络 / Sequencer 白名单用）
      k.onCommand('ttMove', (_kk, args) => {
        move(Number(args.unitId), Number(args.x), Number(args.y));
      });
      k.onCommand('ttAttack', (_kk, args) => {
        attack(Number(args.unitId), Number(args.targetId));
      });
      k.onCommand('ttEndTurn', () => {
        endTurn();
      });
      k.onCommand('ttReset', () => {
        reset();
      });

      const api: TurnTacticsApi = {
        state: () => ({ ...state }),
        units: () => k.entities('ttUnit'),
        hero: () => playerHero(),
        reachable,
        move,
        attack,
        endTurn,
        reset,
      };
      k.provide(TURN_TACTICS_MODULE_ID, api);
    },
  };
}