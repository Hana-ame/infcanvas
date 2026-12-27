/**
 * tower-defense-gameplay.test.ts —— 非 RimWorld 流派玩法插件（塔防）契约测试。
 *
 * 钉住：
 *  - 插件独立：requires 为空，只建在引擎上；单独挂空引擎就能跑
 *  - 波次：到点自动开波，数量 = base + wave、血量 = baseHp + wave
 *  - 塔：花金币造塔（钱不够 / 已结束 / 坐标非法 → null）；冷却好了打射程内最近敌人；打死得金币+分数
 *  - 漏怪：敌人走到 baseX 扣 1 命；命扣光 = over，之后不再开波 / 不再攻击 / 不能造塔
 *  - 命令 tdPlaceTower（Sequencer 白名单用）
 *  - 确定性 + 快照续跑逐位一致
 */
import { describe, expect, it } from 'vitest';
import { Kernel } from '../engine';
import {
  createTowerDefenseModule,
  getTowerDefense,
  TOWER_DEFENSE_MODULE_ID,
  type TowerDefenseOptions,
} from '../gameplays/tower-defense';

function make(opts: TowerDefenseOptions = {}) {
  const k = Kernel.create({ seed: 21, modules: [createTowerDefenseModule(opts)] });
  return { k, td: getTowerDefense(k) };
}

