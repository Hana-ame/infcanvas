/**
 * turn-tactics-gameplay.test.ts —— 第二个非 RimWorld 流派玩法插件（回合制战棋）契约测试。
 *
 * 钉住：
 *  - 插件独立：requires 为空，只建在引擎上；单独挂空引擎就能跑
 *  - 初始摆位 / 可走格计算（曼哈顿距离、不越界、不重叠）
 *  - 玩家走一步/攻击后轮到敌方；敌方系统按 id 顺序自动走位并攻击，行动完切回玩家并回合 +1
 *  - 胜利（清场）/ 失败（勇者阵亡）/ 结束后拒绝操作
 *  - 命令 ttMove / ttAttack / ttEndTurn / ttReset
 *  - 确定性 + 快照续跑逐位一致
 */
import { describe, expect, it } from 'vitest';
import { Kernel, type Entity } from '../engine';
import {
  createTurnTacticsModule,
  getTurnTactics,
  TURN_TACTICS_MODULE_ID,
  type TurnTacticsOptions,
} from '../gameplays/turn-tactics';

function make(opts: TurnTacticsOptions = {}) {
  const k = Kernel.create({ seed: 31, modules: [createTurnTacticsModule(opts)] });
  return { k, tt: getTurnTactics(k) };
}

function byTeam(units: readonly Entity[], team: string): Entity[] {
  return units.filter((u) => u.team === team);
}

