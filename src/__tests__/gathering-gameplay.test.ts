/**
 * gathering-gameplay.test.ts —— 采集玩法（src/gameplays/gathering）契约测试。
 *
 * 钉住（旧 gathering 包语义 + 磁铁范式）：
 *  - 磁铁 condition：感知半径 10 内有浆果 → gather_berry 进候选；只在 12 格 → 不进候选
 *  - 先走过去再采：>1.5 格只走路（4.5 格/秒），到位后每 tick 采 1 份入 stockpile，采空收工（cardId → null）
 *  - 采空进再生冷却（90s），冷却中不再是候选 → 抽到兜底 _stun；到点回满
 *  - 砍树 → 木材入 stockpile
 *  - 目标中途被采光：action 发现 nearestFeature 没了 → 收工，不空转
 *  - 权重：needs 的「饿了 gather ×2.5」照常作用于 gather_berry（series 'gather'）
 *  - worker 入口六件套（card-draw+pawn+stockpile+world+needs+gathering）+ 确定性 + 快照续跑
 */
import { describe, expect, it } from 'vitest';
import { Kernel } from '../engine';
import { createCardDrawModule, getCardDraw } from '../gameplays/card-draw';
import { createGatheringModule } from '../gameplays/gathering';
import { createNeedsModule, getNeeds } from '../gameplays/needs';
import needsWorkerEntry from '../gameplays/needs/worker-entry';
import { createPawnModule, getPawn } from '../gameplays/pawn';
import { createStockpileModule, getStockpile, type StockpileOptions } from '../gameplays/stockpile';
import { createWorldModule, getWorld, posOf, type WorldOptions } from '../gameplays/world';

function make(opts: { world?: WorldOptions; stock?: StockpileOptions } = {}) {
  const mods = () => [
    createCardDrawModule(),
    createPawnModule(),
    createStockpileModule(opts.stock ?? {}),
    createWorldModule(opts.world ?? {}),
    createGatheringModule(),
  ];
  const k = Kernel.create({ seed: 8, modules: mods() });
  return {
    k,
    mods,
    cd: getCardDraw(k),
    world: getWorld(k),
    pawn: getPawn(k),
    stock: getStockpile(k),
  };
}

