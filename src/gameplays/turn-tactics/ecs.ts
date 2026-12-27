/**
 * gameplays/turn-tactics/ecs.ts —— 回合制战棋的组件式（真 ECS）写法，作为玩法插件迁移样板。
 *
 * 和旧对象式写法行为逐条一致，但数据全部落在列式 ECS：
 *  - 组件 ttPos { x, y }、ttBody { team, hp, maxHp, atk, move, range }
 *  - 资源 ttRound { round, turn, winner('' 表示无) }
 *  - 系统仍只挂在引擎上；不 import 别的玩法
 *  - requires 为空；通过 EcsWorld 的公开面注册组件/资源/系统/命令/API
 */
import type {
  ComponentDef,
  EcsModule,
  EcsWorld,
  ResourceDef,
} from '../../engine';
import type { TurnTacticsOptions, TurnTacticsState, TurnTacticsTurn } from './index';

export const TURN_TACTICS_ECS_MODULE_ID = 'turn-tactics';

export interface TurnTacticsEcsUnit {
  id: number;
  team: 'player' | 'enemy';
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  atk: number;
  move: number;
  range: number;
}

export interface TurnTacticsEcsApi {
  state(): TurnTacticsState;
  units(): TurnTacticsEcsUnit[];
  hero(): TurnTacticsEcsUnit | undefined;
  reachable(unitId: number): Array<{ x: number; y: number }>;
  move(unitId: number, x: number, y: number): boolean;
  attack(unitId: number, targetId: number): boolean;
  endTurn(): boolean;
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

export function getTurnTacticsEcs(world: EcsWorld): TurnTacticsEcsApi {
  return world.api<TurnTacticsEcsApi>(TURN_TACTICS_ECS_MODULE_ID);
}

export function createTurnTacticsEcsModule(opts: TurnTacticsOptions = {}): EcsModule {
  const cfg = { ...DEFAULTS, ...opts };
  const size = Math.max(3, Math.floor(cfg.size));

  return {
    id: TURN_TACTICS_ECS_MODULE_ID,
    requires: [],

    setup(world: EcsWorld) {
      const TT_POS: ComponentDef = world.defineComponent('ttPos', { x: 'i32', y: 'i32' });
      const TT_BODY: ComponentDef = world.defineComponent('ttBody', {
        team: 'string',
        hp: 'i32',
        maxHp: 'i32',
        atk: 'i32',
        move: 'i32',
        range: 'i32',
      });
      const TT_ROUND: ResourceDef = world.defineResource('ttRound', {
        round: 'u32',
        turn: 'string',
        winner: 'string',
      });
      const posT = world.table(TT_POS);
      const bodyT = world.table(TT_BODY);

      function readState(): TurnTacticsState {
        const r = world.readResource(TT_ROUND);
        return {
          round: Number(r.round),
          turn: String(r.turn) as TurnTacticsTurn,
          winner: r.winner === '' || r.winner === undefined ? null : (String(r.winner) as 'player' | 'enemy'),
        };
      }

      function writeState(s: Partial<TurnTacticsState>): void {
        const cur = readState();
        const next: TurnTacticsState = { ...cur, ...s };
        world.writeResource(TT_ROUND, {
          round: next.round,
          turn: next.turn,
          winner: next.winner ?? '',
        });
      }

      function inBounds(x: number, y: number): boolean {
        return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < size && y < size;
      }

      function dist(ax: number, ay: number, bx: number, by: number): number {
        return Math.abs(ax - bx) + Math.abs(ay - by);
      }

      function unitIds(): readonly number[] {
        return world.query(TT_POS, TT_BODY);
      }

      function getUnit(eid: number): TurnTacticsEcsUnit | undefined {
        if (!world.isAlive(eid) || !world.hasComponent(eid, TT_POS) || !world.hasComponent(eid, TT_BODY)) return undefined;
        const pos = world.getComponent(eid, TT_POS)!;
        const body = world.getComponent(eid, TT_BODY)!;
        return {
          id: eid,
          team: body.team as 'player' | 'enemy',
          x: Number(pos.x),
          y: Number(pos.y),
          hp: Number(body.hp),
          maxHp: Number(body.maxHp),
          atk: Number(body.atk),
          move: Number(body.move),
          range: Number(body.range),
        };
      }

      function units(): TurnTacticsEcsUnit[] {
        const out: TurnTacticsEcsUnit[] = [];
        for (const eid of unitIds()) {
          const u = getUnit(eid);
          if (u) out.push(u);
        }
        return out;
      }

      function hero(): TurnTacticsEcsUnit | undefined {
        for (const eid of unitIds()) {
          const u = getUnit(eid);
          if (u && u.team === TEAM_PLAYER) return u;
        }
        return undefined;
      }

      function enemies(): TurnTacticsEcsUnit[] {
        const out: TurnTacticsEcsUnit[] = [];
        for (const eid of unitIds()) {
          const u = getUnit(eid);
          if (u && u.team === TEAM_ENEMY) out.push(u);
        }
        return out;
      }

      function occupiedByOther(x: number, y: number, selfId: number): boolean {
        for (const eid of unitIds()) {
          if (eid === selfId) continue;
          if (Number(posT.getField(eid, 'x')) === x && Number(posT.getField(eid, 'y')) === y) return true;
        }
        return false;
      }

      function spawnUnit(
        team: 'player' | 'enemy',
        x: number,
        y: number,
        hp: number,
        atk: number,
        move: number,
        range: number,
      ): number {
        return world.spawn([
          [TT_POS, { x, y }],
          [TT_BODY, { team, hp, maxHp: hp, atk, move, range }],
        ]);
      }

      function reset(): void {
        for (const eid of [...unitIds()]) world.despawn(eid);
        writeState({ round: 1, turn: 'player', winner: null });
        spawnUnit(TEAM_PLAYER, 0, 0, cfg.playerHp, cfg.playerAtk, cfg.playerMove, cfg.playerRange);
        spawnUnit(TEAM_ENEMY, size - 1, size - 1, cfg.enemyHp, cfg.enemyAtk, cfg.enemyMove, cfg.enemyRange);
        spawnUnit(TEAM_ENEMY, size - 1, 0, cfg.enemyHp, cfg.enemyAtk, cfg.enemyMove, cfg.enemyRange);
      }

      // 只有全新开局的空世界才摆初始三单位；读档时快照里已有 ttPos/ttBody，原样续上
      if (world.query(TT_POS, TT_BODY).length === 0) reset();

      function reachable(unitId: number): Array<{ x: number; y: number }> {
        const u = getUnit(unitId);
        if (!u || u.team !== TEAM_PLAYER) return [];
        const startX = u.x;
        const startY = u.y;
        const maxSteps = u.move;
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
        if (enemies().length === 0) {
          writeState({ turn: 'over', winner: 'player' });
          return;
        }
        writeState({ turn: TEAM_ENEMY });
      }

      function move(unitId: number, x: number, y: number): boolean {
        const st = readState();
        if (st.turn !== TEAM_PLAYER) return false;
        const u = getUnit(unitId);
        if (!u || u.team !== TEAM_PLAYER) return false;
        if (!inBounds(x, y)) return false;
        if (occupiedByOther(x, y, unitId)) return false;
        const d = dist(u.x, u.y, x, y);
        if (d <= 0 || d > u.move) return false;
        posT.setField(unitId, 'x', x);
        posT.setField(unitId, 'y', y);
        finishPlayerAction();
        return true;
      }

      function attack(unitId: number, targetId: number): boolean {
        const st = readState();
        if (st.turn !== TEAM_PLAYER) return false;
        const u = getUnit(unitId);
        const target = getUnit(targetId);
        if (!u || !target) return false;
        if (u.team !== TEAM_PLAYER || target.team !== TEAM_ENEMY) return false;
        const d = dist(u.x, u.y, target.x, target.y);
        if (d > u.range) return false;
        const hp = target.hp - u.atk;
        if (hp <= 0) world.despawn(targetId);
        else bodyT.setField(targetId, 'hp', hp);
        finishPlayerAction();
        return true;
      }

      function endTurn(): boolean {
        const st = readState();
        if (st.turn !== TEAM_PLAYER) return false;
        finishPlayerAction();
        return true;
      }

      // 系统：敌方回合（全确定性；坐标只读列数组）
      world.addSystem({
        id: 'turn-tactics.enemy.sys',
        update(w: EcsWorld) {
          if (readState().turn !== TEAM_ENEMY) return;
          for (const eid of [...unitIds()]) {
            const e = getUnit(eid);
            if (!e || e.team !== TEAM_ENEMY) continue;
            const h = hero();
            if (!h) {
              writeState({ turn: 'over', winner: 'enemy' });
              return;
            }
            let ex = e.x;
            let ey = e.y;
            const hx = h.x;
            const hy = h.y;
            let steps = e.move;
            while (steps-- > 0 && dist(ex, ey, hx, hy) > e.range) {
              const candidates: Array<{ x: number; y: number; d: number; dy: number }> = [];
              for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
                const nx = ex + dx;
                const ny = ey + dy;
                if (!inBounds(nx, ny)) continue;
                if (occupiedByOther(nx, ny, eid)) continue;
                candidates.push({ x: nx, y: ny, d: dist(nx, ny, hx, hy), dy: ny - ey });
              }
              candidates.sort((a, b) => a.d - b.d || a.dy - b.dy || a.x - b.x || a.y - b.y);
              if (candidates.length === 0) break;
              if (candidates[0].d >= dist(ex, ey, hx, hy)) break;
              ex = candidates[0].x;
              ey = candidates[0].y;
            }
            posT.setField(eid, 'x', ex);
            posT.setField(eid, 'y', ey);
            if (dist(ex, ey, hx, hy) <= e.range) {
              const hp = h.hp - e.atk;
              if (hp <= 0) {
                w.despawn(h.id);
                writeState({ turn: 'over', winner: 'enemy' });
                return;
              }
              bodyT.setField(h.id, 'hp', hp);
            }
          }
          const cur = readState();
          writeState({ round: cur.round + 1, turn: 'player' });
        },
      });

      world.onCommand('ttMove', (_w, args) => {
        move(Number(args.unitId), Number(args.x), Number(args.y));
      });
      world.onCommand('ttAttack', (_w, args) => {
        attack(Number(args.unitId), Number(args.targetId));
      });
      world.onCommand('ttEndTurn', () => {
        endTurn();
      });
      world.onCommand('ttReset', () => {
        reset();
      });

      const api: TurnTacticsEcsApi = {
        state: () => readState(),
        units,
        hero,
        reachable,
        move,
        attack,
        endTurn,
        reset,
      };
      world.provide(TURN_TACTICS_ECS_MODULE_ID, api);
    },
  };
}