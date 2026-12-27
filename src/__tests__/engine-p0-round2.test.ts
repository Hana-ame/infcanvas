/**
 * engine-p0-round2.test.ts —— Gemini 第二轮复审抓出的 P0/P1 回归。
 *
 * 覆盖：
 *  - 隔离态拒绝导出撕裂快照（hashes / stateHash / snapshot 都抛已隔离；Sequencer 新连接拿不到快照）
 *  - ShardedCluster.tick() 全管线抛错都置 fault（phase 0 非法 handoff / phase 2 未知 target）
 *  - worker 线程真崩溃退出（process.exit，不触发 error）不再永久挂死：WorkerCluster 与 NodeParallelExecutor 都快速拒绝
 *  - 客户端伪造保留命令 $handoff 一律拒绝（不受 allowCommands 是否配置影响）
 *  - Sequencer.restore 重置广播游标 + 上行 seq + 向在线客户端重推快照（通过 Cluster.restore）
 *  - SequencerClient 快照与在途 frameChain 串行（旧帧不会写回新快照之后）；close 立刻拒绝等待中的 waitForFrame/NextFrame
 *  - WorkerCluster 走 Sequencer.handoff（带模块状态），在线/新连接快照全部一致
 *  - RemoteCluster：RPC 调用超时；分片进程被杀 → 隔离，同端口重启后 restore 自动重连 loadState 恢复
 */
import { createServer as netServer, type AddressInfo, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Cluster,
  compareHashes,
  deriveShardSeed,
  HANDOFF_COMMAND,
  ID_STRIDE,
  type ShardSpec,
  type TickCommand,
} from '../engine';
import { Sequencer, SequencerClient } from '../server/sequencer';
import { WorkerCluster } from '../server/cluster-worker';
import { NodeParallelExecutor } from '../server/parallel-node';
import { RemoteCluster } from '../server/remote-cluster';
import { spawnShardProcess, spawnShardProcesses, type ShardProcessHandle } from '../server/shard-process';
import { createAsyncDemoModules } from './helpers/async-demo-modules';

const asyncEntry = fileURLToPath(new URL('./helpers/async-demo-modules.ts', import.meta.url));
const crashEntry = fileURLToPath(new URL('./helpers/crash-demo-modules.ts', import.meta.url));

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(cond: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(10);
  }
}

