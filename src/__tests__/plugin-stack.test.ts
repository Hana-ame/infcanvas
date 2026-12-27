/**
 * plugin-stack.test.ts —— 玩法插件「建在引擎上、能叠」的契约测试。
 *
 * 钉住：
 *  - 引擎插件原语：onSpawn（只 k.spawn 触发，按 kind）、extend/extensions（命名投稿桶）、
 *    onSignal/signal（命名信号，多订阅者按注册序、返回各自结果）、tryApi（可选 API，不抛错）
 *  - 八个玩法模块（card-draw / pawn / stockpile / world / needs / gathering / tower-defense / turn-tactics）requires 全为空
 *  - 每个插件都能单独挂在一个空引擎上跑（不要求别的玩法在场）
 *  - 任意子集 / 乱序堆叠都能装配并推进：提供方缺失时消费方降级而不是抛错
 *    （needs 没 stockpile → 没粮可吃；gathering 没 stockpile → 采了不入库；world/needs 没 pawn 插件 → 直接 k.spawn('pawn') 也补默认字段）
 */
import { describe, expect, it } from 'vitest';
import { Kernel, type GameplayModule } from '../engine';
import { CARD_POINT, SIGNAL, finishCard } from '../gameplays/contracts';
import { createCardDrawModule, getCardDraw } from '../gameplays/card-draw';
import { createGatheringModule } from '../gameplays/gathering';
import { createNeedsModule, getNeeds, type NeedsValues } from '../gameplays/needs';
import { createPawnModule, getPawn } from '../gameplays/pawn';
import { createStockpileModule, getStockpile } from '../gameplays/stockpile';
import { createTowerDefenseModule, getTowerDefense } from '../gameplays/tower-defense';
import { createTurnTacticsModule, getTurnTactics } from '../gameplays/turn-tactics';
import { createWorldModule, getWorld } from '../gameplays/world';

describe('engine 插件原语', () => {
  it('onSpawn：按 kind 触发（k.spawn 后、返回前），adopt 迁入不触发', () => {
    const k = Kernel.create({ seed: 1 });
    k.onSpawn('pawn', (e) => {
      if (!e.tag) e.tag = 'default';
    });
    const bear = k.spawn('bear');
    expect(bear.tag).toBeUndefined();
    const p = k.spawn('pawn', { name: '甲' });
    expect(p.tag).toBe('default');
    const adopted = k.adopt({ id: 50, kind: 'pawn', name: '迁入' });
    expect(adopted.tag).toBeUndefined();
  });

  it('extend / extensions：命名投稿桶，按投稿序返回；没有投稿 = 空数组；先挂后挂都现取', () => {
    const k = Kernel.create({});
    expect(k.extensions('none')).toEqual([]);
    k.extend('point.a', 1);
    k.extend('point.a', 2);
    k.extend('point.b', 'x');
    expect(k.extensions<number>('point.a')).toEqual([1, 2]);
    expect(k.extensions<string>('point.b')).toEqual(['x']);
  });

  it('onSignal / signal：多订阅者按注册序同步执行，返回各自返回值；没订阅者 = 空数组不抛错', () => {
    const k = Kernel.create({});
    const seen: unknown[] = [];
    k.onSignal('evt', (x) => {
      seen.push(x);
      return 1;
    });
    k.onSignal('evt', (x) => {
      seen.push(x);
      return 2;
    });
    expect(k.signal('evt', 'hi')).toEqual([1, 2]);
    expect(seen).toEqual(['hi', 'hi']);
    expect(k.signal('evt.none')).toEqual([]);
  });

  it('tryApi：可选 API 查找，没提供 = undefined（不抛错）；api() 仍然响亮抛错', () => {
    const k = Kernel.create({});
    expect(k.tryApi('svc')).toBeUndefined();
    k.provide('svc', { v: 1 });
    expect(k.tryApi<{ v: number }>('svc')).toEqual({ v: 1 });
    expect(() => k.api('missing')).toThrow(/未提供/);
  });
});

