/**
 * engine-sequencer.test.ts —— 网络 Sequencer 原型（WebSocket 权威 + 客户端本地副本）契约测试。
 *
 * 钉住：
 *  - 命令上行 → 权威分配 (tick, seq) ack → step() 应用并广播帧；
 *  - 客户端副本按帧喂命令 + tick(dt) → 与权威 hashes() 逐 tick 对账一致（compareHashes ok）；
 *  - 白名单外命令 / 未知 shard 目标被拒（ack ok:false → reject）；
 *  - 掉线重连：新连接先收全量 snapshot（含 pending / commandLog）→ 与权威同 hash → 继续追帧对账；
 *  - 离线重放：从 seed 出发把 commandLog 按 tick 重放 → 与权威逐位一致（副本追平的根据）；
 *  - 实时模式（autoTick）：定时器自动推进，客户端自动追帧且每帧对账都 ok。
 */
import { describe, expect, it } from 'vitest';
import { Cluster, compareHashes, type ShardSpec } from '../engine';
import { Sequencer, SequencerClient } from '../server/sequencer';
import { createDemoModules } from './helpers/demo-modules';

function demoSpects(): ShardSpec[] {
  return [
    { id: 'A', modules: createDemoModules('A', { peer: 'B' }) },
    { id: 'B', modules: createDemoModules('B', { peer: 'A' }) },
  ];
}

describe('Sequencer（WebSocket 权威）+ SequencerClient 副本', () => {
  it('定序 ack → step 广播 → 副本逐 tick 对账；掉线重连 snapshot 追平；离线重放一致', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({
      seed: 31,
      dt: 0.5,
      shards: sp,
      autoTick: false,
      allowCommands: ['spawn', 'pulse'],
    });
    const c1 = await SequencerClient.connect(seq.url, { specs: sp });
    const c2 = await SequencerClient.connect(seq.url, { specs: sp });
    try {
      expect(c1.replica.currentTick).toBe(0);
      expect(c2.replica.currentTick).toBe(0);

      const ack1 = await c1.send('spawn', { name: 'x' }, 'A');
      expect(ack1).toEqual({ tick: 0, seq: 1 });
      const ack2 = await c2.send('spawn', { name: 'y' }, 'B');
      expect(ack2).toEqual({ tick: 0, seq: 2 });
      const ack3 = await c1.send('pulse', { text: 'hi', to: 'B' }, 'A');
      expect(ack3).toEqual({ tick: 0, seq: 3 });
      await expect(c1.send('hack', {})).rejects.toThrow(/白名单/);
      await expect(c1.send('spawn', {}, 'NOPE')).rejects.toThrow(/未知 shard/);

      await seq.step();
      await c1.waitForFrame(0);
      await c2.waitForFrame(0);
      expect(c1.checks.at(-1)!.ok).toBe(true);
      expect(c2.checks.at(-1)!.ok).toBe(true);
      expect(c1.replica.hashes()).toEqual(seq.authoritative.hashes());
      expect(c1.replica.stateHash()).toBe(seq.authoritative.stateHash());
      expect(c2.replica.stateHash()).toBe(seq.authoritative.stateHash());

      // c2 掉线：服务器照常推进 2 tick（其间 c1 再投一条命令）
      c2.close();
      const ack4 = await c1.send('spawn', { name: 'z' }, 'A');
      expect(ack4.tick).toBe(1);
      await seq.step(); // tick 1
      await c1.waitForFrame(1);
      await seq.step(); // tick 2
      await c1.waitForFrame(2);
      expect(seq.tick).toBe(3);
      expect(c1.checks.at(-1)!.ok).toBe(true);
      expect(c1.replica.stateHash()).toBe(seq.authoritative.stateHash());

      // c2 重连：先收全量快照（tick=3）→ 与权威同 hash → 继续追帧
      const c2b = await SequencerClient.connect(seq.url, { specs: sp });
      expect(c2b.replica.currentTick).toBe(3);
      expect(c2b.replica.stateHash()).toBe(seq.authoritative.stateHash());
      const ack5 = await c2b.send('pulse', { text: 'back', to: 'A' }, 'B');
      expect(ack5.tick).toBe(3);
      await seq.step(); // tick 3
      await c2b.waitForFrame(3);
      await c1.waitForFrame(3);
      expect(c2b.checks.map((c) => c.ok)).toEqual([true]);
      expect(c1.checks.every((c) => c.ok)).toBe(true);
      expect(c2b.replica.stateHash()).toBe(seq.authoritative.stateHash());
      expect(c1.replica.stateHash()).toBe(c2b.replica.stateHash());
      c2b.close();

      // 离线重放：从 seed 出发把 commandLog 按 tick 重放 → 与权威逐位一致
      const replay = Cluster.create({ seed: 31, shards: sp });
      const total = seq.tick;
      for (let t = 0; t < total; t++) {
        for (const cmd of seq.authoritative.appliedCommands()) if (cmd.tick === t) replay.submit(cmd);
        replay.tick(0.5);
      }
      expect(replay.appliedCommands()).toEqual(seq.authoritative.appliedCommands());
      expect(compareHashes(replay.hashes(), seq.authoritative.hashes())).toEqual({ ok: true, diffs: [] });
      // 命令日志按 (tick, seq) 全序、seq 单调
      const seqs = seq.authoritative.appliedCommands().map((c) => c.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(seqs).toEqual([1, 2, 3, 4, 5]);
    } finally {
      c1.close();
      c2.close();
      await seq.stop();
    }
  }, 20000);

  it('实时模式 autoTick：定时器自动推进 tick，客户端连上后自动追帧、每帧对账都 ok', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({
      seed: 5,
      dt: 0.25,
      shards: sp,
      autoTick: true,
      tickMs: 10,
      allowCommands: ['spawn'],
    });
    let client: SequencerClient | null = null;
    try {
      client = await SequencerClient.connect(seq.url, { specs: sp });
      await client.send('spawn', { name: 'live' }, 'A');
      await client.waitForFrame(3);
      expect(client.checks.length).toBeGreaterThan(0);
      expect(client.checks.every((c) => c.ok)).toBe(true);
      // 拿客户端最近一帧的权威 hashes 对账（不和仍在前进的服务器实时状态比）
      const last = client.lastServerFrame!;
      expect(compareHashes(client.replica.hashes(), last.hashes)).toEqual({ ok: true, diffs: [] });
      expect(client.replica.currentTick).toBe(last.tick + 1);
    } finally {
      client?.close();
      await seq.stop();
    }
  }, 20000);
});