describe('gameplays/tower-defense —— 塔防（非 RimWorld 流派插件）', () => {
  it('插件独立：requires 为空；到点自动开波，数量/血量随波数增长', () => {
    expect(createTowerDefenseModule().requires ?? []).toEqual([]);
    const { k, td } = make({ firstWaveDelay: 1, waveInterval: 100, baseX: 10000, enemyBaseCount: 1, enemyBaseHp: 1 });
    expect(k.moduleIds()).toEqual([TOWER_DEFENSE_MODULE_ID]);
    expect(td.state()).toMatchObject({ wave: 0, lives: 10, gold: 20, score: 0, over: false });

    k.tick(0.5); // time 0.5 < 1：还没开波
    expect(td.state().wave).toBe(0);
    expect(td.enemies()).toHaveLength(0);

    k.tick(0.5); // time 1：开第 1 波 → 数量 1+1=2、血量 1+1=2；move 同 tick 走 0.5
    expect(td.state().wave).toBe(1);
    expect(td.enemies()).toHaveLength(2);
    for (const e of td.enemies()) {
      expect(e.hp).toBe(2);
      expect(e.maxHp).toBe(2);
      expect(e.x).toBeCloseTo(0.5, 9);
    }
    expect(td.state().nextWaveAt).toBe(101);

    k.tick(100); // time 101：开第 2 波 → 数量 1+2=3、血量 1+2=3
    expect(td.state().wave).toBe(2);
    expect(td.enemies().filter((e) => e.wave === 2)).toHaveLength(3);
    expect(td.enemies().find((e) => e.wave === 2)!.hp).toBe(3);
  });

  it('造塔花金币（钱不够/非法返回 null）；塔冷却好了打射程内最近敌人，打死给金币+分数', () => {
    const { k, td } = make({
      gold: 15,
      towerCost: 10,
      firstWaveDelay: 100,
      towerRange: 4,
      towerDamage: 2,
      towerCooldown: 0.5,
    });
    const tower = td.placeTower(0, 0)!;
    expect(tower.kind).toBe('tdTower');
    expect(td.state().gold).toBe(5);
    expect(td.placeTower(1, 1)).toBeNull(); // 钱不够
    expect(td.placeTower(Number.NaN, 0)).toBeNull(); // 坐标非法
    expect(td.towers()).toHaveLength(1);

    // 射程内（距离 1 ≤ 4）：一枪 2 伤打死 2 血敌人 → 金币 5+3、分数 3
    td.spawnEnemy({ x: 1, y: 0, hp: 2, speed: 0, reward: 3 });
    k.tick(0.25);
    expect(td.enemies()).toHaveLength(0);
    expect(td.state().gold).toBe(8);
    expect(td.state().score).toBe(3);
    expect(td.towers()[0].cdLeft).toBeCloseTo(0.5, 9); // 刚开过火，进入冷却

    // 冷却中（0.5 > 0.25）不攻击；再过一次 0.25 冷却到 0 才开火
    td.spawnEnemy({ x: 1, y: 0, hp: 5, speed: 0, reward: 1 });
    k.tick(0.25);
    expect(td.enemies()[0].hp).toBe(5);
    k.tick(0.25);
    expect(td.enemies()[0].hp).toBe(3);

    // 射程外（距离 10 > 4）不打
    const far = td.spawnEnemy({ x: 10, y: 0, hp: 1, speed: 0, reward: 1 });
    k.tick(1);
    expect(k.entity(far.id)).toBeDefined();
  });

  it('漏怪扣命、命扣光 over；over 后不再开波/攻击/造塔', () => {
    const { k, td } = make({
      baseX: 2,
      lives: 3,
      firstWaveDelay: 1,
      waveInterval: 100,
      enemyBaseCount: 2,
      enemySpeed: 1,
    });
    k.tick(1); // 开第 1 波：2+1=3 只，同 tick 走到 x=1
    expect(td.enemies()).toHaveLength(3);
    expect(td.state().lives).toBe(3);

    k.tick(1); // 走到 x=2 ≥ baseX：3 只全漏，命 3→0，over
    expect(td.enemies()).toHaveLength(0);
    expect(td.state()).toMatchObject({ lives: 0, over: true, wave: 1 });

    k.tick(200); // over 后不再开波
    expect(td.state().wave).toBe(1);
    expect(td.enemies()).toHaveLength(0);
    expect(td.placeTower(0, 0)).toBeNull();
  });

  it('命令 tdPlaceTower：args 直接当坐标（Sequencer 白名单命令）', () => {
    const { k, td } = make({ gold: 20, towerCost: 10, firstWaveDelay: 100 });
    k.command('tdPlaceTower', { x: 3, y: 1 });
    expect(td.towers()).toHaveLength(1);
    expect(td.state().gold).toBe(10);
    k.command('tdPlaceTower', { x: 'bad', y: 0 }); // 非法静默忽略
    expect(td.towers()).toHaveLength(1);
  });

  it('命令 tdReset / API reset：清掉敌人和塔，状态复原并从当前时刻重新计首波', () => {
    const { k, td } = make({ baseX: 4, lives: 3, firstWaveDelay: 2, waveInterval: 100, gold: 20, towerCost: 10 });
    k.tick(2); // 第 1 波：2+1=3 只，同 tick 走到 x=2
    td.placeTower(0, 0);
    k.tick(2); // 走到 x=4 全漏，命 3→0，over
    expect(td.state().over).toBe(true);
    expect(td.towers()).toHaveLength(1);

    k.command('tdReset');
    expect(td.state()).toMatchObject({ wave: 0, lives: 3, gold: 20, score: 0, over: false, nextWaveAt: k.state.time + 2 });
    expect(td.enemies()).toHaveLength(0);
    expect(td.towers()).toHaveLength(0);
    k.tick(1); // 还没到新首波时刻
    expect(td.state().wave).toBe(0);
    k.tick(1); // 到点重新开第 1 波
    expect(td.state().wave).toBe(1);
  });

  it('确定性 + 快照续跑逐位一致', () => {
    const mk = () => [createTowerDefenseModule({ firstWaveDelay: 1, waveInterval: 2, gold: 40 })];
    const drive = (k: Kernel) => {
      k.tick(1); // 开第 1 波
      getTowerDefense(k).placeTower(1, 2);
      k.tick(1);
      getTowerDefense(k).placeTower(1, 0);
      k.tick(1);
    };
    const a = Kernel.create({ seed: 77, modules: mk() });
    drive(a);
    const b = Kernel.create({ seed: 77, modules: mk() });
    drive(b);
    expect(b.stateHash()).toBe(a.stateHash());
    expect(b.snapshot()).toEqual(a.snapshot());

    const c = Kernel.create({ seed: 77, modules: mk() });
    c.tick(1);
    getTowerDefense(c).placeTower(1, 2);
    const resumed = Kernel.fromSnapshot(c.snapshot(), mk());
    resumed.tick(1);
    getTowerDefense(resumed).placeTower(1, 0);
    resumed.tick(1);
    expect(resumed.stateHash()).toBe(a.stateHash());
    expect(resumed.snapshot()).toEqual(a.snapshot());
  });
});