describe('第二轮 P0/P1 回归：故障隔离、崩溃退出、恢复与竞态', () => {
  it('隔离态禁止导出撕裂快照：hashes/stateHash/snapshot 抛已隔离；restore 后恢复', async () => {
    const mkSpecs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 0 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 0 }) },
    ];
    const wc = await WorkerCluster.create({
      seed: 201,
      shards: [
        { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
        { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
      ],
    });
    try {
      const snap = await wc.snapshot();
      const before = wc.hashes();
      wc.submit({ tick: 0, seq: 1, target: 'B', type: 'spawn', args: { name: 'bad', boom: true } });
      await expect(wc.tick(0.5)).rejects.toThrow(/分片步进失败/);
      expect(wc.fault).toBeInstanceOf(Error);
      expect(() => wc.hashes()).toThrow(/已隔离/);
      expect(() => wc.stateHash()).toThrow(/已隔离/);
      await expect(wc.snapshot()).rejects.toThrow(/已隔离/);
      await wc.restore(snap);
      expect(wc.fault).toBeNull();
      expect(compareHashes(wc.hashes(), before)).toEqual({ ok: true, diffs: [] });
      expect(await wc.snapshot()).toEqual(snap);
    } finally {
      await wc.terminate();
    }
  }, 20000);

  it('隔离态下 Sequencer 新连接拿不到撕裂快照（sendSnapshot 拒接并断开）', async () => {
    const specs: ShardSpec[] = [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 0 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 0 }) },
    ];
    const seq = await Sequencer.start({
      seed: 202,
      dt: 0.5,
      workerShards: [
        { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
        { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
      ],
      autoTick: false,
      allowCommands: ['spawn'],
    });
    const c1 = await SequencerClient.connect(seq.url, { specs });
    try {
      await c1.send('spawn', { name: 'bad', boom: true }, 'B');
      await expect(seq.step()).rejects.toThrow(/分片步进失败/);
      await expect(SequencerClient.connect(seq.url, { specs })).rejects.toThrow(/已隔离|连接已关闭/);
    } finally {
      c1.close();
      await seq.stop();
    }
  }, 20000);

  it('ShardedCluster.tick() 前半段抛错也置隔离：phase 0 非法 handoff / phase 2 未知 target', async () => {
    const mk = (): Promise<WorkerCluster> =>
      WorkerCluster.create({
        seed: 203,
        shards: [
          { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
          { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
        ],
      });

    const wc1 = await mk();
    try {
      wc1.submit({ tick: 0, seq: -999, target: 'A', type: HANDOFF_COMMAND, args: { from: 'A', to: 'A', eid: 1 } });
      await expect(wc1.tick(0.5)).rejects.toThrow(/相同/);
      expect(wc1.fault).toBeInstanceOf(Error);
      await expect(wc1.tick(0.5)).rejects.toThrow(/已隔离/);
    } finally {
      await wc1.terminate();
    }

    const wc2 = await mk();
    try {
      wc2.submit({ tick: 0, seq: 1, target: 'NOPE', type: 'spawn', args: {} });
      await expect(wc2.tick(0.5)).rejects.toThrow(/未知 shard/);
      expect(wc2.fault).toBeInstanceOf(Error);
      expect(() => wc2.hashes()).toThrow(/已隔离/);
    } finally {
      await wc2.terminate();
    }
  }, 20000);

  it('worker 线程真崩溃退出（process.exit）快速拒绝不挂死：WorkerCluster 与 NodeParallelExecutor', async () => {
    const wc = await WorkerCluster.create({
      seed: 204,
      shards: [
        { id: 'A', modulesEntry: crashEntry },
        { id: 'B', modulesEntry: crashEntry },
      ],
    });
    try {
      const t0 = Date.now();
      wc.submit({ tick: 0, seq: 1, target: 'B', type: 'crash', args: {} });
      await expect(wc.tick(0.5)).rejects.toThrow(/异常退出/);
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(wc.fault).toBeInstanceOf(Error);
      expect(() => wc.hashes()).toThrow(/已隔离/);
      await expect(wc.snapshot()).rejects.toThrow(/已隔离/);
      await expect(wc.tick(0.5)).rejects.toThrow(/已隔离/);
    } finally {
      await wc.terminate();
    }

    const ex = await NodeParallelExecutor.create({ size: 1, modulesEntry: crashEntry });
    try {
      const t0 = Date.now();
      await expect(
        ex.run({ taskId: 'crash.task', seed: 1, tick: 1, domain: 'x', entities: [{ id: 1, kind: 'pawn' }], params: null }),
      ).rejects.toThrow(/异常退出/);
      expect(Date.now() - t0).toBeLessThan(5000);
      // 崩溃后 worker 已死：后续调用立刻拒绝（不会挂在已死线程上）
      await expect(
        ex.run({ taskId: 'crash.task', seed: 1, tick: 2, domain: 'x', entities: [{ id: 1, kind: 'pawn' }], params: null }),
      ).rejects.toThrow(/异常退出/);
    } finally {
      await ex.terminate();
    }
  }, 20000);

  it('客户端伪造保留命令 $handoff 一律拒绝（allowCommands 未配置也不放行）', async () => {
    const specs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 0 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 0 }) },
    ];
    const seq = await Sequencer.start({ seed: 205, dt: 0.5, shards: specs(), autoTick: false }); // 无白名单
    const c = await SequencerClient.connect(seq.url, { specs: specs() });
    try {
      await expect(c.send(HANDOFF_COMMAND, { from: 'A', to: 'B', eid: 1 }, 'A')).rejects.toThrow(/保留命令/);
      // 正常命令仍可用，集群健康
      const ack = await c.send('spawn', { name: 'ok' }, 'A');
      expect(ack).toEqual({ tick: 0, seq: 1 });
      await seq.step();
      await c.waitForFrame(0);
      expect(c.checks.at(-1)!.ok).toBe(true);
      expect(seq.authoritative.appliedCommands().some((x) => x.type === HANDOFF_COMMAND)).toBe(false);
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);

  it('Sequencer.restore：重置广播游标与命令 seq、向在线客户端重推快照，之后继续逐帧对账一致', async () => {
    const specs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 0 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 0 }) },
    ];
    const seq = await Sequencer.start({
      seed: 206,
      dt: 0.5,
      shards: specs(),
      autoTick: false,
      allowCommands: ['spawn'],
    });
    const c = await SequencerClient.connect(seq.url, { specs: specs() });
    try {
      await c.send('spawn', { name: 'one' }, 'A');
      await seq.step();
      await c.waitForFrame(0);
      const snap = await seq.authoritative.snapshot(); // tick 1
      expect(snap.commandLog).toHaveLength(1);

      await c.send('spawn', { name: 'two' }, 'B');
      await seq.step();
      await c.waitForFrame(1);
      expect(c.replica.currentTick).toBe(2);
      expect(seq.authoritative.appliedCommands()).toHaveLength(2);

      await seq.restore(snap); // 广播游标必须回到 1、nextSeq 回到 2，并给在线客户端重推快照
      await waitUntil(() => c.replica.currentTick === 1 && c.checks.length === 0 && c.lastServerFrame === null, '客户端收到重推快照');
      expect(c.replica.stateHash()).toBe(seq.authoritative.stateHash());
      expect(seq.authoritative.appliedCommands()).toHaveLength(1);

      const ack = await c.send('spawn', { name: 'three' }, 'A');
      expect(ack).toEqual({ tick: 1, seq: 2 });
      await seq.step();
      await c.waitForFrame(1);
      expect(c.frameError).toBeNull();
      expect(c.checks.at(-1)!.ok).toBe(true);
      expect(c.replica.stateHash()).toBe(seq.authoritative.stateHash());
      expect(seq.authoritative.appliedCommands().map((x) => x.type)).toEqual(['spawn', 'spawn']);
      expect(seq.authoritative.appliedCommands().map((x) => x.seq)).toEqual([1, 2]);
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);

  it('SequencerClient：快照进 frameChain（不被在途旧帧写回）；close 立即拒绝 waitForFrame/NextFrame', async () => {
    const delayMs = 150;
    const specs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs }) },
    ];
    const seq = await Sequencer.start({
      seed: 207,
      dt: 0.5,
      shards: specs(),
      autoTick: false,
      allowCommands: ['spawn'],
    });
    const c = await SequencerClient.connect(seq.url, { specs: specs() });
    try {
      await c.send('spawn', { name: 'slow' }, 'A');
      await seq.step(); // 服务器返回 frame 0；客户端 applyFrame 的 tickAsync 还要 ~150ms
      const snap = await seq.authoritative.snapshot(); // tick 1
      await seq.restore(snap); // 紧跟 frame 0 之后发出重推快照（此刻客户端旧帧仍在途中）
      await sleep(350); // 等旧帧 applyFrame + 排队中的 applySnapshot 全部收尾
      expect(c.frameError).toBeNull();
      expect(c.checks).toHaveLength(0); // 旧帧若写回，这里会是 1
      expect(c.lastServerFrame).toBeNull(); // 旧帧若写回，这里会是 frame 0
      expect(c.replica.currentTick).toBe(1);
      expect(c.replica.stateHash()).toBe(seq.authoritative.stateHash());

      const p1 = c.waitForFrame(99);
      const p2 = c.waitForNextFrame();
      const t0 = Date.now();
      c.close();
      await expect(p1).rejects.toThrow(/连接已关闭/);
      await expect(p2).rejects.toThrow(/连接已关闭/);
      expect(Date.now() - t0).toBeLessThan(1000); // 不等 8s 超时
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);

  it('WorkerCluster 走 Sequencer.handoff：在线副本与新连接快照一致（带模块状态）', async () => {
    const specs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 0 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 0 }) },
    ];
    const seq = await Sequencer.start({
      seed: 208,
      dt: 0.5,
      workerShards: [
        { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
        { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
      ],
      autoTick: false,
      allowCommands: ['spawn'],
    });
    const c1 = await SequencerClient.connect(seq.url, { specs: specs() });
    let c2: SequencerClient | null = null;
    try {
      await c1.send('spawn', { name: 'x' }, 'A');
      await seq.step();
      await c1.waitForFrame(0);
      const eid = c1.replica.kernel('A').entities('pawn')[0].id;
      await seq.handoff('A', 'B', eid);
      c2 = await SequencerClient.connect(seq.url, { specs: specs() });
      expect(c2.replica.kernel('A').entity(eid)).toBeUndefined();
      expect(c2.replica.snapshot().pending.B).toHaveLength(1);
      await seq.step();
      await c1.waitForFrame(1);
      await c2.waitForFrame(1);
      for (const c of [c1, c2]) {
        expect(c.frameError).toBeNull();
        expect(c.checks.at(-1)!.ok).toBe(true);
        expect(c.replica.stateHash()).toBe(seq.authoritative.stateHash());
      }
      expect(c2.checks).toHaveLength(1);
      expect(c2.replica.kernel('B').entity(eid)).toBeDefined();
      expect(c1.replica.kernel('B').entity(eid)).toBeDefined();
    } finally {
      c1.close();
      c2?.close();
      await seq.stop();
    }
  }, 20000);

  it('RemoteCluster：RPC 调用超时（对端不回包不会永久挂住）', async () => {
    const sockets: Socket[] = [];
    const srv = netServer((sock) => {
      sockets.push(sock);
      sock.on('error', () => {});
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    try {
      const t0 = Date.now();
      await expect(RemoteCluster.create({ seed: 209, shards: [{ id: 'A', port }], timeoutMs: 250 })).rejects.toThrow(/超时/);
      expect(Date.now() - t0).toBeLessThan(3000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 10000);

  it('RemoteCluster：分片进程被杀 → 隔离；同端口重启后 restore 自动重连 loadState 恢复并继续一致', async () => {
    const seed = 210;
    const mkSpecs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 0 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 0 }) },
    ];
    const shards = [
      { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
      { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
    ];
    const dist = await spawnShardProcesses({ seed, shards });
    let replacement: ShardProcessHandle | null = null;
    try {
      const ref = Cluster.create({ seed, shards: mkSpecs() });
      const cmd0: TickCommand = { tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: 'ok' } };
      ref.submit(cmd0);
      dist.cluster.submit(cmd0);
      await ref.tickAsync(0.5);
      await dist.cluster.tick(0.5);
      const snap = await dist.cluster.snapshot();
      const before = ref.hashes();

      const bHandle = dist.handles.find((h) => h.id === 'B')!;
      const bPort = bHandle.port;
      await bHandle.stop(); // 直接杀掉 B 进程（模拟宕机）
      await sleep(100); // 等 TCP close/error 事件落地

      dist.cluster.submit({ tick: 1, seq: 2, target: 'B', type: 'spawn', args: { name: 'bad' } });
      await expect(dist.cluster.tick(0.5)).rejects.toThrow(/分片步进失败/);
      expect(dist.cluster.fault).toBeInstanceOf(Error);
      await expect(dist.cluster.snapshot()).rejects.toThrow(/已隔离/);

      // 同端口起一个新的 B 进程（空世界），restore 时 RpcShardClient 自动重连并 loadState 重建到快照状态
      replacement = await spawnShardProcess({
        shardId: 'B',
        seed: deriveShardSeed(seed, 'B'),
        nextIdBase: 1 + 1 * ID_STRIDE,
        modulesEntry: asyncEntry,
        modulesConfig: { delayMs: 0 },
        port: bPort,
      });
      await dist.cluster.restore(snap);
      expect(dist.cluster.fault).toBeNull();
      expect(compareHashes(dist.cluster.hashes(), before)).toEqual({ ok: true, diffs: [] });

      const freshRef = Cluster.fromSnapshot(snap, mkSpecs());
      const good: TickCommand = { tick: 1, seq: 2, target: 'A', type: 'spawn', args: { name: 'after' } };
      freshRef.submit(good);
      dist.cluster.submit(good);
      await freshRef.tickAsync(0.5);
      await dist.cluster.tick(0.5);
      expect(compareHashes(dist.cluster.hashes(), freshRef.hashes())).toEqual({ ok: true, diffs: [] });
      expect(await dist.cluster.snapshot()).toEqual(freshRef.snapshot());
    } finally {
      if (replacement) await replacement.stop().catch(() => {});
      await dist.stop();
    }
  }, 40000);
});