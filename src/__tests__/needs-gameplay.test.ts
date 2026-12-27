/**
 * needs-gameplay.test.ts —— v4 第一个真实玩法模块（src/gameplays/needs）契约测试。
 *
 * 钉住：
 *  - 需求按秒衰减走 parallelForEach（parallelTasks['needs.decay'] 纯函数）；系统声明 parallel + access
 *  - 权重钩子：饿了 eat ×4 / gather ×2.5、困了 rest ×5、心情低 wander ×1.5 / social ×2、san 低 fight ×0.5 / rest ×1.5
 *  - 吃：扣 1 份食物、饱食 +40、心情 +2，即时卡 finish → 下一 tick 重抽；没库存时 eat 进不了候选
 *  - 睡：rest < 70 才进候选；action 每秒 +3（旧 sleepRestWild）；rest ≥ 98 提前收工
 *  - 确定性：同 seed 同历史 → stateHash 相同；快照续跑 ≡ 直跑
 *  - NodeParallelExecutor（worker_threads 线程池）与内联串行逐位一致（stateHash / snapshot 全等）
 *  - Cluster（进程内多 shard，单权威）上命令 spawnPawn / handoff 保留 needs 字段、快照续跑一致
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Cluster, Kernel, type GameplayModule } from '../engine';
import { createCardDrawModule, getCardDraw } from '../gameplays/card-draw';
import { createNeedsModule, getNeeds, type NeedsValues } from '../gameplays/needs';
import { createPawnModule, getPawn } from '../gameplays/pawn';
import { createStockpileModule } from '../gameplays/stockpile';
import { NodeParallelExecutor } from '../server/parallel-node';

function mk(): GameplayModule[] {
  return [createCardDrawModule(), createPawnModule(), createStockpileModule(), createNeedsModule()];
}

const fullNeeds = (p: Partial<NeedsValues> = {}): NeedsValues => ({ food: 90, rest: 90, mood: 70, san: 90, ...p });

describe('gameplays/needs —— 需求衰减（按实体并行）', () => {
  it('需求按秒衰减：food/rest -0.15/s、mood -0.05/s、san -0.03/s；parallel 系统声明 access 成单独一批', async () => {
    const k = Kernel.create({ seed: 7, modules: mk() });
    const e = k.spawn('pawn', { needs: fullNeeds() }); // 不 enroll：只测衰减，不掺抽卡卡期

    await k.tickAsync(1);
    const n1 = e.needs as NeedsValues;
    expect(n1.food).toBeCloseTo(89.85, 9);
    expect(n1.rest).toBeCloseTo(89.85, 9);
    expect(n1.mood).toBeCloseTo(69.95, 9);
    expect(n1.san).toBeCloseTo(89.97, 9);

    await k.tickAsync(0.5);
    const n2 = e.needs as NeedsValues;
    expect(n2.food).toBeCloseTo(90 - 0.15 * 1.5, 9);
    expect(n2.rest).toBeCloseTo(90 - 0.15 * 1.5, 9);

    // 衰减系统在 card-draw.behavior 之后单独一批（parallel + access 已声明）
    expect(k.systemBatchIds()).toEqual([['card-draw.behavior'], ['needs.decay.sys']]);
    const sys = k.systemIds();
    expect(sys).toContain('needs.decay.sys');

    // 同步 tick 遇到 async 系统 → 响亮抛错并提示 tickAsync（引擎既有契约）
    expect(() => k.tick(1)).toThrow(/tickAsync/);
  });

  it('衰减下限 clamp 到 0（不会负数）', async () => {
    const k = Kernel.create({ seed: 1, modules: mk() });
    const e = k.spawn('pawn', { needs: fullNeeds({ food: 0.05, rest: 0.05, mood: 0.02, san: 0.01 }) });
    await k.tickAsync(1);
    expect(e.needs).toEqual({ food: 0, rest: 0, mood: 0, san: 0 });
  });
});

describe('gameplays/needs —— 权重钩子（需求只推权重，不是强规则）', () => {
  it('eat / gather 受 food 调制；rest 受 rest 与 san 调制；wander / social 受 mood 调制；fight 受 san 压制', () => {
    const k = Kernel.create({ seed: 3, modules: mk() });
    const cd = getCardDraw(k);
    const needs = getNeeds(k);
    // 探针卡：只为读出 gather / social / fight 三个系列的乘数（base weight 2）
    cd.register({ id: 'probe_gather', label: '探针采集', series: 'gather', weight: 2 });
    cd.register({ id: 'probe_social', label: '探针社交', series: 'social', weight: 2 });
    cd.register({ id: 'probe_fight', label: '探针战斗', series: 'fight', weight: 2 });

    const e = getPawn(k).spawnPawn({ name: 'p', needs: fullNeeds() });
    // 注意：card-draw 权重管线含熟练度因子 0.5 + 0/100 = 0.5（初次未练过）
    expect(cd.cardWeight(e.id, 'eat')).toBeCloseTo(8 * 1 * 0.5, 9); // food 90 → ×1
    expect(cd.cardWeight(e.id, 'sleep')).toBeCloseTo(6 * 1 * 0.5, 9); // rest 90 → ×1，san 90 → ×1
    expect(cd.cardWeight(e.id, 'wander')).toBeCloseTo(3 * 1 * 0.5, 9); // mood 70 → ×1
    expect(cd.cardWeight(e.id, 'probe_gather')).toBeCloseTo(2 * 1 * 0.5, 9);
    expect(cd.cardWeight(e.id, 'probe_social')).toBeCloseTo(2 * 1 * 0.5, 9);
    expect(cd.cardWeight(e.id, 'probe_fight')).toBeCloseTo(2 * 1 * 0.5, 9);

    // 饿了：eat ×4；gather ×2.5
    needs.setNeeds(e.id, { food: 40 });
    expect(cd.cardWeight(e.id, 'eat')).toBeCloseTo(8 * 4 * 0.5, 9);
    expect(cd.cardWeight(e.id, 'probe_gather')).toBeCloseTo(2 * 2.5 * 0.5, 9);
    // 55 以下（<55）温和抬：×1.8 / ×1.4
    needs.setNeeds(e.id, { food: 50 });
    expect(cd.cardWeight(e.id, 'eat')).toBeCloseTo(8 * 1.8 * 0.5, 9);
    expect(cd.cardWeight(e.id, 'probe_gather')).toBeCloseTo(2 * 1.4 * 0.5, 9);

    // 困了：rest ×5（<35）；rest 50 是阈值边界（<50 才 ×2 → 50 应该 ×1）
    needs.setNeeds(e.id, { food: 90, rest: 30 });
    expect(cd.cardWeight(e.id, 'sleep')).toBeCloseTo(6 * 5 * 0.5, 9);
    needs.setNeeds(e.id, { rest: 49 });
    expect(cd.cardWeight(e.id, 'sleep')).toBeCloseTo(6 * 2 * 0.5, 9);
    needs.setNeeds(e.id, { rest: 50 });
    expect(cd.cardWeight(e.id, 'sleep')).toBeCloseTo(6 * 1 * 0.5, 9);

    // 心情低（<70）：wander ×1.5、social ×2；心情够（≥70）不加
    needs.setNeeds(e.id, { rest: 90, mood: 60 });
    expect(cd.cardWeight(e.id, 'wander')).toBeCloseTo(3 * 1.5 * 0.5, 9);
    expect(cd.cardWeight(e.id, 'probe_social')).toBeCloseTo(2 * 2 * 0.5, 9);
    needs.setNeeds(e.id, { mood: 70 });
    expect(cd.cardWeight(e.id, 'wander')).toBeCloseTo(3 * 1 * 0.5, 9);

    // san 低（<40）：fight ×0.5、rest ×1.5
    needs.setNeeds(e.id, { mood: 70, san: 30 });
    expect(cd.cardWeight(e.id, 'probe_fight')).toBeCloseTo(2 * 0.5 * 0.5, 9);
    expect(cd.cardWeight(e.id, 'sleep')).toBeCloseTo(6 * 1 * 1.5 * 0.5, 9);
  });

  it('自然抽卡：饿了且有存粮 → eat 在候选里；没存粮 → eat 进不了候选（只有 wander）', () => {
    const k1 = Kernel.create({ seed: 5, modules: mk() });
    getNeeds(k1).addFood(1);
    const e1 = getPawn(k1).spawnPawn({ needs: fullNeeds({ food: 40 }) });
    const cand1 = getCardDraw(k1).draw(e1.id);
    expect(cand1).not.toBeNull();
    expect(['eat', 'wander']).toContain(cand1!.id);

    const k2 = Kernel.create({ seed: 5, modules: mk() });
    const e2 = getPawn(k2).spawnPawn({ needs: fullNeeds({ food: 40 }) }); // 没存粮
    const cand2 = getCardDraw(k2).draw(e2.id);
    expect(cand2?.id).toBe('wander'); // eat 的 condition 因 stock.food = 0 为 false
  });
});

describe('gameplays/needs —— eat / sleep 种子卡', () => {
  it('eat：扣 1 份存粮、饱食 +40、心情 +2，即时卡 finish（下一 tick 重抽）；随后衰减照常', async () => {
    const k = Kernel.create({ seed: 9, modules: mk() });
    const needs = getNeeds(k);
    const cd = getCardDraw(k);
    needs.addFood(2);
    const e = getPawn(k).spawnPawn({ needs: fullNeeds({ food: 50, mood: 70 }) });
    expect(cd.forceCard(e.id, 'eat')).toBe(true);

    await k.tickAsync(1); // time 0 → 1：先跑 card-draw.behavior（eat 动作），再跑 needs.decay.sys
    expect(needs.food()).toBe(1);
    const n = e.needs as NeedsValues;
    expect(n.food).toBeCloseTo(50 + 40 - 0.15, 9);
    expect(n.mood).toBeCloseTo(70 + 2 - 0.05, 9);
    expect(n.rest).toBeCloseTo(90 - 0.15, 9);
    expect(n.san).toBeCloseTo(90 - 0.03, 9);
    // finish 已结束当前卡 → 下一 tick 会重抽（不再卡在 eat 整个 4s 卡期）
    expect(cd.actor(e.id)!.cardId).toBeNull();
    expect(cd.actor(e.id)!.busyUntil).toBeLessThanOrEqual(k.state.time);

    await k.tickAsync(0.5); // time 1 → 1.5：now ≥ busyUntil → 重抽（抽到 eat 就立刻再吃一口收工；抽到别的卡就挂着）
    const a = cd.actor(e.id)!;
    const totalUses = Object.values(a.uses).reduce((s, n) => s + n, 0);
    expect(totalUses).toBe(2); // 强塞的 eat 一次 + 重抽承诺一次（不再卡在 eat 的 4s 卡期里）
    expect(a.cardId !== null || needs.food() === 0).toBe(true);
  });

  it('sleep：rest < 70 才进候选；每秒 +3（旧 sleepRestWild）；rest ≥ 98 提前收工', async () => {
    const k = Kernel.create({ seed: 10, modules: mk() });
    const needs = getNeeds(k);
    const cd = getCardDraw(k);
    const e = getPawn(k).spawnPawn({ needs: fullNeeds({ rest: 50 }) });

    expect(cd.forceCard(e.id, 'sleep')).toBe(true);
    await k.tickAsync(1);
    // 50 + 3（action） - 0.15（衰减）
    expect((e.needs as NeedsValues).rest).toBeCloseTo(52.85, 9);
    expect(cd.actor(e.id)!.cardId).toBe('sleep');

    // rest → 97：一 tick 的 +3 顶到 100 ≥ 98 → finish（睡饱即醒）
    needs.setNeeds(e.id, { rest: 97 });
    await k.tickAsync(1);
    expect(cd.actor(e.id)!.cardId).toBeNull();
    expect((e.needs as NeedsValues).rest).toBeCloseTo(100 - 0.15, 9);

    // rest ≥ 70：sleep 不在候选里（候选只剩 wander）
    needs.setNeeds(e.id, { rest: 80 });
    expect(cd.draw(e.id)?.id).toBe('wander');
  });
});

describe('gameplays/needs —— 确定性 / 快照续跑 / 并行一致', () => {
  async function runTicks(k: Kernel, ticks: number, dt: number): Promise<void> {
    for (let i = 0; i < ticks; i++) await k.tickAsync(dt);
  }

  function seedWorld(k: Kernel): void {
    const needs = getNeeds(k);
    needs.addFood(5);
    for (let i = 0; i < 6; i++) {
      getPawn(k).spawnPawn({ name: 'p' + i, needs: fullNeeds({ food: 40 + i * 5, rest: 40 + i * 5, mood: 60 + i, san: 50 + i * 5 }) });
    }
  }

  it('同 seed 同历史 → stateHash / snapshot 全等（两次独立跑）', async () => {
    const a = Kernel.create({ seed: 123, modules: mk() });
    seedWorld(a);
    const initialNeeds = JSON.stringify(a.entities('pawn').map((e) => e.needs));
    await runTicks(a, 20, 0.5);

    const b = Kernel.create({ seed: 123, modules: mk() });
    seedWorld(b);
    await runTicks(b, 20, 0.5);

    expect(b.stateHash()).toBe(a.stateHash());
    expect(b.snapshot()).toEqual(a.snapshot());
    // 确实发生了衰减与抽卡（不是空跑）
    expect(JSON.stringify(a.entities('pawn').map((e) => e.needs))).not.toBe(initialNeeds);
    expect(a.entities('pawn').every((e) => Object.keys(getCardDraw(a).actor(e.id)!.uses).length > 0)).toBe(true);
  });

  it('快照续跑 ≡ 直跑：跑 10 tick 存档 → fromSnapshot 再跑 10 tick ≡ 直跑 20 tick', async () => {
    const full = Kernel.create({ seed: 321, modules: mk() });
    seedWorld(full);
    await runTicks(full, 20, 0.5);

    const half = Kernel.create({ seed: 321, modules: mk() });
    seedWorld(half);
    await runTicks(half, 10, 0.5);
    const resumed = Kernel.fromSnapshot(half.snapshot(), mk());
    await runTicks(resumed, 10, 0.5);

    expect(resumed.stateHash()).toBe(full.stateHash());
    expect(resumed.snapshot()).toEqual(full.snapshot());
  });

  it('NodeParallelExecutor（worker 线程池）与内联串行逐位一致', async () => {
    const needsEntry = fileURLToPath(new URL('../gameplays/needs/worker-entry.ts', import.meta.url));
    const inlineK = Kernel.create({ seed: 55, modules: mk() });
    const executor = await NodeParallelExecutor.create({ size: 2, modulesEntry: needsEntry });
    try {
      const poolK = Kernel.create({ seed: 55, modules: mk(), executor });
      for (const k of [inlineK, poolK]) {
        const needs = getNeeds(k);
        needs.addFood(3);
        for (let i = 0; i < 5; i++) getPawn(k).spawnPawn({ name: 'w' + i, needs: fullNeeds({ food: 50 + i, rest: 50 }) });
      }
      for (let i = 0; i < 5; i++) {
        await inlineK.tickAsync(0.5);
        await poolK.tickAsync(0.5);
      }
      expect(poolK.stateHash()).toBe(inlineK.stateHash());
      expect(poolK.snapshot()).toEqual(inlineK.snapshot());
      // 两条路径都真的抽过卡、衰减过（不是空跑）
      expect(poolK.entities('pawn').every((e) => Object.keys(getCardDraw(poolK).actor(e.id)!.uses).length > 0)).toBe(true);
      expect(inlineK.entities('pawn').every((e) => typeof (e.needs as NeedsValues).rest === 'number')).toBe(true);
    } finally {
      await executor.terminate();
    }
  }, 30000);
});

describe('gameplays/needs —— 进程内多 shard Cluster（单权威）', () => {
  it('命令 spawnPawn → tickAsync 衰减；handoff A→B 保留 needs 字段与抽卡账本；快照续跑一致', async () => {
    const specs = () => [
      { id: 'A', modules: mk() },
      { id: 'B', modules: mk() },
    ];
    const c = Cluster.create({ seed: 11, shards: specs() });
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'spawnPawn', args: { name: '鼠A', needs: { food: 60 } } });
    await c.tickAsync(0.5);
    const eid = c.kernel('A').entities('pawn')[0].id;
    expect((c.kernel('A').entity(eid)!.needs as NeedsValues).food).toBeCloseTo(60 - 0.15 * 0.5, 9);

    c.handoff('A', 'B', eid);
    await c.tickAsync(0.5); // 下一 tick 开头在 B 收编
    expect(c.kernel('A').entity(eid)).toBeUndefined();
    const moved = c.kernel('B').entity(eid)!;
    expect(moved).toBeDefined();
    expect(getNeeds(c.kernel('B')).needsOf(eid)).toBeDefined();
    expect(getCardDraw(c.kernel('B')).actor(eid)).toBeDefined(); // 抽卡账本随 handoff 带过去

    await c.tickAsync(0.5);
    expect((moved.needs as NeedsValues).food).toBeLessThan(60);

    // 快照续跑：重启后的 Cluster 与原 Cluster 继续跑 → hash 一致
    const snap = c.snapshot();
    const c2 = Cluster.fromSnapshot(snap, specs());
    await c.tickAsync(0.5);
    await c2.tickAsync(0.5);
    expect(c2.stateHash()).toBe(c.stateHash());
    expect(c2.snapshot()).toEqual(c.snapshot());
  }, 30000);

  it('命令 addFood：target 哪个 shard 就给哪个分区的库存加粮（服务器白名单命令）', async () => {
    const c = Cluster.create({ seed: 12, shards: [{ id: 'A', modules: mk() }, { id: 'B', modules: mk() }] });
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'addFood', args: { n: 7 } });
    await c.tickAsync(0.5);
    expect(getNeeds(c.kernel('A')).food()).toBe(7);
    expect(getNeeds(c.kernel('B')).food()).toBe(0);
  });
});