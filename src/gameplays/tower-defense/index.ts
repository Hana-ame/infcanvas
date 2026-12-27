/**
 * gameplays/tower-defense —— 塔防（非 RimWorld 流派的玩法插件示例）：证明同一套引擎原语不只服务殖民地模拟。
 *
 * 插件纪律（和六个 RimWorld 系玩法完全同款）：
 *  - 只 import 引擎（../../engine），requires 为空；不认抽卡 / 棋子 / 需求 / 库存 / 世界 / 采集。
 *  - 自己带 slice `tower-defense`（波数 / 命 / 金币 / 分数 / 下一波时刻 / 结束标记）与两类实体：
 *      `tdEnemy`：{ x, y, hp, maxHp, speed, reward, wave }
 *      `tdTower`：{ x, y, range, damage, cooldown, cdLeft }
 *  - 三个系统（按 after 显式排在波次之后）：
 *      tower-defense.wave.sys   到点自动开下一波（数量/血量随波数增长）
 *      tower-defense.tower.sys  塔冷却好了就打射程内最近敌人（平手取 id 小；打死得金币+分数）
 *      tower-defense.move.sys   敌人沿 +x 走，走到 baseX 漏怪扣 1 命；命扣光 = over
 *  - 命令 `tdPlaceTower` { x, y }（花金币造塔）、`tdReset`（清场重开一局）；其余调试/测试口走 API（reset / placeTower / spawnEnemy / state）。
 *  - 全同步、全确定性（不读墙钟、不用 Math.random）；快照续跑 / 多副本对账逐位一致。
 */
import type { Entity, GameplayModule, Kernel, SystemDef } from '../../engine';

export const TOWER_DEFENSE_MODULE_ID = 'tower-defense';

export interface TowerDefenseOptions {
  /** 敌人走到这条 x 线就漏掉（默认 12） */
  baseX?: number;
  /** 初始命数（默认 10） */
  lives?: number;
  /** 初始金币（默认 20） */
  gold?: number;
  /** 两波之间的间隔秒（默认 8） */
  waveInterval?: number;
  /** 开局到第一波的秒数（默认 2） */
  firstWaveDelay?: number;
  /** 造一座塔的花费（默认 10） */
  towerCost?: number;
  /** 塔射程（默认 4） */
  towerRange?: number;
  /** 塔每次伤害（默认 2） */
  towerDamage?: number;
  /** 塔攻击间隔秒（默认 0.5） */
  towerCooldown?: number;
  /** 敌人速度 格/秒（默认 1） */
  enemySpeed?: number;
  /** 第 0 波基础血量（第 N 波血量 = enemyBaseHp + N，默认 2） */
  enemyBaseHp?: number;
  /** 第 0 波基础数量（第 N 波数量 = enemyBaseCount + N，默认 2） */
  enemyBaseCount?: number;
  /** 同一波敌人横向错开的间距（纯展示/区分，不影响走线，默认 0.8） */
  enemySpacing?: number;
}

export interface TowerDefenseState {
  /** 已开始的波数（0 = 还没开波） */
  wave: number;
  lives: number;
  gold: number;
  score: number;
  /** 下一波的开波时刻（k.state.time 口径） */
  nextWaveAt: number;
  /** 命扣光 = 结束 */
  over: boolean;
}

export interface SpawnEnemyOptions {
  x?: number;
  y?: number;
  hp?: number;
  speed?: number;
  reward?: number;
  wave?: number;
}

export interface TowerDefenseApi {
  /** 当前状态副本（改它不影响内部） */
  state(): TowerDefenseState;
  /** 花金币造塔；钱不够 / 已结束 / 坐标非法 → null */
  /** 造塔 */
  placeTower(x: number, y: number): Entity | null;
  /** 清场重开一局：清掉所有敌人和塔，波数/生命/金币/分数复原，首波从当前时刻 + firstWaveDelay 重新计时 */
  reset(): void;
  /** 生成一个敌人（缺省按当前波数取值；测试 / 外部玩法调用口） */
  spawnEnemy(opts?: SpawnEnemyOptions): Entity;
  enemies(): readonly Entity[];
  towers(): readonly Entity[];
}

const DEFAULTS = {
  baseX: 12,
  lives: 10,
  gold: 20,
  waveInterval: 8,
  firstWaveDelay: 2,
  towerCost: 10,
  towerRange: 4,
  towerDamage: 2,
  towerCooldown: 0.5,
  enemySpeed: 1,
  enemyBaseHp: 2,
  enemyBaseCount: 2,
  enemySpacing: 0.8,
};

export function getTowerDefense(k: Kernel): TowerDefenseApi {
  return k.api<TowerDefenseApi>(TOWER_DEFENSE_MODULE_ID);
}

