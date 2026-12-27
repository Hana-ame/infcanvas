/**
 * world-gameplay.test.ts —— 最小世界基座（src/gameplays/world）契约测试。
 *
 * 钉住：
 *  - 资源点实体 feature：默认储量（浆果 4 / 树 5）、features / nearestFeature（半径、平手取 id 小、跳过采空）
 *  - 棋子坐标 pos：默认 {0,0}、spawnPawn 显式传的保留、handoff 跟着实体走
 *  - moveToward：直线走 maxDist 格、到点精确落位、返回剩余距离
 *  - takeOne + world.regrow.sys：采到 0 记再生时刻、到点回满（默认 90s）、regrowSec=0 不再生
 *  - initialFeatures 只撒一次：快照续跑不重复撒、续跑轨迹一致
 */
import { describe, expect, it } from 'vitest';
import { Kernel } from '../engine';
import { createCardDrawModule } from '../gameplays/card-draw';
import { createPawnModule, getPawn } from '../gameplays/pawn';
import { createWorldModule, getWorld, posOf, type WorldOptions } from '../gameplays/world';

function make(opts: WorldOptions = {}) {
  const mods = () => [createCardDrawModule(), createPawnModule(), createWorldModule(opts)];
  const k = Kernel.create({ seed: 6, modules: mods() });
  return { k, world: getWorld(k), pawn: getPawn(k), mods };
}

describe('gameplays/world —— 坐标 / 资源点 / 再生 / 走位', () => {
  it('addFeature / features / nearestFeature：默认储量、半径筛选、平手取 id 小、采空的跳过', () => {
    const { k, world } = make();
    const b1 = world.addFeature('berry', 6, 0); // 距 (0,0) = 6
    const b2 = world.addFeature('berry', 0, 6); // 距 (0,0) = 6（平手）
    const far = world.addFeature('berry', 12, 0); // 距 12 > 10
    const tree = world.addFeature('tree', 2, 0, { amount: 2 });
    expect(b1.amount).toBe(4); // 浆果默认 4
    expect(tree.amount).toBe(2);
    expect(world.addFeature('tree', 0, 0).amount).toBe(5); // 树默认 5

    expect(world.features('berry').map((f) => f.id)).toEqual([b1.id, b2.id, far.id]);
    expect(world.features('tree')).toHaveLength(2);
    expect(world.features()).toHaveLength(5);

    // 平手 → id 小的
    expect(world.nearestFeature('berry', 0, 0, 10)!.id).toBe(b1.id);
    // 半径外不算
    expect(world.nearestFeature('berry', 100, 100, 10)).toBeNull();
    expect(world.nearestFeature('berry', 0, 0, 5)).toBeNull();
    // 采空（amount = 0）后不再算候选
    world.takeOne(b1.id);
    world.takeOne(b1.id);
    world.takeOne(b1.id);
    world.takeOne(b1.id);
    expect(b1.amount).toBe(0);
    expect(world.nearestFeature('berry', 0, 0, 10)!.id).toBe(b2.id);
    // 不存在 / 不是 feature 的 id → -1
    expect(world.takeOne(999999)).toBe(-1);
    expect(world.takeOne(tree.id)).toBe(1);
  });

  it('棋子坐标：出生默认 {0,0}、spawnPawn 显式传的保留、handoff 跟实体走', () => {
    const { k, pawn } = make();
    const e = pawn.spawnPawn();
    expect(posOf(e)).toEqual({ x: 0, y: 0 });
    const e2 = pawn.spawnPawn({ pos: { x: 3, y: -2.5 } });
    expect(posOf(e2)).toEqual({ x: 3, y: -2.5 });

    // handoff：exportEntity → importEntity（pos 是实体字段，自动带走）
    const mods = () => [createCardDrawModule(), createPawnModule(), createWorldModule()];
    const kA = Kernel.create({ seed: 1, modules: mods() });
    const kB = Kernel.create({ seed: 1, modules: mods() });
    const mover = getPawn(kA).spawnPawn({ name: '远行鼠', pos: { x: 1.5, y: 2 } });
    getPawn(kA).spawnPawn({ name: '留家鼠' });
    const pack = kA.exportEntity(mover.id)!;
    const moved = kB.importEntity(pack);
    expect(posOf(moved)).toEqual({ x: 1.5, y: 2 });
  });

  it('moveToward：直线走 maxDist 格，不够就精确落位并返回 0；返回剩余距离', () => {
    const { world, pawn } = make();
    const e = pawn.spawnPawn({ pos: { x: 0, y: 0 } });
    // 目标 (3,4) 距离 5；一步走 2.5 格 → (1.5, 2)，还剩 2.5
    const left1 = world.moveToward(e, 3, 4, 2.5);
    expect(left1).toBeCloseTo(2.5, 12);
    expect(posOf(e).x).toBeCloseTo(1.5, 12);
    expect(posOf(e).y).toBeCloseTo(2, 12);
    // 再走 2.5 格 → 正好到
    const left2 = world.moveToward(e, 3, 4, 2.5);
    expect(left2).toBe(0);
    expect(posOf(e)).toEqual({ x: 3, y: 4 });
    // 一步超过距离 → 停在目标，不冲过头
    const left3 = world.moveToward(e, 0, 0, 100);
    expect(left3).toBe(0);
    expect(posOf(e)).toEqual({ x: 0, y: 0 });
  });

  it('takeOne + 再生：采到 0 记 regrowAt = now + 90，到点回满；regrowSec = 0 不再生', () => {
    const { k, world } = make();
    const b = world.addFeature('berry', 1, 0, { amount: 2, regrowSec: 90 });
    expect(world.takeOne(b.id)).toBe(1);
    expect(b.regrowAt).toBe(-1);
    expect(world.takeOne(b.id)).toBe(0);
    expect(b.regrowAt).toBe(90); // time 0 + 90
    expect(world.takeOne(b.id)).toBe(-1); // 采空中

    k.tick(89);
    expect(b.amount).toBe(0);
    expect(b.regrowAt).toBe(90);
    k.tick(1); // time = 90 → 回满
    expect(b.amount).toBe(2);
    expect(b.regrowAt).toBe(-1);

    const t = world.addFeature('tree', 2, 0, { amount: 1, regrowSec: 0 });
    world.takeOne(t.id);
    expect(t.amount).toBe(0);
    expect(t.regrowAt).toBe(-1); // 不再生
    k.tick(1000);
    expect(t.amount).toBe(0);
  });

  it('initialFeatures 只撒一次：快照续跑不重复撒、续跑轨迹与直跑一致', () => {
    const opts: WorldOptions = {
      initialFeatures: [
        { type: 'berry', x: 4, y: 0 },
        { type: 'berry', x: -5, y: 2, amount: 2 },
        { type: 'tree', x: 3, y: 4, amount: 3 },
      ],
    };
    const { k, world, mods } = make(opts);
    expect(world.features()).toHaveLength(3);
    k.tick(1);
    const resumed = Kernel.fromSnapshot(k.snapshot(), mods());
    expect(getWorld(resumed).features()).toHaveLength(3); // 没重复撒
    expect(resumed.snapshot()).toEqual(k.snapshot());
    k.tick(5);
    resumed.tick(5);
    expect(resumed.stateHash()).toBe(k.stateHash());
  });
});