describe('gameplays/gathering —— 采野果 / 砍树（磁铁范式）', () => {
  it('磁铁 condition：感知半径 10 内有浆果才进候选；只在 12 格不算', () => {
    const { k, cd, world, pawn } = make();
    const e = pawn.spawnPawn();
    world.addFeature('berry', 12, 0); // 距 12 > 10
    expect(cd.draw(e.id)).toBeNull(); // 两张采集卡都不在候选，剩兜底 _stun 权重 0 → 无候选
    world.addFeature('berry', 6, 0); // 距 6 ≤ 10
    expect(cd.draw(e.id)!.id).toBe('gather_berry');
    world.addFeature('tree', 0, -8); // 树也在半径内 → 两张都进候选
    expect(['gather_berry', 'chop_tree']).toContain(cd.draw(e.id)!.id);
  });

  it('先走过去再采：3 格外先走（4.5 格/秒），到位每 tick 采 1 份入 stockpile，采空收工；再生 90s 后回满', async () => {
    const { k, cd, world, pawn, stock } = make();
    const e = pawn.spawnPawn({ name: '采果鼠' });
    const b = world.addFeature('berry', 3, 0, { amount: 2, regrowSec: 90 });

    expect(cd.forceCard(e.id, 'gather_berry')).toBe(true);
    await k.tickAsync(0.5); // time 0.5：距 3 > 1.5 → 走 2.25 格到 x=2.25，还没采
    expect(posOf(e).x).toBeCloseTo(2.25, 12);
    expect(posOf(e).y).toBe(0);
    expect(stock.count('food')).toBe(0);

    await k.tickAsync(0.5); // time 1：距 0.75 ≤ 1.5 → 采 1 份（剩 1）
    expect(stock.count('food')).toBe(1);
    expect(b.amount).toBe(1);
    expect(cd.actor(e.id)!.cardId).toBe('gather_berry');

    await k.tickAsync(0.5); // time 1.5：再采 1 份 → 采空收工
    expect(stock.count('food')).toBe(2);
    expect(b.amount).toBe(0);
    expect(b.regrowAt).toBeCloseTo(1.5 + 90, 9); // 收工时刻 + 再生 90s
    expect(cd.actor(e.id)!.cardId).toBeNull();

    await k.tickAsync(0.5); // time 2：浆果采空中 → 不在候选 → 兜底 _stun
    expect(cd.actor(e.id)!.cardId).toBe('_stun');

    await k.tickAsync(90); // time 92 ≥ 91.5 → world.regrow.sys 回满
    expect(b.amount).toBe(2);
    expect(b.regrowAt).toBe(-1);
  });

  it('砍树 → 木材入 stockpile；1 份的树砍完即收工', async () => {
    const { k, cd, world, pawn, stock } = make();
    const e = pawn.spawnPawn();
    const t = world.addFeature('tree', 0, 2, { amount: 1 });
    expect(cd.forceCard(e.id, 'chop_tree')).toBe(true);
    await k.tickAsync(0.5); // 距 2 > 1.5 → 一步 2.25 格 → 精确落到 (0,2)
    expect(posOf(e)).toEqual({ x: 0, y: 2 });
    expect(stock.count('wood')).toBe(0);
    await k.tickAsync(0.5); // 到位 → 砍 1 份 → 采空收工
    expect(stock.count('wood')).toBe(1);
    expect(t.amount).toBe(0);
    expect(cd.actor(e.id)!.cardId).toBeNull();
  });

  it('目标中途被采光：action 发现 nearestFeature 没了 → 收工，不空转', async () => {
    const { k, cd, world, pawn, stock } = make();
    const e = pawn.spawnPawn({ pos: { x: 1, y: 0 } });
    const b = world.addFeature('berry', 1.2, 0, { amount: 1 });
    expect(cd.forceCard(e.id, 'gather_berry')).toBe(true);
    world.takeOne(b.id); // 被别的鼠抢先采光（amount 0 + 进再生冷却）
    await k.tickAsync(0.5);
    expect(stock.count('food')).toBe(0);
    expect(cd.actor(e.id)!.cardId).toBeNull();
  });

  it('权重：needs 的「饿了 gather ×2.5」照常作用于 gather_berry', () => {
    const k = Kernel.create({
      seed: 3,
      modules: [createCardDrawModule(), createPawnModule(), createStockpileModule(), createWorldModule(), createNeedsModule(), createGatheringModule()],
    });
    const cd = getCardDraw(k);
    const e = getPawn(k).spawnPawn({ needs: { food: 40 } });
    // 10 × 2.5（food<45）× 0.5（熟练度 0）= 12.5
    expect(cd.cardWeight(e.id, 'gather_berry')).toBeCloseTo(10 * 2.5 * 0.5, 9);
    getNeeds(k).setNeeds(e.id, { food: 90 });
    expect(cd.cardWeight(e.id, 'gather_berry')).toBeCloseTo(10 * 0.5, 9);
  });

  it('worker 入口八件套（含塔防/回合战棋）+ 确定性 + 快照续跑：同 seed 两次运行逐字相同，存档续跑 ≡ 直跑', async () => {
    const cfg = {
      needs: { initialNeeds: { food: 40, rest: 60, mood: 60, san: 80 } },
      stockpile: { initial: { food: 1 } },
      world: { initialFeatures: [{ type: 'berry', x: 4, y: 0, amount: 3 }, { type: 'berry', x: -5, y: 2, amount: 2 }, { type: 'tree', x: 3, y: 4, amount: 3 }] },
    };
    const ids = needsWorkerEntry({ shardId: null, config: cfg }).map((m) => m.id).sort();
    expect(ids).toEqual(['card-draw', 'gathering', 'needs', 'pawn', 'stockpile', 'tower-defense', 'turn-tactics', 'world']);

    const build = () => Kernel.create({ seed: 77, modules: needsWorkerEntry({ shardId: null, config: cfg }) });
    const seedWorld = (k: Kernel) => {
      getPawn(k).spawnPawn({ name: '甲', pos: { x: 0, y: 0 } });
      getPawn(k).spawnPawn({ name: '乙', pos: { x: -2, y: 1 } });
    };
    const run = async (k: Kernel, n: number) => {
      for (let i = 0; i < n; i++) await k.tickAsync(0.5);
    };

    const a = build();
    seedWorld(a);
    await run(a, 30);
    const b = build();
    seedWorld(b);
    await run(b, 30);
    expect(b.stateHash()).toBe(a.stateHash());
    expect(b.snapshot()).toEqual(a.snapshot());
    // 真的干了活 / 动了位置（不是空跑）
    expect(getWorld(a).features()).toHaveLength(3);
    const acted = getCardDraw(a).cards().some((c) => (c.id === 'gather_berry' || c.id === 'chop_tree'));
    expect(acted).toBe(true);
    expect(a.entities('pawn').every((p) => Object.keys(getCardDraw(a).actor(p.id)!.uses).length > 0)).toBe(true);

    // 快照续跑：跑 15 tick 存档 → fromSnapshot 再跑 15 tick ≡ 直跑 30 tick
    const half = build();
    seedWorld(half);
    await run(half, 15);
    const resumed = Kernel.fromSnapshot(half.snapshot(), needsWorkerEntry({ shardId: null, config: cfg }));
    await run(resumed, 15);
    expect(resumed.stateHash()).toBe(a.stateHash());
    expect(resumed.snapshot()).toEqual(a.snapshot());
  });
});