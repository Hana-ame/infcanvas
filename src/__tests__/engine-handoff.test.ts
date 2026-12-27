/**
 * engine-handoff.test.ts —— 分布式底座补全：stateHash 对账 / 实体 handoff（含模块状态）/ epoch 围栏。
 *
 * 钉住：
 *  - Kernel.stateHash / Cluster.hashes / compareHashes：同 seed 同命令 → 一致；改一个 shard → 差异指名到 shard
 *  - 重放：新 Cluster 喂同一份 commandLog → 与权威逐位一致（分布式副本 / 掉线追平的根据）
 *  - Cluster.handoff：源 shard 立刻摘除（实体 + card-draw actor 状态），下一 tick 目标 shard 同 id 收编，状态原样、
 *    之后在目标 shard 继续抽卡；在途 handoff 进快照（fromSnapshot 续跑照样送达）
 *  - adopt：id 冲突 / 非法 id 响亮抛错；adopt 后 spawn 不复用该 id；HANDOFF_KIND 保留，用户不能注册
 *  - resetShard：epoch+1、状态清零、旧世代在途消息作废（droppedStaleCount）、新世代消息照常投递；
 *    投递时的 epoch 围栏（快照里 shard 世代比在途消息新 → 丢弃）
 */
import { describe, expect, it } from 'vitest';
import {
  Cluster,
  compareHashes,
  HANDOFF_KIND,
  Kernel,
  type ShardSpec,
} from '../engine';
import { getCardDraw } from '../gameplays/card-draw';
import { createDemoModules } from './helpers/demo-modules';

function demoSpects(): ShardSpec[] {
  return [
    { id: 'A', modules: createDemoModules('A', { peer: 'B' }) },
    { id: 'B', modules: createDemoModules('B', { peer: 'A' }) },
  ];
}

describe('stateHash —— 状态指纹与副本对账', () => {
  it('Kernel.stateHash：同 state 同指纹（16 hex），与对象 key 插入序无关；state 变则指纹变', () => {
    const a = Kernel.create({ seed: 3 });
    const b = Kernel.create({ seed: 3 });
    expect(a.stateHash()).toBe(b.stateHash());
    expect(a.stateHash()).toMatch(/^[0-9a-f]{16}$/);
    a.spawn('pawn', { x: 1, y: 2 });
    b.spawn('pawn', { y: 2, x: 1 });
    expect(a.stateHash()).toBe(b.stateHash()); // 同字段不同插入序 → 同指纹（stableStringify 排序 key）
    b.entity(1)!.x = 9;
    expect(a.stateHash()).not.toBe(b.stateHash());
  });

  it('Cluster.hashes / stateHash / compareHashes：同 seed 同命令一致；改一个 shard → 差异指名到 shard', () => {
    const specs = demoSpects();
    const run = () => {
      const c = Cluster.create({ seed: 21, shards: specs });
      c.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: 'a' } });
      c.submit({ tick: 0, seq: 2, target: 'B', type: 'spawn', args: { name: 'b' } });
      c.submit({ tick: 1, seq: 0, target: 'A', type: 'pulse', args: { text: 'hi' } });
      for (let t = 0; t < 5; t++) c.tick(0.5);
      return c;
    };
    const c1 = run();
    const c2 = run();
    expect(compareHashes(c1.hashes(), c2.hashes())).toEqual({ ok: true, diffs: [] });
    expect(c1.stateHash()).toBe(c2.stateHash());
    expect(c1.hashes().shards.A).toBe(c2.hashes().shards.A);

    c2.kernel('B').log('tampered');
    const r = compareHashes(c1.hashes(), c2.hashes());
    expect(r.ok).toBe(false);
    expect(r.diffs.some((d) => d.startsWith('shard B'))).toBe(true);
    expect(r.diffs.some((d) => d.startsWith('shard A'))).toBe(false);
    expect(r.diffs.some((d) => d.startsWith('pending'))).toBe(false);

    // tick 不一致也要报
    c2.tick(0.5);
    expect(compareHashes(c1.hashes(), c2.hashes()).diffs.some((d) => d.startsWith('tick'))).toBe(true);
  });

  it('重放：新 Cluster 从同 seed 出发，把 commandLog 按 tick 喂进去 → 与权威逐位一致', () => {
    const specs = demoSpects();
    const auth = Cluster.create({ seed: 99, shards: specs });
    auth.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: 'p1' } });
    auth.submit({ tick: 0, seq: 2, target: 'B', type: 'spawn', args: { name: 'p2' } });
    auth.submit({ tick: 2, seq: 0, target: 'A', type: 'pulse', args: { text: 'x' } });
    auth.submit({ tick: 3, seq: 0, target: '*', type: 'pulse', args: { text: 'all' } });
    auth.submit({ tick: 6, seq: 0, target: 'B', type: 'spawn', args: { name: 'p3' } });
    for (let t = 0; t < 8; t++) auth.tick(0.25);

    const replay = Cluster.create({ seed: 99, shards: specs });
    for (let t = 0; t < 8; t++) {
      for (const cmd of auth.appliedCommands()) if (cmd.tick === t) replay.submit(cmd);
      replay.tick(0.25);
    }
    expect(replay.appliedCommands()).toEqual(auth.appliedCommands());
    expect(compareHashes(replay.hashes(), auth.hashes())).toEqual({ ok: true, diffs: [] });
    expect(replay.stateHash()).toBe(auth.stateHash());
  });
});