describe('gameplays/turn-tactics —— 回合制战棋（非 RimWorld 流派插件）', () => {
  it('插件独立：requires 为空；初始 1 勇者 2 敌人；可走格按曼哈顿距离且不重叠', () => {
    expect(createTurnTacticsModule().requires ?? []).toEqual([]);
    const { k, tt } = make();
    expect(k.moduleIds()).toEqual([TURN_TACTICS_MODULE_ID]);
    expect(tt.state()).toEqual({ round: 1, turn: 'player', winner: null });
    const hero = tt.hero()!;
    expect(hero).toBeDefined();
    expect(hero.team).toBe('player');
    expect([hero.x, hero.y]).toEqual([0, 0]);
    expect(tt.units()).toHaveLength(3);
    expect(byTeam(tt.units(), 'enemy')).toHaveLength(2);

    const reach = tt.reachable(hero.id);
    expect(reach).toContainEqual({ x: 2, y: 0 });
    expect(reach).toContainEqual({ x: 0, y: 2 });
    expect(reach).toContainEqual({ x: 1, y: 1 });
    expect(reach).not.toContainEqual({ x: 0, y: 0 }); // 原地不算
    expect(reach).not.toContainEqual({ x: 3, y: 0 }); // 超过 move=2
    expect(reach).not.toContainEqual({ x: 5, y: 0 }); // 被敌人占着
  });

  it('玩家移动后轮到敌方；敌方系统自动走位，行动完切回玩家并 round +1', () => {
    const { k, tt } = make();
    const hero = tt.hero()!;
    expect(tt.move(hero.id, 2, 0)).toBe(true);
    expect(tt.state()).toMatchObject({ turn: 'enemy', round: 1 });
    expect(tt.move(hero.id, 2, 1)).toBe(false); // 敌方回合不能动
    expect(tt.attack(hero.id, byTeam(tt.units(), 'enemy')[0].id as number)).toBe(false);

    k.tick(1); // 敌方系统行动：近处敌人 (5,0) 走到 (4,0)
    expect(tt.state()).toMatchObject({ turn: 'player', round: 2, winner: null });
    const enemies = byTeam(tt.units(), 'enemy');
    expect(enemies.some((e) => e.x === 4 && e.y === 0)).toBe(true);
    expect(tt.move(hero.id, 4, 0)).toBe(false); // 该格被敌人占着
  });

  it('非法操作：越界/超距/重叠/非玩家单位/非玩家回合都拒绝', () => {
    const { k, tt } = make({ size: 4 });
    const hero = tt.hero()!;
    expect(tt.move(hero.id, 9, 0)).toBe(false);
    expect(tt.move(hero.id, 3, 0)).toBe(false); // move=2，走不到
    expect(tt.move(hero.id, -1, 0)).toBe(false);
    expect(tt.move(Number.NaN, 1, 0)).toBe(false);
    const enemy = byTeam(tt.units(), 'enemy')[0];
    expect(tt.move(enemy.id as number, 2, 2)).toBe(false); // 不能指挥敌人
    expect(tt.attack(hero.id, 999999)).toBe(false);
    // 命令入口走同一套校验
    k.command('ttMove', { unitId: hero.id, x: 1, y: 0 });
    expect(tt.state().turn).toBe('enemy');
    k.command('ttMove', { unitId: hero.id, x: 2, y: 0 }); // 敌方回合，忽略
    expect(tt.hero()!.x).toBe(1);
  });

  it('攻击击杀；清场直接判玩家胜利；结束后拒绝继续操作', () => {
    const { k, tt } = make({ size: 3, playerHp: 20, playerAtk: 3, playerRange: 2, enemyHp: 3, enemyAtk: 0, enemyMove: 0, enemyRange: 1 });
    const hero = tt.hero()!;
    const enemies = byTeam(tt.units(), 'enemy');
    const near = enemies.find((e) => e.x === 2 && e.y === 0)!;
    const far = enemies.find((e) => e.x === 2 && e.y === 2)!;

    expect(tt.attack(hero.id, far.id as number)).toBe(false); // 距离 4 > 射程 2
    expect(tt.attack(hero.id, near.id as number)).toBe(true); // 距离 2，正好打死
    expect(tt.units().some((u) => u.id === near.id)).toBe(false);
    expect(tt.state()).toMatchObject({ turn: 'enemy', winner: null });

    k.tick(1); // 剩下那个敌人 move=0，打不到勇者；切回玩家 round=2
    expect(tt.state()).toMatchObject({ turn: 'player', round: 2 });

    expect(tt.move(hero.id, 1, 1)).toBe(true); // 拉近距离到 2
    k.tick(1); // 敌方回合（atatk=0 打不掉血）
    expect(tt.state()).toMatchObject({ turn: 'player', round: 3 });
    expect(tt.attack(hero.id, far.id as number)).toBe(true); // 清场 → 直接胜利
    expect(tt.state()).toMatchObject({ turn: 'over', winner: 'player' });
    expect(tt.move(hero.id, 0, 1)).toBe(false);
    expect(tt.endTurn()).toBe(false);
    expect(tt.attack(hero.id, 123)).toBe(false);
  });

  it('敌方打死勇者判负；ttReset 清场重开回到初始摆位', () => {
    const { k, tt } = make({ size: 3, playerHp: 2, enemyAtk: 2, enemyMove: 2, enemyRange: 1, enemyHp: 5 });
    k.command('ttEndTurn', {});
    expect(tt.state().turn).toBe('enemy');
    k.tick(1);
    expect(tt.hero()).toBeUndefined();
    expect(tt.state()).toMatchObject({ turn: 'over', winner: 'enemy' });

    k.command('ttReset', {});
    expect(tt.state()).toEqual({ round: 1, turn: 'player', winner: null });
    expect(tt.units()).toHaveLength(3);
    expect(tt.hero()).toBeDefined();
    expect([tt.hero()!.x, tt.hero()!.y]).toEqual([0, 0]);
  });

  it('确定性 + 快照续跑逐位一致', () => {
    const mk = () => [createTurnTacticsModule({ size: 5, playerHp: 9, enemyAtk: 1 })];
    const step1 = (k: Kernel) => {
      const tt = getTurnTactics(k);
      tt.move(tt.hero()!.id, 1, 0);
      k.tick(1);
    };
    const step2 = (k: Kernel) => {
      const tt = getTurnTactics(k);
      tt.move(tt.hero()!.id, 2, 0);
      k.tick(1);
      tt.endTurn();
      k.tick(1);
    };
    const direct = (k: Kernel) => {
      step1(k);
      step2(k);
    };
    const a = Kernel.create({ seed: 77, modules: mk() });
    direct(a);
    const b = Kernel.create({ seed: 77, modules: mk() });
    direct(b);
    expect(b.stateHash()).toBe(a.stateHash());
    expect(b.snapshot()).toEqual(a.snapshot());

    const c = Kernel.create({ seed: 77, modules: mk() });
    step1(c);
    const resumed = Kernel.fromSnapshot(c.snapshot(), mk());
    step2(resumed);
    expect(resumed.stateHash()).toBe(a.stateHash());
    expect(resumed.snapshot()).toEqual(a.snapshot());
  });
});