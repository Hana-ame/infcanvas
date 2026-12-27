/**
 * engine-commandlog-compact.test.ts —— commandLog 压缩 / checkpoint（Gemini 复审剩余 P1 项）。
 *
 * 钉住：
 *  - Cluster / ShardedCluster（WorkerCluster）的 compactCommandLog：只保留最近 N tick，baseTick 进快照；
 *    截断后 stateHash 不变、快照往返保真、handoff 保留序号仍单调；
 *  - Sequencer.commandLogKeepTicks 自动压缩：广播游标随截断回退（不重发旧命令、不漏发新命令），
 *    迟到客户端从压缩后的快照起跑仍与权威逐 tick 对账一致；
 *  - Sequencer.snapshot()/restore：日志全被压掉后仍靠 nextSeq 保持用户命令序号单调，在线副本重推快照后继续一致；
 *  - 非法 keepLastTicks / commandLogKeepTicks 响亮报错。
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Cluster, compareHashes, HANDOFF_COMMAND, type ShardSpec } from '../engine';
import { WorkerCluster } from '../server/cluster-worker';
import { Sequencer, SequencerClient } from '../server/sequencer';
import { createDemoModules } from './helpers/demo-modules';

const demoEntry = fileURLToPath(new URL('./helpers/demo-modules.ts', import.meta.url));

function demoSpects(): ShardSpec[] {
  return [
    { id: 'A', modules: createDemoModules('A', { peer: 'B' }) },
    { id: 'B', modules: createDemoModules('B', { peer: 'A' }) },
  ];
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待超时：${what}`);
}

describe('commandLog 压缩 / checkpoint', () => {
  it('Cluster.compactCommandLog：按 tick 截断、baseTick 进快照、hash 不变、handoff 序号与快照往返保持单调', () => {
    const sp = demoSpects();
    const c = Cluster.create({ seed: 61, shards: sp });
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: 'm1' } });
    c.tick(1); // tick=1, log: spawn@0
    const eid = c.kernel('A').entities('pawn')[0].id;
    c.handoff('A', 'B', eid); // log: handoff@1（保留命令）
    const firstHandoffSeq = c.appliedCommands().at(-1)!.seq;
    expect(firstHandoffSeq).toBeLessThan(0);
    c.tick(1); // tick=2
    c.submit({ tick: 2, seq: 2, target: 'A', type: 'spawn', args: { name: 'm2' } });
    c.tick(1); // tick=3, log: spawn@0, handoff@1, spawn@2

    const hashBefore = c.stateHash();
    const r = c.compactCommandLog(1); // cutoff = 3 - 1 = 2
    expect(r).toEqual({ removed: 2, baseTick: 2 });
    expect(c.appliedCommands().map((x) => x.tick)).toEqual([2]);
    expect(c.stateHash()).toBe(hashBefore); // 压缩日志不改状态指纹

    const snap = c.snapshot();
    expect(snap.baseTick).toBe(2);
    expect(snap.commandLog).toHaveLength(1);
    expect(snap.nextHandoffSeq).toBe(firstHandoffSeq + 1);

    const restored = Cluster.fromSnapshot(snap, sp);
    expect(restored.stateHash()).toBe(hashBefore);
    const snap2 = restored.snapshot();
    expect(snap2.baseTick).toBe(2);
    expect(snap2.commandLog).toEqual(snap.commandLog);
    expect(snap2.nextHandoffSeq).toBe(firstHandoffSeq + 1);

    // 截断后新 handoff 的保留 seq 仍接在旧序号后面，不能从默认起点重来
    restored.handoff('B', 'A', eid);
    expect(restored.appliedCommands().at(-1)!.seq).toBe(firstHandoffSeq + 1);

    expect(() => c.compactCommandLog(-1)).toThrow(/非负整数/);
    expect(() => c.compactCommandLog(1.5)).toThrow(/非负整数/);
  });

  it('WorkerCluster（ShardedCluster）与进程内 Cluster 的压缩/快照字段完全一致，restore 后 handoff 序号同样单调', async () => {
    const sp = demoSpects();
    const ref = Cluster.create({ seed: 62, shards: sp });
    const wc = await WorkerCluster.create({
      seed: 62,
      shards: [
        { id: 'A', modulesEntry: demoEntry, modulesConfig: { peer: 'B' } },
        { id: 'B', modulesEntry: demoEntry, modulesConfig: { peer: 'A' } },
      ],
    });
    try {
      const both = async (dt: number): Promise<void> => {
        ref.tick(dt);
        await wc.tick(dt);
      };
      ref.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: 'w1' } });
      wc.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: 'w1' } });
      await both(1);
      const eid = ref.kernel('A').entities('pawn')[0].id;
      ref.handoff('A', 'B', eid);
      await wc.handoff('A', 'B', eid);
      await both(1);
      ref.submit({ tick: 2, seq: 2, target: 'A', type: 'spawn', args: { name: 'w2' } });
      wc.submit({ tick: 2, seq: 2, target: 'A', type: 'spawn', args: { name: 'w2' } });
      await both(1);

      const rRef = ref.compactCommandLog(1);
      const rWc = wc.compactCommandLog(1);
      expect(rWc).toEqual(rRef);
      expect(await wc.snapshot()).toEqual(ref.snapshot());
      expect(compareHashes(wc.hashes(), ref.hashes())).toEqual({ ok: true, diffs: [] });

      const snap = await wc.snapshot();
      expect(snap.baseTick).toBe(2);
      await wc.restore(snap);
      expect(await wc.snapshot()).toEqual(snap);

      // 压缩后实体仍在 A；再做一次 handoff，序号必须与进程内 Cluster 一致地接续
      const eid2 = ref.kernel('A').entities('pawn')[0].id;
      ref.handoff('A', 'B', eid2);
      await wc.handoff('A', 'B', eid2);
      await both(1);
      expect(wc.appliedCommands().at(-1)!.seq).toBe(ref.appliedCommands().at(-1)!.seq);
      expect(await wc.snapshot()).toEqual(ref.snapshot());
    } finally {
      await wc.terminate();
    }
  }, 30000);

  it('Sequencer 自动压缩（commandLogKeepTicks=0）：广播游标回退正确、迟到快照一致、restore 保 nextSeq 单调', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({
      seed: 33,
      dt: 0.5,
      shards: sp,
      autoTick: false,
      allowCommands: ['spawn'],
      commandLogKeepTicks: 0,
    });
    const c1 = await SequencerClient.connect(seq.url, { specs: sp });
    let c2: SequencerClient | null = null;
    try {
      const a1 = await c1.send('spawn', { name: 'a' }, 'A');
      expect(a1).toEqual({ tick: 0, seq: 1 });
      await seq.step();
      await c1.waitForFrame(0);
      expect(c1.checks.at(-1)!.ok).toBe(true);
      expect(seq.authoritative.appliedCommands()).toHaveLength(0);
      let snap = await seq.snapshot();
      expect(snap.baseTick).toBe(1);
      expect(snap.nextSeq).toBe(2);
      expect(snap.commandLog).toEqual([]);

      const a2 = await c1.send('spawn', { name: 'b' }, 'B');
      expect(a2).toEqual({ tick: 1, seq: 2 });
      const f1 = await seq.step();
      // 游标已随上一轮截断回退：本帧必须有 tick1 的新命令，不能是空帧
      expect(f1.commands.map((c) => c.seq)).toEqual([2]);
      await c1.waitForFrame(1);
      expect(c1.checks.at(-1)!.ok).toBe(true);
      expect(seq.authoritative.appliedCommands()).toHaveLength(0);

      const checkpoint = await seq.snapshot();
      expect(checkpoint.tick).toBe(2);
      expect(checkpoint.nextSeq).toBe(3);
      expect(checkpoint.baseTick).toBe(2);
      expect(checkpoint.commandLog).toEqual([]);

      // 日志压空后新连上的客户端照样从完整 state 快照起跑并对账一致
      c2 = await SequencerClient.connect(seq.url, { specs: sp });
      expect(c2.replica.currentTick).toBe(2);
      expect(c2.replica.stateHash()).toBe(seq.authoritative.stateHash());

      // 越过 checkpoint 再回滚恢复：必须用快照里的 nextSeq=3，而不是从空日志推算成 1
      await c1.send('spawn', { name: 'c' }, 'A'); // tick2 seq3
      await seq.step();
      await c1.waitForFrame(2);
      await c2.waitForFrame(2);
      expect(c1.checks.at(-1)!.ok).toBe(true);
      expect(c2.checks.at(-1)!.ok).toBe(true);
      c2.close();
      c2 = null;

      await seq.restore(checkpoint);
      await waitFor(
        () => c1.replica.currentTick === 2 && c1.lastServerFrame === null,
        '在线副本收到 restore 重推的压缩快照',
      );
      const a3 = await c1.send('spawn', { name: 'd' }, 'A');
      expect(a3).toEqual({ tick: 2, seq: 3 });
      const f2 = await seq.step();
      expect(f2.commands.map((c) => c.seq)).toEqual([3]);
      await waitFor(() => c1.lastServerFrame?.tick === 2 && c1.checks.length > 0, '副本应用恢复后的帧');
      expect(c1.checks.at(-1)!.ok).toBe(true);
      expect(c1.replica.stateHash()).toBe(seq.authoritative.stateHash());

      await expect(seq.compactCommandLog(-1)).rejects.toThrow(/非负整数/);
      expect((await seq.compactCommandLog(1)).remaining).toBe(0);
    } finally {
      c1.close();
      c2?.close();
      await seq.stop();
    }
  }, 30000);

  it('压缩后未广播 handoff tail 仍保留并随下一帧广播（手动压 0 + step 自动压 0 均不丢）', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({
      seed: 35,
      dt: 0.5,
      shards: sp,
      autoTick: false,
      allowCommands: ['spawn'],
      commandLogKeepTicks: 0,
    });
    const c = await SequencerClient.connect(seq.url, { specs: sp });
    try {
      await c.send('spawn', { name: 'mover' }, 'A');
      await seq.step();
      await c.waitForFrame(0);
      expect(c.checks.at(-1)!.ok).toBe(true);
      expect(seq.authoritative.appliedCommands()).toHaveLength(0);

      const snap = await seq.authoritative.snapshot();
      const eid = snap.shards.A.entities.find((e) => e.kind === 'pawn')!.id;
      await seq.handoff('A', 'B', eid); // 当前 tick=1 的未广播 handoff tail
      expect(seq.authoritative.appliedCommands().map((x) => x.type)).toEqual([HANDOFF_COMMAND]);

      // keepLastTicks=0 的 cutoff 是 currentTick，未应用/未广播的当前 tick tail 必须保留
      const r = await seq.compactCommandLog(0);
      expect(r.removed).toBe(0);
      expect(seq.authoritative.appliedCommands().map((x) => x.type)).toEqual([HANDOFF_COMMAND]);

      const f = await seq.step();
      expect(f.commands.map((x) => x.type)).toEqual([HANDOFF_COMMAND]);
      await c.waitForFrame(1);
      expect(c.checks.at(-1)!.ok).toBe(true);
      expect(c.replica.stateHash()).toBe(seq.authoritative.stateHash());
      // 下一帧广播完才被自动压缩掉（不会再留着旧 handoff）
      expect(seq.authoritative.appliedCommands()).toHaveLength(0);
    } finally {
      c.close();
      await seq.stop();
    }
  }, 30000);

  it('手动 compactCommandLog 默认不自动压缩；未给 keepLastTicks 且未配置时响亮报错；非法启动参数直接拒绝', async () => {
    const sp = demoSpects();
    await expect(
      Sequencer.start({ seed: 34, dt: 0.5, shards: sp, autoTick: false, allowCommands: ['spawn'], commandLogKeepTicks: -1 }),
    ).rejects.toThrow(/非负整数/);

    const seq = await Sequencer.start({ seed: 34, dt: 0.5, shards: sp, autoTick: false, allowCommands: ['spawn'] });
    const c = await SequencerClient.connect(seq.url, { specs: sp });
    try {
      await expect(seq.compactCommandLog()).rejects.toThrow(/未指定 keepLastTicks/);
      await c.send('spawn', { name: 'm1' }, 'A');
      await seq.step();
      await c.waitForFrame(0);
      await c.send('spawn', { name: 'm2' }, 'B');
      await seq.step();
      await c.waitForFrame(1);
      expect(seq.authoritative.appliedCommands()).toHaveLength(2);

      // 手动压空旧日志后，下一帧仍只广播新命令、不重播旧命令
      const r = await seq.compactCommandLog(0);
      expect(r).toEqual({ removed: 2, baseTick: 2, remaining: 0 });
      expect(seq.authoritative.appliedCommands()).toHaveLength(0);
      await c.send('spawn', { name: 'm3' }, 'A');
      const f = await seq.step();
      expect(f.commands.map((x) => x.seq)).toEqual([3]);
      await c.waitForFrame(2);
      expect(c.checks.at(-1)!.ok).toBe(true);
      expect(c.replica.stateHash()).toBe(seq.authoritative.stateHash());
    } finally {
      c.close();
      await seq.stop();
    }
  }, 30000);
});