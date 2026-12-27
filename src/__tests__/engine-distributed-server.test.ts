/**
 * engine-distributed-server.test.ts —— 分布式演算服务器契约测试（独立进程 shard + TCP）。
 *
 * 钉住：
 *  - 每个 shard 跑在自己的独立 OS 进程里（PID 互不相同、都不是测试主进程），通过 TCP（RemoteCluster）通信；
 *  - 同 seed + 同命令 + 同模块入口 ⇒ RemoteCluster 与进程内 Cluster 逐 tick hashes() 一致，终态 snapshot 全等，
 *    handoff 语义一致（id 不变、下一 tick 收编）；
 *  - Sequencer 权威后端换成 remoteShards（真分布式：每个分区一个进程算）后，WebSocket 定序 / 广播帧 / 副本对账 /
 *    掉线重连快照 / 未知 shard 拒绝，协议与进程内后端完全一致；
 *  - Sequencer 权威后端换成 workerShards（每个分区一个 worker 线程）+ autoTick：客户端自动追帧，每帧对账 ok。
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Cluster, compareHashes, type ShardSpec, type TickCommand } from '../engine';
import { Sequencer, SequencerClient } from '../server/sequencer';
import { spawnShardProcesses } from '../server/shard-process';
import { createDemoModules } from './helpers/demo-modules';

const demoEntry = fileURLToPath(new URL('./helpers/demo-modules.ts', import.meta.url));

function demoSpects(): ShardSpec[] {
  return [
    { id: 'A', modules: createDemoModules('A', { peer: 'B' }) },
    { id: 'B', modules: createDemoModules('B', { peer: 'A' }) },
  ];
}

function workerShards(): { id: string; modulesEntry: string; modulesConfig: Record<string, unknown> }[] {
  return [
    { id: 'A', modulesEntry: demoEntry, modulesConfig: { peer: 'B' } },
    { id: 'B', modulesEntry: demoEntry, modulesConfig: { peer: 'A' } },
  ];
}

describe('分布式演算服务器：独立进程 shard（TCP）+ Sequencer 分布式后端', () => {
  it('独立进程分布式：每个 shard 一个自己的 OS 进程（PID 互异且 ≠ 主进程），逐 tick 与进程内 Cluster 逐位一致（含 handoff）', async () => {
    const ref = Cluster.create({ seed: 88, shards: demoSpects() });
    const dist = await spawnShardProcesses({ seed: 88, shards: workerShards() });
    try {
      // 真·多进程：两个 shard 的 PID 互不相同，且都不是测试主进程
      const pids = dist.handles.map((h) => h.pid);
      expect(pids).toHaveLength(2);
      expect(new Set(pids).size).toBe(2);
      expect(pids).not.toContain(process.pid);

      const both = async (dt: number): Promise<void> => {
        ref.tick(dt);
        await dist.cluster.tick(dt);
        expect(compareHashes(dist.cluster.hashes(), ref.hashes()).diffs).toEqual([]);
      };
      const submitBoth = (cmd: TickCommand): void => {
        ref.submit(cmd);
        dist.cluster.submit(cmd);
      };

      // tick 0：两个 shard 各生一只鼠；A 发 pulse 给 B
      submitBoth({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: '鼠A' } });
      submitBoth({ tick: 0, seq: 2, target: 'B', type: 'spawn', args: { name: '鼠B' } });
      submitBoth({ tick: 0, seq: 3, target: 'A', type: 'pulse', args: { text: 'hello-B', to: 'B' } });
      await both(0.5);
      await both(0.5);
      submitBoth({ tick: 2, seq: 0, target: '*', type: 'pulse', args: { text: 'all' } }); // 广播
      await both(0.5);

      // handoff：A 的实体迁到 B（含 card-draw actor 状态；id 不变）
      const eid = ref.kernel('A').entities('pawn')[0].id;
      ref.handoff('A', 'B', eid);
      await dist.cluster.handoff('A', 'B', eid);
      expect(dist.cluster.hashes().pending).toBe(ref.hashes().pending);
      await both(0.5); // 下一 tick 目标 shard 收编
      await both(0.5);

      expect(await dist.cluster.snapshot()).toEqual(ref.snapshot());
      expect(dist.cluster.stateHash()).toBe(ref.stateHash());
      expect(dist.cluster.appliedCommands()).toEqual(ref.appliedCommands());
      expect(dist.cluster.shardIds).toEqual(ref.shardIds);
    } finally {
      await dist.stop();
    }
  }, 40000);

  it('Sequencer 跑在独立进程 shard 后端（remoteShards）：WS 定序 → 广播帧 → 客户端副本逐 tick 比对一致；掉线重连快照追平', async () => {
    const sp = demoSpects();
    const dist = await spawnShardProcesses({ seed: 31, shards: workerShards() });
    const seq = await Sequencer.start({
      seed: 31,
      dt: 0.5,
      remoteShards: dist.handles.map((h) => ({ id: h.id, host: h.host, port: h.port })),
      autoTick: false,
      allowCommands: ['spawn', 'pulse'],
    });
    const c1 = await SequencerClient.connect(seq.url, { specs: sp });
    const c2 = await SequencerClient.connect(seq.url, { specs: sp });
    try {
      expect(new Set(dist.handles.map((h) => h.pid)).size).toBe(2);
      expect(dist.handles.map((h) => h.pid)).not.toContain(process.pid);

      const ack1 = await c1.send('spawn', { name: 'x' }, 'A');
      expect(ack1).toEqual({ tick: 0, seq: 1 });
      const ack2 = await c2.send('spawn', { name: 'y' }, 'B');
      expect(ack2).toEqual({ tick: 0, seq: 2 });
      await c1.send('pulse', { text: 'hi', to: 'B' }, 'A');
      await expect(c1.send('spawn', {}, 'NOPE')).rejects.toThrow(/未知 shard/);

      await seq.step();
      await c1.waitForFrame(0);
      await c2.waitForFrame(0);
      expect(c1.checks.at(-1)!.ok).toBe(true);
      expect(c2.checks.at(-1)!.ok).toBe(true);
      expect(c1.replica.hashes()).toEqual(seq.authoritative.hashes());
      expect(c1.replica.stateHash()).toBe(seq.authoritative.stateHash());
      expect(c2.replica.stateHash()).toBe(seq.authoritative.stateHash());

      // c2 掉线：服务器照常推进，c1 继续对账一致
      c2.close();
      await c1.send('pulse', { text: 'again', to: 'B' }, 'A');
      await seq.step(); // tick 1
      await c1.waitForFrame(1);
      expect(c1.checks.every((c) => c.ok)).toBe(true);
      expect(c1.replica.stateHash()).toBe(seq.authoritative.stateHash());

      // c2 重连：收到的是分布式后端串行取出的全量快照 → 与权威同 hash → 继续追帧对账
      const c2b = await SequencerClient.connect(seq.url, { specs: sp });
      expect(c2b.replica.currentTick).toBe(2);
      expect(c2b.replica.stateHash()).toBe(seq.authoritative.stateHash());
      await c2b.send('spawn', { name: 'back' }, 'A');
      await seq.step(); // tick 2
      await c2b.waitForFrame(2);
      await c1.waitForFrame(2);
      expect(c2b.checks.map((c) => c.ok)).toEqual([true]);
      expect(c1.checks.every((c) => c.ok)).toBe(true);
      expect(c2b.replica.stateHash()).toBe(seq.authoritative.stateHash());
      c2b.close();
    } finally {
      c1.close();
      c2.close();
      await seq.stop();
      await dist.stop();
    }
  }, 60000);

  it('Sequencer 跑在 worker 线程分片后端（workerShards）+ autoTick：客户端连上后自动追帧，每帧比对都 ok', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({
      seed: 5,
      dt: 0.25,
      workerShards: workerShards(),
      autoTick: true,
      tickMs: 15,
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
      await seq.stop(); // 顺带停掉 worker 线程，进程才能退出
    }
  }, 40000);
});