describe('八个玩法插件（含非 RimWorld 流派塔防、回合制战棋）：requires 为空、可单独挂、可乱序叠', () => {
  const factories: Array<[string, () => GameplayModule]> = [
    ['card-draw', () => createCardDrawModule()],
    ['pawn', () => createPawnModule()],
    ['stockpile', () => createStockpileModule()],
    ['world', () => createWorldModule()],
    ['needs', () => createNeedsModule()],
    ['gathering', () => createGatheringModule()],
    ['tower-defense', () => createTowerDefenseModule()],
    ['turn-tactics', () => createTurnTacticsModule()],
  ];

  it('每个玩法模块都不断言 requires 别的玩法（requires 为空）', () => {
    for (const [name, make] of factories) {
      expect({ name, requires: make().requires ?? [] }).toEqual({ name, requires: [] });
    }
  });

  it('每个插件单独挂在一个空引擎上都能跑（不依赖别的玩法在场）', async () => {
    // card-draw 单独
    const kCard = Kernel.create({ seed: 1, modules: [createCardDrawModule()] });
    kCard.tick(1);
    expect(getCardDraw(kCard).cards().map((c) => c.id)).toEqual(['_stun']);

    // pawn 单独：能生成棋子，不抛错
    const kPawn = Kernel.create({ seed: 1, modules: [createPawnModule()] });
    const p = getPawn(kPawn).spawnPawn();
    expect(p.kind).toBe('pawn');
    kPawn.tick(1);

    // stockpile 单独
    const kStock = Kernel.create({ seed: 1, modules: [createStockpileModule({ initial: { food: 3 } })] });
    expect(getStockpile(kStock).count('food')).toBe(3);

    // world 单独
    const kWorld = Kernel.create({ seed: 1, modules: [createWorldModule({ initialFeatures: [{ type: 'berry', x: 1, y: 0 }] })] });
    expect(getWorld(kWorld).features()).toHaveLength(1);
    kWorld.tick(1);

    // needs 单独：k.spawn('pawn') 也补默认四维、衰减照跑
    const kNeeds = Kernel.create({ seed: 1, modules: [createNeedsModule()] });
    const e = kNeeds.spawn('pawn');
    expect(Object.keys(e.needs as NeedsValues)).toEqual(['food', 'rest', 'mood', 'san']);
    await kNeeds.tickAsync(1);
    expect((e.needs as NeedsValues).food).toBeCloseTo(89.85, 9);
    expect(getNeeds(kNeeds).food()).toBe(0); // 没挂 stockpile：读粮 = 0，不抛错

    // gathering 单独：投稿两张卡到引擎扩展点，系统推进不抛错
    const kGather = Kernel.create({ seed: 1, modules: [createGatheringModule()] });
    expect(kGather.extensions(CARD_POINT.cards)).toHaveLength(2);
    await kGather.tickAsync(1);

    // tower-defense 单独（非 RimWorld 流派）：到点自己开波，不依赖任何殖民地插件
    const kTd = Kernel.create({ seed: 1, modules: [createTowerDefenseModule({ firstWaveDelay: 1 })] });
    kTd.tick(1);
    expect(getTowerDefense(kTd).state().wave).toBe(1);
    expect(getTowerDefense(kTd).enemies().length).toBeGreaterThan(0);

    // turn-tactics 单独（回合制战棋，又一种非 RimWorld 流派）：摆好棋盘，不依赖任何别的插件
    const kTt = Kernel.create({ seed: 1, modules: [createTurnTacticsModule()] });
    expect(getTurnTactics(kTt).state()).toMatchObject({ round: 1, turn: 'player', winner: null });
    expect(getTurnTactics(kTt).units()).toHaveLength(3);
    expect(getTurnTactics(kTt).hero()?.team).toBe('player');
    kTt.tick(1);
    expect(getTurnTactics(kTt).state().turn).toBe('player'); // 玩家没行动，回合不自己走
  });

  it('任意子集 / 乱序堆叠都能装配推进（提供方缺失时消费方降级不抛错）', async () => {
    const order = (mods: GameplayModule[]) => Kernel.create({ seed: 9, modules: mods });

    // 1) 全六件套乱序：needs 在最前、card-draw 在最后、pawn 在中间
    const k1 = order([
      createGatheringModule(),
      createNeedsModule(),
      createWorldModule({ initialFeatures: [{ type: 'berry', x: 2, y: 0, amount: 3 }] }),
      createStockpileModule({ initial: { food: 5 } }),
      createPawnModule(),
      createCardDrawModule(),
    ]);
    const cd1 = getCardDraw(k1);
    const e1 = getPawn(k1).spawnPawn();
    expect(cd1.actor(e1.id)).toBeDefined(); // 信号 enroll 与装配顺序无关
    expect(e1.pos).toEqual({ x: 0, y: 0 }); // world 的 onSpawn 钩子
    expect(e1.needs).toMatchObject({ food: 90, rest: 90, mood: 70, san: 90 }); // needs 的 onSpawn 钩子
    expect(cd1.cards().map((c) => c.id)).toEqual(
      expect.arrayContaining(['gather_berry', 'chop_tree', 'eat', 'sleep', 'wander']),
    );
    await k1.tickAsync(1);

    // 乱序（但同一份清单）两次跑结果逐位一致
    const runOnce = async () => {
      const kk = order([
        createGatheringModule(),
        createNeedsModule(),
        createWorldModule({ initialFeatures: [{ type: 'berry', x: 2, y: 0, amount: 3 }] }),
        createStockpileModule({ initial: { food: 5 } }),
        createPawnModule(),
        createCardDrawModule(),
      ]);
      getPawn(kk).spawnPawn({ name: '甲' });
      await kk.tickAsync(1);
      await kk.tickAsync(1);
      return kk.stateHash();
    };
    expect(await runOnce()).toBe(await runOnce());

    // 2) needs + pawn + card-draw，不挂 stockpile：吃卡条件不成立，addFood 无操作，衰减照跑
    const k2 = order([createCardDrawModule(), createPawnModule(), createNeedsModule()]);
    const e2 = getPawn(k2).spawnPawn();
    const cd2 = getCardDraw(k2);
    expect(cd2.card('eat')!.condition!(e2, k2)).toBe(false);
    getNeeds(k2).addFood(10);
    expect(getNeeds(k2).food()).toBe(0);
    await k2.tickAsync(1);

    // 3) card-draw + pawn + world + gathering，不挂 stockpile / needs：采集照跑、入库是空操作不抛错
    const k3 = order([createCardDrawModule(), createPawnModule(), createWorldModule(), createGatheringModule()]);
    const e3 = getPawn(k3).spawnPawn();
    getWorld(k3).addFeature('berry', 0, 0, { amount: 2 });
    expect(getCardDraw(k3).forceCard(e3.id, 'gather_berry')).toBe(true);
    await k3.tickAsync(1);
    expect(getWorld(k3).nearestFeature('berry', 0, 0, 10)!.amount).toBe(1);

    // 4) 只有 pawn + world + gathering：没有 card-draw，投稿的卡闲置，不抛错
    const k4 = order([createPawnModule(), createWorldModule(), createGatheringModule()]);
    getPawn(k4).spawnPawn();
    await k4.tickAsync(1);
    expect(k4.extensions(CARD_POINT.cards)).toHaveLength(2);

    // 5) 殖民地六件套 + 两种非 RimWorld 流派（塔防 + 回合制战棋）同一台引擎里叠着跑：互不干扰、都能推进
    const k5 = order([
      createCardDrawModule(),
      createTowerDefenseModule({ firstWaveDelay: 1, waveInterval: 100 }),
      createTurnTacticsModule(),
      createPawnModule(),
      createNeedsModule(),
      createStockpileModule(),
      createWorldModule(),
      createGatheringModule(),
    ]);
    const p5 = getPawn(k5).spawnPawn();
    await k5.tickAsync(1);
    expect(getCardDraw(k5).actor(p5.id)).toBeDefined(); // 殖民地棋子照常抽卡
    expect(getTowerDefense(k5).state().wave).toBe(1); // 塔防照常开波
    expect(getTowerDefense(k5).enemies().length).toBeGreaterThan(0);
    expect(getTurnTactics(k5).state()).toMatchObject({ round: 1, turn: 'player', winner: null }); // 战棋照常摆盘
    expect(getTurnTactics(k5).units()).toHaveLength(3);
  });

  it('finishCard 契约助手：card-draw 挂了就结束当前卡，没挂 = 无操作', async () => {
    const withCd = Kernel.create({ seed: 3, modules: [createCardDrawModule(), createPawnModule()] });
    const e = getPawn(withCd).spawnPawn();
    const cd = getCardDraw(withCd);
    cd.forceCard(e.id, '_stun');
    expect(cd.actor(e.id)!.cardId).toBe('_stun');
    finishCard(withCd, e.id);
    expect(cd.actor(e.id)!.cardId).toBeNull();

    const noCd = Kernel.create({ seed: 3, modules: [createPawnModule()] });
    const e2 = getPawn(noCd).spawnPawn();
    expect(() => finishCard(noCd, e2.id)).not.toThrow();
    expect(noCd.signal(SIGNAL.cardFinish, e2.id)).toEqual([]);
  });
});