describe('实体 handoff —— 跨 shard 迁移，id 不变 + 模块状态随包', () => {
  it('Cluster.handoff：源 shard 立刻摘除（实体 + card-draw actor），下一 tick 目标 shard 同 id 收编并继续抽卡', () => {
    const specs = demoSpects();
    const c = Cluster.create({ seed: 8, shards: specs });
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: '鼠1' } });
    for (let i = 0; i < 3; i++) c.tick(1);
    const a = c.kernel('A');
    const b = c.kernel('B');
    const eid = a.entities('pawn')[0].id;
    const cdA = getCardDraw(a);
    const cdB = getCardDraw(b);
    const before = JSON.parse(JSON.stringify(cdA.actor(eid)!));
    expect(before.cardId).not.toBeNull();
    expect(before.uses.forage ?? before.uses.nap ?? 0).toBeGreaterThan(0);
    const energyBefore = Number(a.entity(eid)!.energy);

    c.handoff('A', 'B', eid);
    // 立刻：源 shard 已摘除实体 + actor 状态；目标 shard 还没收到（消息在途 pending）
    expect(a.entity(eid)).toBeUndefined();
    expect(cdA.actor(eid)).toBeUndefined();
    expect(b.entity(eid)).toBeUndefined();
    const pendingB = c.snapshot().pending.B;
    expect(pendingB).toHaveLength(1);
    expect(pendingB[0].from).toBe('A');
    expect(pendingB[0].kind).toBe(HANDOFF_KIND);

    c.tick(1); // 下一 tick：B 开头收编（HANDOFF_KIND → Kernel.importEntity）
    const moved = b.entity(eid)!;
    expect(moved).toBeDefined();
    expect(moved.id).toBe(eid);
    expect(moved.kind).toBe('pawn');
    expect(moved.name).toBe('鼠1');
    expect(cdB.actor(eid)).toEqual(before); // cardId / busyUntil / uses / mastery 原样
    const sliceA = a.slice<{ order: number[] }>('card-draw', () => ({ order: [] }));
    const sliceB = b.slice<{ order: number[] }>('card-draw', () => ({ order: [] }));
    expect(sliceA.order).not.toContain(eid);
    expect(sliceB.order).toContain(eid);
    expect(b.state.nextId).toBeGreaterThan(eid); // 后续 spawn 不会复用这个 id
    expect(Number(b.entity(eid)!.energy)).toBeGreaterThan(energyBefore); // 迁移后这一 tick 的卡照常生效

    // 之后继续在 B 抽卡 / 行动，A 不再出现该实体
    for (let i = 0; i < 4; i++) c.tick(1);
    expect(a.entity(eid)).toBeUndefined();
    expect(cdB.actor(eid)!.uses).not.toEqual(before.uses); // 至少多抽了一次
  });

  it('handoff 的错误响亮：没有实体 / 源=目标 / 未知目标 shard', () => {
    const specs = demoSpects();
    const c = Cluster.create({ seed: 8, shards: specs });
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: {} });
    c.tick(1);
    const eid = c.kernel('A').entities('pawn')[0].id;
    expect(() => c.handoff('A', 'B', 999)).toThrow(/没有实体/);
    expect(() => c.handoff('A', 'A', eid)).toThrow(/相同/);
    expect(() => c.handoff('A', 'ZZ', eid)).toThrow(/未知 shard/);
    expect(c.kernel('A').entity(eid)).toBeDefined(); // 失败的 handoff 不动源状态
  });

  it('handoff 在途时快照 → fromSnapshot 续跑：目标 shard 照样在下一 tick 收编', () => {
    const specs = demoSpects();
    const c = Cluster.create({ seed: 8, shards: specs });
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: {} });
    c.tick(1);
    const eid = c.kernel('A').entities('pawn')[0].id;
    c.handoff('A', 'B', eid);
    const snap = c.snapshot();
    const c2 = Cluster.fromSnapshot(snap, specs);
    c.tick(1);
    c2.tick(1);
    expect(c2.kernel('B').entity(eid)).toBeDefined();
    expect(compareHashes(c.hashes(), c2.hashes())).toEqual({ ok: true, diffs: [] });
  });
});

