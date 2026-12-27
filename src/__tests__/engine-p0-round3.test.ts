/**
 * engine-p0-round3.test.ts —— Gemini 第三轮复审抓出的 2 个新 P1 + 关键 P2 回归。
 *
 * 覆盖：
 *  - ShardedCluster.restore(snap) 缺片时先整体校验（一个 loadState 都不发、健康集群不被破坏）；
 *    半途 loadState 失败统一置 fault（不再留下“部分 shard 新态、部分旧态且未隔离”的撕裂状态）
 *  - ShardedCluster.snapshot() 取快照期间并发 tick 推进 → 快照作废（不导出跨 tick 混合快照）
 *  - RpcShardClient 建连途中 close() 立刻拒绝（不挂满 timeoutMs，也不因 connect 竞态复活）
 *  - RpcShardClient RPC 超时后丢弃假死 socket，下一次 call() 自动重连（不复用半开连接）
 *  - SequencerClient.close() 立刻拒绝 waitForFrame / waitForNextFrame（不依赖对端回 WS close）
 */
import { createServer as netServer, type AddressInfo, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { ClusterSnapshot, ShardSpec } from '../engine';
import { Sequencer, SequencerClient } from '../server/sequencer';
import { ShardedCluster, type ShardCaller } from '../server/shard-cluster';
import { RpcShardClient } from '../server/remote-cluster';
import { createDemoModules } from './helpers/demo-modules';

class MockCluster extends ShardedCluster {
  constructor(seed: number, clients: Map<string, ShardCaller>) {
    super(seed, clients);
  }
}

function mockClient(fn: (op: string, payload?: Record<string, unknown>) => unknown | Promise<unknown>): ShardCaller {
  return {
    async call<T>(op: string, payload?: Record<string, unknown>): Promise<T> {
      return (await fn(op, payload)) as T;
    },
    async close(): Promise<void> {},
  };
}

function listen(srv: ReturnType<typeof netServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve((srv.address() as AddressInfo).port));
  });
}

