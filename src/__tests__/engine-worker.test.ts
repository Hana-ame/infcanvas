/**
 * engine-worker.test.ts —— WorkerCluster（worker_threads 真多核 shard 集群）契约测试。
 *
 * 钉住：同 seed + 同命令 + 同模块入口 ⇒ 与进程内 Cluster 逐 tick 的 hashes() 完全一致（对账 ok），
 * 终态 snapshot 逐字段全等（含 card-draw actor 状态、跨 shard 消息日志、pending），handoff 语义一致；
 * worker 侧错误（没有实体 / 未知命令 / 未知 shard）经 Promise reject 传回主线程。
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Cluster, compareHashes, type ShardSpec, type TickCommand } from '../engine';
import { WorkerCluster } from '../server/cluster-worker';
import { createDemoModules } from './helpers/demo-modules';

const demoEntry = fileURLToPath(new URL('./helpers/demo-modules.ts', import.meta.url));

describe('WorkerCluster —— worker_threads 真多核 shard 集群', () => {
  it('同 seed 同命令：每 tick hashes 一致、终态 snapshot 全等；handoff 也一致', async () => {
    const specs: ShardSpec[] = [
      { id: 'A', modules: createDemoModules('A', { peer: 'B' }) },
      { id: 'B', modules: createDemoModules('B', { peer: 'A' }) },
    ];
    const ref = Cluster.create({ seed: 77, shards: specs });
    const wc = await WorkerCluster.create({
      seed: 77,
      shards: [
        { id: 'A', modulesEntry: demoEntry, modulesConfig: { peer: 'B' } },
        { id: 'B', modulesEntry: demoEntry, modulesConfig: { peer: 'A' } },
      ],
    });
    try {
      expect(wc.shardIds).toEqual(ref.shardIds);
      expect(compareHashes(wc.hashes(), ref.hashes())).toEqual({ ok: true, diffs: [] });

      const both = async (dt: number): Promise<void> => {
        ref.tick(dt);
        await wc.tick(dt);
        expect(compareHashes(wc.hashes(), ref.hashes()).diffs).toEqual([]);
      };
      const submitBoth = (cmd: TickCommand): void => {
        ref.submit(cmd);
        wc.submit(cmd);
      };

      // tick 0：两个 shard 各生一只鼠；A 发 pulse 给 B
      submitBoth({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: '鼠A' } });
      submitBoth({ tick: 0, seq: 2, target: 'B', type: 'spawn', args: { name: '鼠B' } });
      submitBoth({ tick: 0, seq: 3, target: 'A', type: 'pulse', args: { text: 'hello-B', to: 'B' } });
      await both(0.5);
      await both(0.5);
      submitBoth({ tick: 2, seq: 0, target: '*', type: 'pulse', args: { text: 'all' } }); // 广播
      await both(0.5);
      await both(0.5);

      // handoff：A 的实体迁到 B（含 card-draw actor 状态；id 不变）
      const eid = ref.kernel('A').entities('pawn')[0].id;
      ref.handoff('A', 'B', eid);
      await wc.handoff('A', 'B', eid);
      expect(wc.hashes().pending).toBe(ref.hashes().pending);
      await both(0.5); // 下一 tick 目标 shard 收编
      expect(ref.kernel('A').entity(eid)).toBeUndefined();
      expect(ref.kernel('B').entity(eid)).toBeDefined();
      await both(0.5);

      expect(await wc.snapshot()).toEqual(ref.snapshot());
      expect(wc.stateHash()).toBe(ref.stateHash());
      expect(ref.kernel('B').entities('pawn').length).toBe(2);
    } finally {
      await wc.terminate();
    }
  }, 30000);

  it('错误传播：handoff 不存在的实体 / 源=目标 / 未知 shard，未知命令 → Promise reject 且带原因', async () => {
    const wc = await WorkerCluster.create({
      seed: 1,
      shards: [
        { id: 'A', modulesEntry: demoEntry },
        { id: 'B', modulesEntry: demoEntry },
      ],
    });
    try {
      await expect(wc.handoff('A', 'B', 12345)).rejects.toThrow(/没有实体/);
      await expect(wc.handoff('A', 'A', 1)).rejects.toThrow(/相同/);
      await expect(wc.handoff('A', 'ZZ', 1)).rejects.toThrow(/未知 shard/);
      wc.submit({ tick: 0, seq: 0, target: 'A', type: 'nope' });
      await expect(wc.tick(1)).rejects.toThrow(/未知命令/);
    } finally {
      await wc.terminate();
    }
  }, 30000);
});