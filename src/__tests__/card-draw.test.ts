/**
 * card-draw.test.ts —— 抽卡玩法（src/gameplays/card-draw）的契约测试。
 *
 * 钉住「只做抽卡」：
 *  - 权重 = 基础 × 权重钩子 × (0.5 + 有效熟练度/100)
 *  - 条件过滤 → 轮盘赌抽 1 张；无候选 → `_stun` 兜底
 *  - 承诺 duration → 每 tick 调 action → 到期重抽；熟练度 +1.5 / 0.02 每秒惰性衰减
 *  - 钩子面：weightHook / beforeCommit（否决 → 兜底）/ onEnd（expired/replaced/unenroll/vetoed）/ drawGate
 *  - 旧 stepPawn 的 heal 草药预留特判 → 这里由「假 medicine 模块」用 beforeCommit + onEnd 实现
 *  - 确定性 + 同一模块对象可挂多个 Kernel 不串味
 */
import { describe, expect, it } from 'vitest';
import { Kernel } from '../engine';
import {
  CARD_DRAW_MODULE_ID,
  createCardDrawModule,
  getCardDraw,
  type CardDrawOptions,
} from '../gameplays/card-draw';

function make(opts: CardDrawOptions = {}, seed = 42) {
  const k = Kernel.create({ seed, modules: [createCardDrawModule(opts)] });
  const cd = getCardDraw(k);
  return { k, cd };
}