export function createTowerDefenseModule(opts: TowerDefenseOptions = {}): GameplayModule {
  const cfg = { ...DEFAULTS, ...opts };

  return {
    id: TOWER_DEFENSE_MODULE_ID,

    setup(k: Kernel) {
      const state = k.slice<TowerDefenseState>(TOWER_DEFENSE_MODULE_ID, () => ({
        wave: 0,
        lives: cfg.lives,
        gold: cfg.gold,
        score: 0,
        nextWaveAt: cfg.firstWaveDelay,
        over: false,
      }));

      function spawnEnemy(o: SpawnEnemyOptions = {}): Entity {
        const wave = o.wave ?? state.wave;
        const hp = o.hp ?? cfg.enemyBaseHp + wave;
        return k.spawn('tdEnemy', {
          x: o.x ?? 0,
          y: o.y ?? 0,
          hp,
          maxHp: hp,
          speed: o.speed ?? cfg.enemySpeed,
          reward: o.reward ?? 1,
          wave,
        });
      }

      function placeTower(x: number, y: number): Entity | null {
        if (state.over) return null;
        if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
        if (state.gold < cfg.towerCost) return null;
        state.gold -= cfg.towerCost;
        return k.spawn('tdTower', {
          x,
          y,
          range: cfg.towerRange,
          damage: cfg.towerDamage,
          cooldown: cfg.towerCooldown,
          cdLeft: 0,
        });
      }

      function reset(): void {
        for (const e of [...k.entities('tdEnemy')]) k.despawn(e.id);
        for (const t of [...k.entities('tdTower')]) k.despawn(t.id);
        state.wave = 0;
        state.lives = cfg.lives;
        state.gold = cfg.gold;
        state.score = 0;
        state.nextWaveAt = k.state.time + cfg.firstWaveDelay;
        state.over = false;
      }

      // ---- 系统 1：波次（到点自动开波：数量 = base + wave，血量 = baseHp + wave） ----
      const waveSys: SystemDef = {
        id: 'tower-defense.wave.sys',
        update(kk: Kernel) {
          if (state.over) return;
          const now = kk.state.time;
          if (now < state.nextWaveAt) return;
          state.wave += 1;
          const count = cfg.enemyBaseCount + state.wave;
          for (let i = 0; i < count; i++) {
            spawnEnemy({ x: 0, y: (i - (count - 1) / 2) * cfg.enemySpacing, wave: state.wave });
          }
          state.nextWaveAt = now + cfg.waveInterval;
        },
      };

      // ---- 系统 2：塔自动射击（冷却好了打射程内最近敌人；打死给钱和分） ----
      const towerSys: SystemDef = {
        id: 'tower-defense.tower.sys',
        after: ['tower-defense.wave.sys'],
        update(kk: Kernel, dt: number) {
          if (state.over) return;
          for (const t of kk.entities('tdTower')) {
            const cdLeft = Math.max(0, Number(t.cdLeft) - dt);
            t.cdLeft = cdLeft;
            if (cdLeft > 0) continue;
            const tx = Number(t.x);
            const ty = Number(t.y);
            const range = Number(t.range);
            let target: Entity | null = null;
            let bestD = Infinity;
            for (const e of kk.entities('tdEnemy')) {
              const d = Math.hypot(Number(e.x) - tx, Number(e.y) - ty);
              if (d > range) continue;
              if (d < bestD || (d === bestD && target !== null && e.id < target.id)) {
                bestD = d;
                target = e;
              }
            }
            if (!target) continue;
            const hp = Number(target.hp) - Number(t.damage);
            target.hp = hp;
            t.cdLeft = Number(t.cooldown);
            if (hp <= 0) {
              state.gold += Number(target.reward);
              state.score += Number(target.reward);
              kk.despawn(target.id);
            }
          }
        },
      };

      // ---- 系统 3：敌人走线，走到 baseX 漏怪扣命；命扣光结束 ----
      const moveSys: SystemDef = {
        id: 'tower-defense.move.sys',
        after: ['tower-defense.wave.sys'],
        update(kk: Kernel, dt: number) {
          if (state.over) return;
          for (const e of kk.entities('tdEnemy')) {
            const x = Number(e.x) + Number(e.speed) * dt;
            e.x = x;
            if (x >= cfg.baseX) {
              kk.despawn(e.id);
              state.lives = Math.max(0, state.lives - 1);
              if (state.lives === 0) {
                state.over = true;
                return;
              }
            }
          }
        },
      };

      k.addSystem(waveSys);
      k.addSystem(towerSys);
      k.addSystem(moveSys);

      // 命令：造塔 / 重开一局（网络 / Sequencer 白名单用；坐标非法或钱不够静默忽略）
      k.onCommand('tdPlaceTower', (_kk, args) => {
        const x = Number(args.x);
        const y = Number(args.y);
        if (Number.isFinite(x) && Number.isFinite(y)) placeTower(x, y);
      });
      k.onCommand('tdReset', () => reset());

      const api: TowerDefenseApi = {
        state: () => ({ ...state }),
        placeTower,
        reset,
        spawnEnemy,
        enemies: () => k.entities('tdEnemy'),
        towers: () => k.entities('tdTower'),
      };
      k.provide(TOWER_DEFENSE_MODULE_ID, api);
    },
  };
}