describe('第三轮复审回归：restore 完整性、假死重连、建连关闭、close 立刻拒绝', () => {
  it('ShardedCluster.restore 缺片先整体校验：一个 loadState 都不发，健康集群保持健康', async () => {
    const calls: string[] = [];
    const clients = new Map<string, ShardCaller>();
    for (const id of ['A', 'B']) {
      clients.set(
        id,
        mockClient((op) => {
          calls.push(`${id}:${op}`);
          if (op === 'loadState') return { hash: `h${id}` };
          throw new Error(`unexpected ${op}`);
        }),
      );
    }
    const c = new MockCluster(1, clients);
    const snap = {
      seed: 1,
      tick: 0,
      shards: { A: { x: 1 } },
      pending: { A: [], B: [] },
      commandLog: [],
    } as unknown as ClusterSnapshot;
    await expect(c.restore(snap)).rejects.toThrow(/快照缺少 shard B 的状态/);
    expect(calls).toEqual([]);
    expect(c.fault).toBeNull();
  });

  it('ShardedCluster.restore 半途 loadState 失败 → 置 fault 隔离（不只是把错误原样抛出）', async () => {
    let aLoads = 0;
    const clients = new Map<string, ShardCaller>();
    clients.set(
      'A',
      mockClient((op) => {
        if (op === 'loadState') {
          aLoads++;
          return { hash: 'hA' };
        }
        throw new Error(`unexpected A op ${op}`);
      }),
    );
    clients.set(
      'B',
      mockClient((op) => {
        if (op === 'loadState') throw new Error('shard B loadState 爆炸');
        throw new Error(`unexpected B op ${op}`);
      }),
    );
    const c = new MockCluster(2, clients);
    const snap = {
      seed: 2,
      tick: 0,
      shards: { A: { x: 1 }, B: { y: 2 } },
      pending: { A: [], B: [] },
      commandLog: [],
    } as unknown as ClusterSnapshot;
    await expect(c.restore(snap)).rejects.toThrow(/shard B loadState 爆炸/);
    expect(aLoads).toBe(1);
    expect(c.fault).toBeInstanceOf(Error);
    await expect(c.tick(1)).rejects.toThrow(/已隔离/);
    expect(() => c.hashes()).toThrow(/已隔离/);
  });

  it('ShardedCluster.snapshot 期间并发 tick 推进 → 快照作废（不导出跨 tick 混合快照）', async () => {
    let releaseSnapshots!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSnapshots = resolve;
    });
    const clients = new Map<string, ShardCaller>();
    for (const id of ['A', 'B']) {
      clients.set(
        id,
        mockClient(async (op) => {
          if (op === 'snapshot') {
            await gate;
            return { state: id };
          }
          if (op === 'step') return { outbox: [], hash: `h${id}`, tick: 1 };
          throw new Error(`unexpected ${op}`);
        }),
      );
    }
    const c = new MockCluster(3, clients);
    const snapP = c.snapshot();
    // 等 snapshot 已经卡在 A 的 snapshot RPC 上，再让 tick 成功推进
    await Promise.resolve();
    await Promise.resolve();
    await c.tick(0.5);
    releaseSnapshots();
    await expect(snapP).rejects.toThrow(/快照期间集群状态已变化/);
    expect(c.fault).toBeNull();
    expect(c.currentTick).toBe(1);
  });

  it('RpcShardClient 建连途中 close() 立刻拒绝（不挂满 5s timeout）', async () => {
    const sockets: Socket[] = [];
    const srv = netServer((s) => sockets.push(s));
    const port = await listen(srv);
    try {
      const c = new RpcShardClient('127.0.0.1', port, 5000);
      const p = c.ensureSocket();
      const t0 = Date.now();
      await c.close();
      await expect(p).rejects.toThrow(/连接已关闭/);
      expect(Date.now() - t0).toBeLessThan(1000);
      expect((c as unknown as { closed: boolean }).closed).toBe(true);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 15000);

  it('RpcShardClient RPC 超时后丢弃假死连接，下一次 call() 自动重连成功', async () => {
    let conns = 0;
    const sockets: Socket[] = [];
    const srv = netServer((sock) => {
      sockets.push(sock);
      conns++;
      if (conns === 1) return; // 第一条连接收包但永远不回（假死）
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { rid: number };
          sock.write(JSON.stringify({ rid: msg.rid, ok: true, result: { pong: true } }) + '\n');
        }
      });
    });
    const port = await listen(srv);
    const c = new RpcShardClient('127.0.0.1', port, 150);
    try {
      await c.ensureSocket();
      await expect(c.call('hang')).rejects.toThrow(/RPC 超时/);
      expect(conns).toBe(1);
      const r = await c.call<{ pong: boolean }>('ping');
      expect(r).toEqual({ pong: true });
      expect(conns).toBe(2);
    } finally {
      await c.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 15000);

  it('SequencerClient.close() 立刻拒绝 waitForFrame / waitForNextFrame / send ack', async () => {
    const sp: ShardSpec[] = [
      { id: 'A', modules: createDemoModules('A', { peer: 'B' }) },
      { id: 'B', modules: createDemoModules('B', { peer: 'A' }) },
    ];
    const seq = await Sequencer.start({ seed: 36, dt: 0.5, shards: sp, autoTick: false, allowCommands: ['spawn'] });
    const c = await SequencerClient.connect(seq.url, { specs: sp, timeoutMs: 5000 });
    try {
      const got: string[] = [];
      const p1 = c.waitForNextFrame().catch((e: Error) => void got.push(`next:${e.message}`));
      const p2 = c.waitForFrame(99).catch((e: Error) => void got.push(`frame:${e.message}`));
      // 客户端手工把底层 ws 置为“不回 close 帧”的状态：close() 必须自己立刻清等待者，不能等 ws close 事件
      const ws = (c as unknown as { ws: { close: () => void } }).ws;
      ws.close = () => {};
      c.close();
      await Promise.resolve();
      await Promise.resolve();
      expect(got.sort()).toEqual(['frame:连接已关闭', 'next:连接已关闭']);
      await Promise.all([p1, p2]);
      // 关闭后 send 立刻拒绝，不等 ack 超时，也不会调用底层 ws.send
      await expect(c.send('spawn', { name: 'late' }, 'A')).rejects.toThrow(/连接已关闭/);
    } finally {
      await seq.stop();
    }
  }, 15000);
});