describe('gameplays/card-draw —— 只做抽卡', () => {
  it('模块提供 card-draw api；内置唯一兜底卡 _stun（权重 0）；重复注册抛错', () => {
    const { k, cd } = make();
    expect(k.hasModule(CARD_DRAW_MODULE_ID)).toBe(true);
    expect(cd.cards().map((c) => c.id)).toEqual(['_stun']);
    expect(cd.card('_stun')?.weight).toBe(0);
    expect(() => cd.register({ id: '_stun', label: '重复', series: 'x', weight: 1 })).toThrow(/已存在/);
    expect(() => cd.register({ id: 'neg', label: '负权', series: 'x', weight: -1 })).toThrow(/权重/);
  });

  it('权重 = 基础 × 权重钩子 × (0.5 + 有效熟练度/100)', () => {
    const { k, cd } = make();
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    cd.register({ id: 'work', label: '干活', series: 'build', weight: 10 });
    expect(cd.cardWeight(actor.id, 'work')).toBeCloseTo(5, 10); // 10 × 0.5
    cd.addWeightHook((_a, card) => (card.series === 'build' ? 2 : 1));
    expect(cd.cardWeight(actor.id, 'work')).toBeCloseTo(10, 10); // 10 × 2 × 0.5
    expect(cd.forceCard(actor.id, 'work')).toBe(true); // 触碰：熟练度 0 → 1.5
    expect(cd.cardWeight(actor.id, 'work')).toBeCloseTo(10 * 2 * (0.5 + 1.5 / 100), 10); // 钩子 ×2 仍在
  });

  it('抽中承诺 4 秒 → 到期重抽；熟练度每次 +1.5、久不用按 0.02/s 惰性衰减', () => {
    const { k, cd } = make();
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    cd.register({ id: 'w', label: '干活', series: 'work', weight: 1 });

    k.tick(1); // t=1 → 抽
    const a = cd.actor(actor.id)!;
    expect(a.cardId).toBe('w');
    expect(a.busyUntil).toBeCloseTo(5, 10);
    expect(a.uses.w).toBe(1);
    expect(cd.effectiveMastery(actor.id, 'w')).toBeCloseTo(1.5, 10);

    k.tick(3.9); // t=4.9：还没到期，不重抽
    expect(a.uses.w).toBe(1);

    k.tick(0.2); // t=5.1 → 到期重抽
    expect(a.uses.w).toBe(2);
    // 1.5 − 0.02×4.1 = 1.418 → +1.5 = 2.918
    expect(cd.effectiveMastery(actor.id, 'w')).toBeCloseTo(2.918, 6);

    // 抽卡闸关掉 → 时间流逝但不触碰，验证惰性衰减
    let hold = true;
    cd.addDrawGate(() => !hold);
    k.tick(50); // t=55.1：2.918 − 0.02×50 = 1.918
    expect(cd.effectiveMastery(actor.id, 'w')).toBeCloseTo(1.918, 6);
    hold = false;
    k.tick(1); // t=56.1 放行：再抽一次
    expect(a.uses.w).toBe(3);
    // 1.918 − 0.02×1 = 1.898 → +1.5 = 3.398
    expect(cd.effectiveMastery(actor.id, 'w')).toBeCloseTo(3.398, 6);
  });

  it('熟练度衰减有下限 0，不会变负', () => {
    const { k, cd } = make();
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    cd.register({ id: 'w', label: '干活', series: 'work', weight: 1 });
    k.tick(1);
    expect(cd.effectiveMastery(actor.id, 'w')).toBeCloseTo(1.5, 10);
    cd.addDrawGate(() => false);
    k.tick(1000);
    expect(cd.effectiveMastery(actor.id, 'w')).toBe(0);
  });

  it('无候选（condition 全 false / 权重 0）→ 落回 _stun 兜底，仍承诺默认 4 秒', () => {
    const { k, cd } = make();
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    cd.register({ id: 'never', label: '永不', series: 'x', weight: 5, condition: () => false });
    cd.register({ id: 'zero', label: '零权', series: 'x', weight: 0 });
    k.tick(1);
    const a = cd.actor(actor.id)!;
    expect(a.cardId).toBe('_stun');
    expect(a.busyUntil).toBeCloseTo(5, 10);
    expect(a.uses._stun).toBe(1);
  });

  it('加权轮盘：1:3 权重 ≈ 25% / 75%（4000 次抽样，固定 seed；无状态随机按 tick 取不同样本）', () => {
    const { k, cd } = make();
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    cd.register({ id: 'light', label: '轻', series: 's', weight: 1 });
    cd.register({ id: 'heavy', label: '重', series: 's', weight: 3 });
    const counts: Record<string, number> = { light: 0, heavy: 0 };
    const N = 4000;
    for (let i = 0; i < N; i++) {
      k.state.tick = i; // 随机 = k.rand('card-draw.draw', actor.id)，按 (seed, tick, 域, 角色 id) 取值 → 换 tick 换样本
      const c = cd.draw(actor.id);
      expect(c).not.toBeNull();
      counts[c!.id]++;
    }
    expect(counts.light + counts.heavy).toBe(N);
    expect(counts.light / N).toBeGreaterThan(0.22);
    expect(counts.light / N).toBeLessThan(0.28);
  });

  it('抽卡随机按角色独立：别的角色 enroll / 迁移 / 销毁都不改我这只的抽卡序列；同 tick 重复抽同一个数', () => {
    const run = (withOthers: boolean) => {
      const { k, cd } = make({}, 21);
      cd.register({ id: 'a', label: 'A', series: 's', weight: 2 });
      cd.register({ id: 'b', label: 'B', series: 's', weight: 3 });
      cd.register({ id: 'c', label: 'C', series: 's', weight: 5 });
      const mine = k.spawn('pawn', { name: 'mine' });
      cd.enroll(mine.id);
      let others: number[] = [];
      if (withOthers) {
        others = [k.spawn('pawn', { name: 'o1' }), k.spawn('pawn', { name: 'o2' })].map((e) => e.id);
        for (const id of others) cd.enroll(id);
        cd.forceCard(others[0], 'a');
      }
      const seq: string[] = [];
      for (let t = 0; t < 40; t++) {
        if (withOthers && t === 10) cd.unenroll(others[0]); // 迁移/退出抽卡
        if (withOthers && t === 20) k.despawn(others[1]); // 销毁
        k.tick(1);
        seq.push(String(cd.actor(mine.id)!.cardId));
      }
      return seq.join(',');
    };
    const solo = run(false);
    const noisy = run(true);
    expect(noisy).toBe(solo);
    // 同 tick 同一角色重复调用 → 无状态随机给出同一个结果（draw() 只是预览）
    const { k, cd } = make({}, 33);
    cd.register({ id: 'x', label: 'X', series: 's', weight: 1 });
    cd.register({ id: 'y', label: 'Y', series: 's', weight: 1 });
    const a = k.spawn('pawn', {});
    cd.enroll(a.id);
    expect(cd.draw(a.id)!.id).toBe(cd.draw(a.id)!.id);
  });

  it('确定性：同 seed 两次运行的抽卡序列 / 状态逐字相同', () => {
    const runOnce = () => {
      const { k, cd } = make({}, 7);
      for (let i = 0; i < 3; i++) {
        const actor = k.spawn('pawn', { i });
        cd.enroll(actor.id);
      }
      cd.register({ id: 'a', label: 'A', series: 's', weight: 2 });
      cd.register({ id: 'b', label: 'B', series: 's', weight: 3 });
      cd.register({ id: 'c', label: 'C', series: 's', weight: 5 });
      for (let t = 0; t < 60; t++) k.tick(1);
      return JSON.stringify(k.snapshot());
    };
    expect(runOnce()).toBe(runOnce());
  });

  it('卡 action 每 tick 收到 (actor, kernel, dt)；承诺那一 tick 也会执行', () => {
    const { k, cd } = make();
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    const calls: Array<[number, number]> = [];
    cd.register({
      id: 'act',
      label: '动作',
      series: 's',
      weight: 1,
      action: (a, _kk, dt) => {
        calls.push([a.id, dt]);
      },
    });
    k.tick(0.5); // t=0.5 抽中并立即执行
    k.tick(0.5); // t=1.0
    k.tick(0.5); // t=1.5
    expect(calls.length).toBe(3);
    expect(calls.every(([id, dt]) => id === actor.id && dt === 0.5)).toBe(true);
    for (let i = 0; i < 5; i++) k.tick(0.5); // t=2.0 … 4.0
    expect(calls.length).toBe(8);
    k.tick(0.5); // t=4.5 → 到期重抽同一张（唯一候选）并执行
    expect(calls.length).toBe(9);
    expect(cd.actor(actor.id)!.uses.act).toBe(2);
  });

  it('抽卡内核不碰业务：药材预留由 medicine 式模块用 beforeCommit + onEnd 实现（旧 heal 特判的新写法）', () => {
    const { k, cd } = make({}, 5);
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    cd.register({ id: 'heal', label: '照料', series: 'heal', weight: 100, duration: 8 });

    // 假的 medicine 模块：1 草药/秒，整卡期预留
    let herbs = 0;
    const reserved = new Map<number, number>();
    const endLog: string[] = [];
    cd.addBeforeCommit((a, card) => {
      if (card.id !== 'heal') return true;
      const cost = 1 * (card.duration ?? 4);
      if (herbs < cost) return false; // 不够料 → 否决 → 落回 _stun
      herbs -= cost;
      reserved.set(a.id, cost);
      return true;
    });
    cd.addOnEnd((a, card, reason) => {
      endLog.push(`${reason}:${card.id}`);
      const r = reserved.get(a.id);
      if (r !== undefined) {
        herbs += r;
        reserved.delete(a.id);
      }
    });

    k.tick(1); // t=1 草药 0 → 否决
    let a = cd.actor(actor.id)!;
    expect(a.cardId).toBe('_stun');
    expect(endLog).toContain('vetoed:heal');

    herbs = 8;
    k.tick(4); // t=5：_stun 到期 → 抽中 heal → 预留 8
    a = cd.actor(actor.id)!;
    expect(a.cardId).toBe('heal');
    expect(herbs).toBe(0);
    expect(reserved.get(actor.id)).toBe(8);

    k.tick(8.2); // t=13.2：heal 到期 → onEnd('expired') 归还 8 → 又抽中 heal → 再预留
    expect(endLog).toContain('expired:heal');
    a = cd.actor(actor.id)!;
    expect(a.cardId).toBe('heal');
    expect(herbs).toBe(0);
    expect(reserved.get(actor.id)).toBe(8);
  });

  it('抽卡闸：返回 false 时不抽、不结束当前卡；放行后恢复', () => {
    const { k, cd } = make({}, 3);
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    cd.register({ id: 'idle', label: '闲逛', series: 'wander', weight: 1 });
    let hold = true;
    cd.addDrawGate(() => !hold);
    k.tick(1);
    expect(cd.actor(actor.id)!.cardId).toBeNull();
    k.tick(1);
    expect(cd.actor(actor.id)!.cardId).toBeNull();
    hold = false;
    k.tick(1); // t=3 放行
    expect(cd.actor(actor.id)!.cardId).toBe('idle');
    expect(cd.actor(actor.id)!.busyUntil).toBeCloseTo(7, 10);
  });

  it('forceCard / unenroll 走同一条承诺路径，并对旧卡发 onEnd(replaced / unenroll)', () => {
    const { k, cd } = make({}, 11);
    const actor = k.spawn('pawn', {});
    cd.enroll(actor.id);
    cd.register({ id: 'a', label: 'A', series: 's', weight: 1 });
    cd.register({ id: 'b', label: 'B', series: 's', weight: 1, condition: () => false });
    const reasons: string[] = [];
    cd.addOnEnd((_a, card, reason) => {
      reasons.push(`${reason}:${card.id}`);
    });
    k.tick(1);
    const first = cd.actor(actor.id)!.cardId!;
    expect(first).toBe('a');
    expect(cd.forceCard(actor.id, 'b')).toBe(true);
    expect(cd.actor(actor.id)!.cardId).toBe('b');
    expect(reasons).toContain(`replaced:${first}`);
    expect(cd.forceCard(actor.id, '不存在')).toBe(false);
    cd.unenroll(actor.id);
    expect(cd.actor(actor.id)).toBeUndefined();
    expect(reasons).toContain('unenroll:b');
    const t0 = k.state.time;
    k.tick(20);
    expect(k.state.time).toBeGreaterThan(t0);
    expect(cd.actor(actor.id)).toBeUndefined();
  });

  it('同一模块对象可挂多个 Kernel：注册表 / 状态互不串（setup 每次重建）', () => {
    const mod = createCardDrawModule();
    const k1 = Kernel.create({ seed: 1, modules: [mod] });
    const k2 = Kernel.create({ seed: 1, modules: [mod] });
    const cd1 = getCardDraw(k1);
    const cd2 = getCardDraw(k2);
    cd1.register({ id: 'only1', label: 'X', series: 's', weight: 1 });
    expect(cd1.card('only1')).toBeDefined();
    expect(cd2.card('only1')).toBeUndefined();
    const a1 = k1.spawn('pawn', {});
    cd1.enroll(a1.id);
    k1.tick(1);
    expect(cd1.actor(a1.id)!.cardId).toBe('only1');
    expect(cd2.actor(a1.id)).toBeUndefined();
  });

  it('despawn 实体：card-draw 账本自动清理（不留僵尸数据），对当前卡发 onEnd(unenroll)', () => {
    const { k, cd } = make({}, 17);
    cd.register({ id: 'a', label: 'A', series: 's', weight: 1 });
    const e = k.spawn('pawn', {});
    cd.enroll(e.id);
    k.tick(1);
    expect(cd.actor(e.id)!.cardId).toBe('a');
    const reasons: string[] = [];
    cd.addOnEnd((_a, card, reason) => reasons.push(`${reason}:${card.id}`));
    expect(k.despawn(e.id)).toBe(true);
    expect(cd.actor(e.id)).toBeUndefined();
    const ledger = (k.snapshot() as { slices: Record<string, { order: number[]; actors: Record<string, unknown> }> }).slices['card-draw'];
    expect(ledger.order).toEqual([]);
    expect(Object.keys(ledger.actors)).toEqual([]);
    expect(reasons).toEqual(['unenroll:a']);
    k.tick(1); // 已无账本：再 tick 不会踩空
    expect(cd.actor(e.id)).toBeUndefined();
  });

  it('handoff 迁出（exportEntity → importEntity）：不触发 onEnd，账本保留当前卡跟着走', () => {
    const mod = createCardDrawModule();
    const kA = Kernel.create({ seed: 3, modules: [mod] });
    const kB = Kernel.create({ seed: 3, modules: [mod] });
    const cdA = getCardDraw(kA);
    const cdB = getCardDraw(kB);
    for (const cd of [cdA, cdB]) cd.register({ id: 'a', label: 'A', series: 's', weight: 1 });
    const e = kA.spawn('pawn', { name: '搬家鼠' });
    cdA.enroll(e.id);
    kA.tick(1);
    const ends: string[] = [];
    cdA.addOnEnd((_a, card, reason) => ends.push(`${reason}:${card.id}`));
    const pack = kA.exportEntity(e.id)!;
    expect(ends).toEqual([]); // 迁移不是退出抽卡：不发 onEnd
    expect(cdA.actor(e.id)).toBeUndefined(); // 源分片账本已摘走
    const moved = kB.importEntity(pack);
    expect(moved.name).toBe('搬家鼠');
    expect(cdB.actor(e.id)!.cardId).toBe('a'); // 当前卡跟到新分片
    kB.tick(1);
    expect(cdB.actor(e.id)!.cardId).toBe('a');
  });
});