describe('adopt / HANDOFF_KIND 保留', () => {
  it('adopt：id 冲突 / 非法 id 抛错；adopt 后 spawn 不复用该 id', () => {
    const k = Kernel.create({ seed: 1 });
    const e = k.adopt({ id: 10, kind: 'pawn', hp: 3 });
    expect(e.id).toBe(10);
    expect(k.spawn('pawn').id).toBe(11);
    expect(() => k.adopt({ id: 10, kind: 'pawn' })).toThrow(/冲突/);
    expect(() => k.adopt({ id: 0, kind: 'pawn' })).toThrow(/非法/);
    expect(() => k.adopt({ id: 20, kind: '' })).toThrow(/非法/);
    // HANDOFF_KIND 是引擎保留 kind：用户 onMessage 不能占
    expect(() => k.onMessage(HANDOFF_KIND, () => {})).toThrow(/保留/);
  });

  it('importEntity：收编 + 逐模块 handoffIn；未知模块的包被忽略（前向兼容）', () => {
    const k = Kernel.create({ seed: 1 });
    const seen: unknown[] = [];
    const mod = {
      id: 'mod.x',
      setup() {},
      handoffIn(_kk: Kernel, eid: number, data: unknown) {
        seen.push([eid, data]);
      },
    };
    const k2 = Kernel.create({ seed: 2, modules: [mod] });
    const e = k2.importEntity({ entity: { id: 7, kind: 'pawn', hp: 5 }, modules: { 'mod.x': { a: 1 }, 'mod.gone': 42 } });
    expect(e.id).toBe(7);
    expect(seen).toEqual([[7, { a: 1 }]]);
  });
});

describe('epoch 围栏（resetShard）', () => {
  it('resetShard：epoch+1、状态清零；旧世代在途消息作废（droppedStaleCount）；新世代消息照常投递', () => {
    const specs = demoSpects();
    const c = Cluster.create({ seed: 4, shards: specs });
    expect(c.epochOf('B')).toBe(0);
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'pulse', args: { text: 'stale', to: 'B' } });
    c.tick(1); // A 发 pulse → pending B（toEpoch = 0）
    expect(c.snapshot().pending.B).toHaveLength(1);
    const droppedBefore = c.droppedStaleCount;
    c.resetShard('B');
    expect(c.epochOf('B')).toBe(1);
    expect(c.droppedStaleCount).toBe(droppedBefore + 1);
    expect(c.snapshot().pending.B).toEqual([]);
    expect(c.kernel('B').state.tick).toBe(0);

    c.submit({ tick: 1, seq: 0, target: 'A', type: 'pulse', args: { text: 'fresh', to: 'B' } });
    c.tick(1); // 新消息进 pending，toEpoch 盖的是新世代 1
    expect(c.snapshot().pending.B[0].toEpoch).toBe(1);
    expect(c.snapshot().pending.B[0].fromEpoch).toBe(0);
    c.tick(1); // 投递并消费
    const logB = c.kernel('B').state.log.map((e) => e.text);
    expect(logB).toHaveLength(1);
    expect(logB[0]).toContain('fresh');
  });

  it('投递时的围栏：快照里 shard 世代比在途消息新 → 消息被丢弃并计数', () => {
    const specs = demoSpects();
    const c = Cluster.create({ seed: 4, shards: specs });
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'pulse', args: { text: 'old-epoch', to: 'B' } });
    c.tick(1);
    const snap = c.snapshot();
    expect(snap.pending.B).toHaveLength(1);
    expect(snap.pending.B[0].toEpoch).toBe(0);
    snap.shards.B.epoch = 5; // 模拟：载入的快照里 B 已换过世代，而 pending 里还挂着旧世代的消息
    const c2 = Cluster.fromSnapshot(snap, specs);
    const dropped = c2.droppedStaleCount;
    c2.tick(1);
    expect(c2.droppedStaleCount).toBe(dropped + 1);
    expect(c2.kernel('B').state.log).toEqual([]);
    expect(c2.kernel('B').state.inbox).toEqual([]);
  });

  it('resetShard 带 state：从给的快照续跑且 epoch 照旧 +1；不给则用 seed 开新局', () => {
    const specs = demoSpects();
    const c = Cluster.create({ seed: 4, shards: specs });
    c.submit({ tick: 0, seq: 1, target: 'B', type: 'spawn', args: { name: 'keep' } });
    c.tick(1);
    const eidB = c.kernel('B').entities('pawn')[0].id;
    expect(eidB).toBe(1_000_001); // shard 按 rank 分 id 段：A=1 起，B=1+ID_STRIDE 起（id 全局唯一 → handoff 保留 id 不撞号）
    expect(c.kernel('A').spawn('pawn').id).toBe(1);
    const st = c.kernel('B').snapshot();
    const k = c.resetShard('B', { state: st });
    expect(k.state.epoch).toBe(1);
    expect(k.state.tick).toBe(st.tick);
    expect(k.entity(eidB)).toBeDefined();
    const k2 = c.resetShard('B', { seed: 12345 });
    expect(k2.state.epoch).toBe(2);
    expect(k2.state.seed).toBe(12345);
    expect(k2.entity(eidB)).toBeUndefined();
    expect(k2.state.idBase).toBe(1_000_001); // 重开一局也还在自己的 id 段里分配
    expect(k2.spawn('pawn').id).toBe(1_000_001);
  });
});