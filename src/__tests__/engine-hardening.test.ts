/**
 * engine-hardening.test.ts —— Gemini 第五轮复审后的第一梯队加固回归（P1-1 ~ P1-4 + abb25ef 遗留分支）。
 *
 * 覆盖：
 *  - P1-1 分布式 epoch 围栏与 resetShard：WorkerCluster.resetShard 世代 +1 / pending 作废计数 / 指纹与进程内一致；
 *         新消息盖新世代章；tick 投递时目标世代不匹配的旧消息丢弃计数；Sequencer.resetShard 重推快照
 *  - abb25ef 补测：同 tick 并发 handoff / restore 时 snapshot 立即作废；close 立刻拒绝在途 send ack；ws.send 同步抛错清 timer/acks
 *  - P1-2 背压：慢客户端被踢不影响其他客户端；WS 超大消息被拒；高频突发命令明确 ack 过载；
 *         shard-server writeReply 写缓冲上限 + RpcShardClient 回复缓冲上限小阈值单测
 *  - P1-3 鉴权：Sequencer WS token（无/错 1008 拒且无快照；Bearer / ?token= 正确通过）；
 *         shard-server + RemoteCluster 共享 Token 自动握手、未鉴权被拒、重启自动重连重鉴权+restore；非回环无 Token fail-closed
 *  - P1-4 WorkerCluster RPC 超时快速拒绝并隔离；Sequencer.restore 覆盖 workerShards 后端
 */
import { createServer as httpCreateServer } from 'node:http';
import { connect as netConnect, createServer as netServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket as WsClient, WebSocketServer as WsServer } from 'ws';
import {
  Cluster,
  compareHashes,
  deriveShardSeed,
  ID_STRIDE,
  type ClusterSnapshot,
  type ShardSpec,
  type TickCommand,
} from '../engine';
import { WorkerCluster } from '../server/cluster-worker';
import { RpcShardClient, RemoteCluster } from '../server/remote-cluster';
import { Sequencer, SequencerClient } from '../server/sequencer';
import { ShardedCluster, type ShardCaller } from '../server/shard-cluster';
import { createShardCore } from '../server/shard-core';
import { isLoopbackHost } from '../server/auth';
import { MAX_UNAUTH_INPUT_CHARS, writeReply } from '../server/shard-server';
import { spawnShardProcess, spawnShardProcesses, type ShardProcessHandle } from '../server/shard-process';
import { createAsyncDemoModules } from './helpers/async-demo-modules';
import { createDemoModules } from './helpers/demo-modules';

const demoEntry = fileURLToPath(new URL('./helpers/demo-modules.ts', import.meta.url));
const asyncEntry = fileURLToPath(new URL('./helpers/async-demo-modules.ts', import.meta.url));
const hangEntry = fileURLToPath(new URL('./helpers/hang-modules.ts', import.meta.url));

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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(cond: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(15);
  }
}

function demoSpects(): ShardSpec[] {
  return [
    { id: 'A', modules: createDemoModules('A', { peer: 'B' }) },
    { id: 'B', modules: createDemoModules('B', { peer: 'A' }) },
  ];
}

function demoWorkerShards(): { id: string; modulesEntry: string; modulesConfig: Record<string, unknown> }[] {
  return [
    { id: 'A', modulesEntry: demoEntry, modulesConfig: { peer: 'B' } },
    { id: 'B', modulesEntry: demoEntry, modulesConfig: { peer: 'A' } },
  ];
}

function closeInfo(ws: WsClient, timeoutMs = 3000): Promise<{ code: number; messages: number }> {
  return new Promise((resolve, reject) => {
    let messages = 0;
    ws.on('message', () => messages++);
    ws.on('error', () => {});
    const timer = setTimeout(() => reject(new Error('等待 WS 关闭超时')), timeoutMs);
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, messages });
    });
  });
}

describe('P1-1 分布式 epoch 围栏与 resetShard', () => {
  it('WorkerCluster.resetShard：epoch+1、pending 作废计数、指纹语义与进程内 Cluster 一致；新消息盖新世代章', async () => {
    const seed = 301;
    const ref = Cluster.create({ seed, shards: demoSpects() });
    const wc = await WorkerCluster.create({ seed, shards: demoWorkerShards() });
    try {
      const both = async (dt: number): Promise<void> => {
        ref.tick(dt);
        await wc.tick(dt);
        expect(compareHashes(wc.hashes(), ref.hashes()).diffs).toEqual([]);
      };
      const submitBoth = (cmd: TickCommand): void => {
        ref.submit(cmd);
        wc.submit(cmd);
      };

      submitBoth({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: '待迁鼠' } });
      await both(0.5);
      const entityId = (await wc.snapshot()).shards.A.entities[0].id;
      expect(typeof entityId).toBe('number');
      ref.handoff('A', 'B', entityId);
      await wc.handoff('A', 'B', entityId);
      expect(wc.epochOf('B')).toBe(0);
      expect((await wc.snapshot()).pending.B).toHaveLength(1);

      // 重置 B：旧世代在途 handoff 全部作废并计数；A 世代不变
      ref.resetShard('B', { seed: 777 });
      await wc.resetShard('B', { seed: 777 });
      expect(wc.epochOf('B')).toBe(1);
      expect(ref.epochOf('B')).toBe(1);
      expect(wc.epochOf('A')).toBe(0);
      expect(wc.droppedStaleCount).toBe(1);
      expect(ref.droppedStaleCount).toBe(1);
      expect((await wc.snapshot()).pending.B).toHaveLength(0);
      await both(0.5);
      expect(compareHashes(wc.hashes(), ref.hashes())).toEqual({ ok: true, diffs: [] });

      // 新世代消息：A 再生的实体迁往 B，pending 里的 toEpoch 必须是 1
      submitBoth({ tick: 2, seq: 2, target: 'A', type: 'spawn', args: { name: '新鼠' } });
      await both(0.5);
      const eid2 = (await wc.snapshot()).shards.A.entities.find((e) => e.name === '新鼠')!.id;
      ref.handoff('A', 'B', eid2);
      await wc.handoff('A', 'B', eid2);
      const pendingB = (await wc.snapshot()).pending.B;
      expect(pendingB).toHaveLength(1);
      expect(pendingB[0].toEpoch).toBe(1);
      await both(0.5);
      expect(compareHashes(wc.hashes(), ref.hashes())).toEqual({ ok: true, diffs: [] });
    } finally {
      await wc.terminate();
    }
  }, 30000);

  it('ShardedCluster.tick 投递围栏：pending 中 toEpoch 与目标当前世代不符的旧消息被丢弃并计入 droppedStaleCount', async () => {
    let stepA = 0;
    let stepB = 0;
    const clients = new Map<string, ShardCaller>();
    for (const id of ['A', 'B']) {
      clients.set(
        id,
        mockClient((op, payload) => {
          if (op === 'info') return { hash: 'h0', epoch: 0 };
          if (op === 'exportEntity') return { packet: { eid: 1 }, seq: 1, hash: 'hA', epoch: 0 };
          if (op === 'step') {
            if (id === 'A') stepA++;
            else stepB++;
            return { outbox: [], hash: `h${id}`, tick: 1, epoch: id === 'B' ? 2 : stepA };
          }
          if (op === 'snapshot') return { state: { id, inbox: payload } };
          throw new Error(`unexpected ${id} ${op}`);
        }),
      );
    }
    const c = new MockCluster(302, clients);
    await c.handoff('A', 'B', 1); // pending B: toEpoch 0
    await c.tick(0.1); // B step 回报 epoch=2 → shardEpochs.B=2；且 pending 已被消费
    expect(stepB).toBe(1);
    expect(c.epochOf('B')).toBe(2);
    // 手工塞一条旧世代在途消息（模拟主从短暂失步 / 旧包晚到）
    (c as unknown as { pending: Map<string, unknown[]> }).pending.get('B')!.push({
      from: 'A',
      fromEpoch: 0,
      toEpoch: 0,
      kind: 'user.x',
      data: {},
      seq: 1,
    });
    await c.tick(0.1);
    expect(c.droppedStaleCount).toBe(1);
    expect(stepB).toBe(2);
    expect(c.fault).toBeNull();
  });

  it('shard-core step 第二道围栏直测：过期 toEpoch inbox 丢弃并回传 droppedStale，新世代消息正常消费', async () => {
    const core = await createShardCore({
      shardId: 'A',
      seed: 318,
      modulesEntry: demoEntry,
      modulesConfig: { peer: 'B' },
    });
    type StepRes = { epoch: number; droppedStale: number };
    const stale = (await core.handle({
      op: 'step',
      dt: 0.1,
      commands: [],
      inbox: [{ from: 'B', fromEpoch: 0, toEpoch: 9, kind: 'demo.pulse', data: { text: 'stale', tick: 0 }, seq: 1 }],
    })) as StepRes;
    expect(stale.droppedStale).toBe(1);
    const fresh = (await core.handle({
      op: 'step',
      dt: 0.1,
      commands: [],
      inbox: [{ from: 'B', fromEpoch: 0, toEpoch: 0, kind: 'demo.pulse', data: { text: 'ok', tick: 1 }, seq: 2 }],
    })) as StepRes;
    expect(fresh.droppedStale).toBe(0);
    const reset = (await core.handle({ op: 'resetShard', seed: 999 })) as { epoch: number };
    expect(reset.epoch).toBe(1);
    const afterReset = (await core.handle({
      op: 'step',
      dt: 0.1,
      commands: [],
      inbox: [{ from: 'B', fromEpoch: 0, toEpoch: 0, kind: 'demo.pulse', data: { text: 'old', tick: 2 }, seq: 3 }],
    })) as StepRes;
    expect(afterReset.epoch).toBe(1);
    expect(afterReset.droppedStale).toBe(1);
  });

  it('Sequencer.resetShard：串行执行并向在线客户端重推快照，副本对账继续成立', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({ seed: 303, dt: 0.5, shards: sp, autoTick: false, allowCommands: ['spawn'] });
    const c = await SequencerClient.connect(seq.url, { specs: sp });
    try {
      await c.send('spawn', { name: 'b-before' }, 'B');
      await seq.step();
      await c.waitForFrame(0);
      expect(c.replica.hashes()).toEqual(seq.authoritative.hashes());
      await seq.resetShard('B', { seed: 555 });
      expect((seq.authoritative as Cluster).epochOf('B')).toBe(1);
      await waitUntil(
        () => JSON.stringify(c.replica.hashes()) === JSON.stringify(seq.authoritative.hashes()),
        '客户端收到 resetShard 重推快照',
      );
      expect(c.replica.kernel('B').entities('pawn')).toHaveLength(0);
      await c.send('spawn', { name: 'after-reset' }, 'B');
      await seq.step();
      await c.waitForFrame(1);
      expect(c.frameError).toBeNull();
      expect(c.checks.at(-1)!.ok).toBe(true);
      expect(c.replica.hashes()).toEqual(seq.authoritative.hashes());
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);
});

describe('abb25ef 遗留分支补测：并发 handoff/restore 快照作废、close 拒在途 send、ws.send 抛错清理', () => {
  it('同 tick 并发 handoff 让进行中的 snapshot 作废（stateEpoch 在首个 await 前已递增）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const clients = new Map<string, ShardCaller>();
    for (const id of ['A', 'B']) {
      clients.set(
        id,
        mockClient(async (op) => {
          if (op === 'snapshot') {
            await gate;
            return { state: id };
          }
          if (op === 'exportEntity') return { packet: { eid: 1 }, seq: 1, hash: `h${id}`, epoch: 0 };
          throw new Error(`unexpected ${op}`);
        }),
      );
    }
    const c = new MockCluster(304, clients);
    const snapP = c.snapshot();
    await Promise.resolve();
    await Promise.resolve();
    await c.handoff('A', 'B', 1);
    release();
    await expect(snapP).rejects.toThrow(/快照期间集群状态已变化/);
    expect(c.fault).toBeNull();
  });

  it('同 tick 并发 restore 让进行中的 snapshot 作废（stateEpoch 在首个 await 前已递增）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const clients = new Map<string, ShardCaller>();
    for (const id of ['A', 'B']) {
      clients.set(
        id,
        mockClient(async (op) => {
          if (op === 'snapshot') {
            await gate;
            return { state: id };
          }
          if (op === 'loadState') return { hash: `h${id}`, epoch: 0 };
          throw new Error(`unexpected ${op}`);
        }),
      );
    }
    const c = new MockCluster(305, clients);
    const snapP = c.snapshot();
    await Promise.resolve();
    await Promise.resolve();
    const snap = {
      seed: 305,
      tick: 0,
      shards: { A: { a: 1 }, B: { b: 2 } },
      pending: { A: [], B: [] },
      commandLog: [],
    } as unknown as ClusterSnapshot;
    await c.restore(snap);
    release();
    await expect(snapP).rejects.toThrow(/快照期间集群状态已变化/);
    expect(c.fault).toBeNull();
  });

  it('SequencerClient.close 立刻拒绝在途 send 的 ack（不等 8s 超时/不进 dead 队列）', async () => {
    const slowSpecs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 200 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 200 }) },
    ];
    const seq = await Sequencer.start({
      seed: 306,
      dt: 0.5,
      shards: slowSpecs(),
      autoTick: false,
      allowCommands: ['spawn'],
    });
    const c = await SequencerClient.connect(seq.url, { specs: slowSpecs(), timeoutMs: 6000 });
    try {
      const stepP = seq.step(); // 卡在 200ms 异步步进里，命令队列被占住
      await sleep(30);
      const sendP = c.send('spawn', { name: 'in-flight' }, 'A');
      const t0 = Date.now();
      c.close();
      await expect(sendP).rejects.toThrow(/连接已关闭/);
      expect(Date.now() - t0).toBeLessThan(500);
      await stepP;
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);

  it('SequencerClient.connect 等快照超时：主动 terminate 底层连接（不泄漏悬挂 socket）', async () => {
    const srv = httpCreateServer((_req, res) => res.end('ok'));
    const wss = new WsServer({ server: srv });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    try {
      await expect(
        SequencerClient.connect(`ws://127.0.0.1:${port}`, { specs: demoSpects(), timeoutMs: 150 }),
      ).rejects.toThrow(/等待 Sequencer 快照超时/);
      await waitUntil(() => wss.clients.size === 0, '超时后服务端连接被清理', 1500);
    } finally {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 10000);

  it('SequencerClient.send 时 ws.send 同步抛错：立刻 reject 且清理 acks（不泄漏 timer）', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({ seed: 307, dt: 0.5, shards: sp, autoTick: false, allowCommands: ['spawn'] });
    const c = await SequencerClient.connect(seq.url, { specs: sp, timeoutMs: 1000 });
    try {
      const ws = (c as unknown as { ws: WsClient }).ws;
      const orig = ws.send.bind(ws);
      ws.send = (() => {
        throw new Error('send boom');
      }) as typeof ws.send;
      await expect(c.send('spawn', { name: 'x' }, 'A')).rejects.toThrow(/send boom/);
      const acks = (c as unknown as { acks: Map<number, unknown> }).acks;
      expect(acks.size).toBe(0);
      ws.send = orig;
      await c.send('spawn', { name: 'y' }, 'A'); // 后续命令仍可用
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);
});

describe('P1-2 慢客户端背压、消息/队列/缓冲上限', () => {
  it('慢客户端（发送缓冲超上限）被踢且不影响其他客户端照常收帧', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({
      seed: 308,
      dt: 0.5,
      shards: sp,
      autoTick: false,
      allowCommands: ['spawn'],
      maxClientBufferedBytes: 1024,
    });
    const c = await SequencerClient.connect(seq.url, { specs: sp });
    try {
      const close = vi.fn();
      const terminate = vi.fn();
      const send = vi.fn();
      const slow = {
        readyState: WsClient.OPEN,
        bufferedAmount: 4096,
        close,
        terminate,
        send,
      } as unknown as WsClient;
      const clients = (seq as unknown as { clients: Set<WsClient> }).clients;
      clients.add(slow);
      await c.send('spawn', { name: 'ok' }, 'A');
      await seq.step();
      await c.waitForFrame(0);
      expect(close).toHaveBeenCalledWith(1008, 'slow client');
      expect(terminate).toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(clients.has(slow)).toBe(false);
      expect(c.checks.at(-1)!.ok).toBe(true);
      expect(c.replica.hashes()).toEqual(seq.authoritative.hashes());
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);

  it('WS 单条消息超过 maxPayloadBytes 被拒（连接关闭），服务器保持健康', async () => {
    const sp = demoSpects();
    const seq = await Sequencer.start({
      seed: 309,
      dt: 0.5,
      shards: sp,
      autoTick: false,
      allowCommands: ['spawn'],
      maxPayloadBytes: 256,
    });
    const c = await SequencerClient.connect(seq.url, { specs: sp });
    try {
      await expect(c.send('spawn', { name: 'x'.repeat(2000) }, 'A')).rejects.toThrow(/连接已关闭|超时/);
      const c2 = await SequencerClient.connect(seq.url, { specs: sp });
      try {
        await c2.send('spawn', { name: 'small' }, 'A');
        await seq.step();
        await c2.waitForFrame(0);
        expect(c2.checks.at(-1)!.ok).toBe(true);
      } finally {
        c2.close();
      }
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);

  it('单连接高频突发命令超过 maxPendingCmdsPerClient：超出部分直接回 ack:false 命令队列过载', async () => {
    const slowSpecs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 200 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 200 }) },
    ];
    const seq = await Sequencer.start({
      seed: 310,
      dt: 0.5,
      shards: slowSpecs(),
      autoTick: false,
      allowCommands: ['spawn'],
      maxPendingCmdsPerClient: 2,
    });
    const c = await SequencerClient.connect(seq.url, { specs: slowSpecs(), timeoutMs: 4000 });
    try {
      const stepP = seq.step(); // 先占住串行队列 ~200ms
      await sleep(30);
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) => c.send('spawn', { name: `burst${i}` }, 'A')),
      );
      await stepP;
      const okCount = results.filter((r) => r.status === 'fulfilled').length;
      const overload = results.filter(
        (r) => r.status === 'rejected' && /命令队列过载/.test(String((r as PromiseRejectedResult).reason)),
      ).length;
      expect(okCount).toBe(2);
      expect(overload).toBe(4);
    } finally {
      c.close();
      await seq.stop();
    }
  }, 20000);

  it('RpcShardClient 启用 Token 时：auth 往返期间并发 call()/ensureSocket() 必须等待鉴权完成，不能提前发未鉴权请求', async () => {
    const ops: string[] = [];
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((r) => (releaseAuth = r));
    const sockets: import('node:net').Socket[] = [];
    const srv = netServer((sock) => {
      sockets.push(sock);
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { rid: number; op: string };
          ops.push(msg.op);
          if (msg.op === 'auth') {
            void authGate.then(() => sock.write(JSON.stringify({ rid: msg.rid, ok: true, result: { ok: true } }) + '\n'));
          } else if (msg.op === 'info') {
            sock.write(JSON.stringify({ rid: msg.rid, ok: true, result: { hash: 'ok', epoch: 0 } }) + '\n');
          }
        }
      });
      sock.on('error', () => {});
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    try {
      const c = new RpcShardClient('127.0.0.1', port, 2000, 'token-319');
      try {
        const ensureP = c.ensureSocket();
        await waitUntil(() => ops.includes('auth'), '服务端收到 auth');
        // auth 还没回包：并发 call() 与再次 ensureSocket() 都必须挂起等待，不能提前发出 info
        const infoP = c.call<{ hash: string }>('info');
        const ensure2 = c.ensureSocket();
        await sleep(30);
        expect(ops).toEqual(['auth']);
        releaseAuth();
        await ensureP;
        await ensure2;
        const info = await infoP;
        expect(info.hash).toBe('ok');
        expect(ops).toEqual(['auth', 'info']);
      } finally {
        await c.close();
      }
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 10000);

  it('RemoteCluster + shard-server resetShard 端到端：epoch+1、旧 pending 作废、新世界清空且后续 tick 正常', async () => {
    const seed = 320;
    const dist = await spawnShardProcesses({ seed, shards: demoWorkerShards() });
    try {
      dist.cluster.submit({ tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: 'x' } });
      await dist.cluster.tick(0.5);
      const eid = (await dist.cluster.snapshot()).shards.A.entities[0].id;
      await dist.cluster.handoff('A', 'B', eid);
      expect(await dist.cluster.epochOf('B')).toBe(0);
      expect((await dist.cluster.snapshot()).pending.B).toHaveLength(1);
      await dist.cluster.resetShard('B', { seed: 888 });
      expect(dist.cluster.epochOf('B')).toBe(1);
      expect(dist.cluster.droppedStaleCount).toBe(1);
      expect((await dist.cluster.snapshot()).pending.B).toHaveLength(0);
      expect((await dist.cluster.snapshot()).shards.B.entities).toHaveLength(0);
      await dist.cluster.tick(0.5);
      expect(dist.cluster.fault).toBeNull();
      dist.cluster.submit({ tick: 2, seq: 2, target: 'B', type: 'spawn', args: { name: 'fresh' } });
      await dist.cluster.tick(0.5);
      expect((await dist.cluster.snapshot()).shards.B.entities.map((e) => e.name)).toEqual(['fresh']);
    } finally {
      await dist.stop();
    }
  }, 30000);

  it('shard-server writeReply 写缓冲超限直接 destroy；RpcShardClient 回复缓冲超过小阈值丢弃连接', async () => {
    const destroy = vi.fn();
    const write = vi.fn();
    const fakeSocket = { destroyed: false, writable: true, writableLength: 100, destroy, write };
    writeReply(fakeSocket as unknown as Parameters<typeof writeReply>[0], { ok: true }, 10);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();

    const fakeOk = { destroyed: false, writable: true, writableLength: 0, destroy: vi.fn(), write: vi.fn() };
    writeReply(fakeOk as unknown as Parameters<typeof writeReply>[0], { ok: true }, 10);
    expect(fakeOk.write).toHaveBeenCalledWith('{"ok":true}\n');

    // RpcShardClient 回复缓冲小阈值：服务端只发无换行的超长片段 → 客户端丢弃连接并拒绝等待者
    const srv = netServer((sock) => {
      sock.on('error', () => {});
      sock.on('data', () => {
        sock.write('x'.repeat(200));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    try {
      const c = await RpcShardClient.connect('127.0.0.1', port, 2000, undefined, 64);
      try {
        await expect(c.call('info')).rejects.toThrow(/回复缓冲超过上限|连接已关闭/);
      } finally {
        await c.close();
      }
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 10000);
});

describe('P1-3 Token 鉴权：Sequencer WS + shard TCP 共享 Token / 重启重鉴权 / fail-closed', () => {
  it('Sequencer：无 token / 错 token 握手 1008 拒且无快照；Bearer 与 ?token= 正确通过', async () => {
    const sp = demoSpects();
    const token = 'seq-secret-313';
    const seq = await Sequencer.start({
      seed: 313,
      dt: 0.5,
      shards: sp,
      autoTick: false,
      allowCommands: ['spawn'],
      authToken: token,
    });
    let c: SequencerClient | null = null;
    const raw: WsClient[] = [];
    try {
      const wsNo = new WsClient(seq.url);
      raw.push(wsNo);
      const noInfo = await closeInfo(wsNo);
      expect(noInfo.code).toBe(1008);
      expect(noInfo.messages).toBe(0);

      const wsBad = new WsClient(seq.url, { headers: { authorization: 'Bearer wrong' } });
      raw.push(wsBad);
      const badInfo = await closeInfo(wsBad);
      expect(badInfo.code).toBe(1008);
      expect(badInfo.messages).toBe(0);

      await expect(SequencerClient.connect(seq.url, { specs: sp, token: 'wrong' })).rejects.toThrow(/连接被拒绝（1008/);

      // Bearer header 正确
      c = await SequencerClient.connect(seq.url, { specs: sp, token });
      await c.send('spawn', { name: 'authed' }, 'A');
      await seq.step();
      await c.waitForFrame(0);
      expect(c.checks.at(-1)!.ok).toBe(true);
      c.close();

      // ?token= 正确也能拿到快照
      const wsQ = new WsClient(`${seq.url}/?token=${token}`);
      raw.push(wsQ);
      const snapshot = await new Promise<{ t: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('等待快照超时')), 2000);
        wsQ.on('message', (d) => {
          const msg = JSON.parse(d.toString()) as { t: string };
          if (msg.t === 'snapshot') {
            clearTimeout(timer);
            resolve(msg);
          }
        });
        wsQ.on('error', reject);
      });
      expect(snapshot.t).toBe('snapshot');
    } finally {
      c?.close();
      for (const ws of raw) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
      await seq.stop();
    }
  }, 20000);

  it('Sequencer(remoteShards) + shard-server 共享 Token：未鉴权/错 token 被拒；重启自动重连重鉴权 + restore 恢复', async () => {
    const seed = 314;
    const token = 'shard-secret-314';
    const sp = demoSpects();
    const dist = await spawnShardProcesses({ seed, shards: demoWorkerShards(), authToken: token });
    let replacement: ShardProcessHandle | null = null;
    let seq: Sequencer | null = null;
    let client: SequencerClient | null = null;
    try {
      // RemoteCluster 自动完成了 auth，可直接使用
      const bHandle = dist.handles.find((h) => h.id === 'B')!;
      const unauth = new RpcShardClient('127.0.0.1', bHandle.port, 2000);
      try {
        await expect(unauth.call('info')).rejects.toThrow(/未鉴权/);
      } finally {
        await unauth.close();
      }
      await expect(RpcShardClient.connect('127.0.0.1', bHandle.port, 2000, 'wrong')).rejects.toThrow(/鉴权失败/);

      seq = await Sequencer.start({
        seed,
        dt: 0.5,
        remoteShards: dist.handles.map((h) => ({ id: h.id, host: h.host, port: h.port })),
        authToken: token,
        autoTick: false,
        allowCommands: ['spawn'],
      });
      client = await SequencerClient.connect(seq.url, { specs: sp, token });
      await client.send('spawn', { name: 'ok' }, 'A');
      await seq.step();
      await client.waitForFrame(0);
      expect(client.checks.at(-1)!.ok).toBe(true);
      const snap = await seq.authoritative.snapshot();
      const hashesAtSnap = seq.authoritative.hashes();

      // 杀掉 B 进程 → 集群隔离 → 同端口起带同一 Token 的新 B → restore 自动重连 + auth + loadState 恢复
      await bHandle.stop();
      await sleep(100);
      dist.cluster.submit({ tick: 1, seq: 99, target: 'B', type: 'spawn', args: { name: 'bad' } });
      await expect(dist.cluster.tick(0.5)).rejects.toThrow(/分片步进失败/);
      expect(dist.cluster.fault).toBeInstanceOf(Error);

      replacement = await spawnShardProcess({
        shardId: 'B',
        seed: deriveShardSeed(seed, 'B'),
        nextIdBase: 1 + 1 * ID_STRIDE,
        modulesEntry: demoEntry,
        modulesConfig: { peer: 'A' },
        port: bHandle.port,
        authToken: token,
      });
      await dist.cluster.restore(snap);
      expect(dist.cluster.fault).toBeNull();
      expect(compareHashes(dist.cluster.hashes(), hashesAtSnap).diffs).toEqual([]);
      await waitUntil(
        () => JSON.stringify(client!.replica.hashes()) === JSON.stringify(seq!.authoritative.hashes()),
        'restore 后在线客户端重推快照追平',
      );
      const ack = await client.send('spawn', { name: 'after-restore' }, 'A');
      expect(ack.tick).toBe(1); // 快照恢复回 tick=1
      await seq.step();
      await client.waitForFrame(1);
      expect(client.checks.at(-1)!.ok).toBe(true);
      expect(client.replica.hashes()).toEqual(seq.authoritative.hashes());
    } finally {
      client?.close();
      if (seq) await seq.stop();
      await dist.stop();
      if (replacement) await replacement.stop();
    }
  }, 60000);

  it('非回环地址无 Token fail-closed：Sequencer / RemoteCluster / shard-server 启动都拒绝', async () => {
    await expect(
      Sequencer.start({ seed: 315, dt: 0.5, shards: demoSpects(), host: '0.0.0.0', autoTick: false }),
    ).rejects.toThrow(/拒绝在非回环地址/);

    await expect(
      RemoteCluster.create({ seed: 315, shards: [{ id: 'A', host: '192.0.2.10', port: 12345 }] }),
    ).rejects.toThrow(/拒绝无 Token/);

    await expect(
      spawnShardProcess({ shardId: 'A', seed: 315, modulesEntry: demoEntry, host: '0.0.0.0' }),
    ).rejects.toThrow(/拒绝在非回环地址/);
  }, 15000);
});

describe('P1-4 WorkerCluster RPC 超时 + Sequencer.restore 覆盖 workerShards', () => {
  it('worker 内卡死任务超时快速拒绝：WorkerCluster 隔离、后续调用立刻失败', async () => {
    const wc = await WorkerCluster.create({
      seed: 316,
      timeoutMs: 250,
      shards: [
        { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 1200 } },
        { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 1200 } },
      ],
    });
    try {
      const t0 = Date.now();
      await expect(wc.tick(0.5)).rejects.toThrow(/RPC 超时/);
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(wc.fault).toBeInstanceOf(Error);
      await expect(wc.tick(0.5)).rejects.toThrow(/已隔离/);
      expect(() => wc.hashes()).toThrow(/已隔离/);
    } finally {
      await wc.terminate();
    }
  }, 20000);

  it('Sequencer.restore 覆盖 workerShards 后端：故障后恢复并重推快照，副本继续对账', async () => {
    const specs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 0 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 0 }) },
    ];
    const seq = await Sequencer.start({
      seed: 317,
      dt: 0.5,
      workerShards: [
        { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
        { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
      ],
      autoTick: false,
      allowCommands: ['spawn'],
    });
    const c = await SequencerClient.connect(seq.url, { specs: specs() });
    try {
      const snap = await seq.authoritative.snapshot();
      await c.send('spawn', { name: 'boom', boom: true }, 'B');
      await expect(seq.step()).rejects.toThrow(/分片步进失败/);
      expect((seq.authoritative as WorkerCluster).fault).toBeInstanceOf(Error);
      await seq.restore(snap);
      expect((seq.authoritative as WorkerCluster).fault).toBeNull();
      await waitUntil(
        () => JSON.stringify(c.replica.hashes()) === JSON.stringify(seq.authoritative.hashes()),
        'workerShards restore 后客户端快照追平',
      );
      await c.send('spawn', { name: 'good' }, 'A');
      await seq.step();
      await c.waitForFrame(0);
      expect(c.frameError).toBeNull();
      expect(c.checks.at(-1)!.ok).toBe(true);
      expect(c.replica.hashes()).toEqual(seq.authoritative.hashes());
    } finally {
      c.close();
      await seq.stop();
    }
  }, 30000);
});

function rawTcpExchange(port: number, payload: string, waitMs = 2500): Promise<{ data: string; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port });
    let data = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('等待 shard-server 关闭连接超时'));
    }, waitMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(payload));
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve({ data, closed: true });
    });
    socket.on('error', () => {});
  });
}

describe('P2 第二梯队收口：启动 ready 超时 / 鉴权后断开与未鉴权缓冲上限 / loopback 统一', () => {
  it('WorkerCluster 启动 ready 超时（与 RPC 超时分离）+ SequencerOptions.readyTimeoutMs 透传（模块永久挂起时不永挂）', async () => {
    const t0 = Date.now();
    await expect(
      WorkerCluster.create({ seed: 318, readyTimeoutMs: 250, shards: [{ id: 'A', modulesEntry: hangEntry }] }),
    ).rejects.toThrow(/启动超时（250ms）/);
    expect(Date.now() - t0).toBeLessThan(2000);

    const t1 = Date.now();
    await expect(
      Sequencer.start({
        seed: 318,
        dt: 0.5,
        workerShards: [{ id: 'A', modulesEntry: hangEntry }],
        readyTimeoutMs: 250,
        autoTick: false,
      }),
    ).rejects.toThrow(/启动超时（250ms）/);
    expect(Date.now() - t1).toBeLessThan(2000);
  }, 10000);

  it('spawnShardProcess 启动 ready 超时（子进程卡死时按 readyTimeoutMs 杀掉并报错；多进程版 readyTimeoutMs 独立于 RPC timeoutMs）', async () => {
    const t0 = Date.now();
    await expect(
      spawnShardProcess({ shardId: 'A', seed: 319, modulesEntry: hangEntry, readyTimeoutMs: 300 }),
    ).rejects.toThrow(/启动超时（300ms）/);
    expect(Date.now() - t0).toBeLessThan(6000);

    // 多进程版：readyTimeoutMs 与 RemoteCluster RPC timeoutMs 分开传
    const t1 = Date.now();
    await expect(
      spawnShardProcesses({
        seed: 319,
        shards: [{ id: 'A', modulesEntry: hangEntry }],
        readyTimeoutMs: 300,
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/启动超时（300ms）/);
    expect(Date.now() - t1).toBeLessThan(6000);
  }, 15000);

  it('shard-server 开启 Token 后：错 Token 回错误并断开；未鉴权前大包缓冲上限 64KiB 直接断开', async () => {
    const dist = await spawnShardProcesses({
      seed: 320,
      shards: [{ id: 'A', seed: 320, modulesEntry: demoEntry }],
      authToken: 'secret-320',
    });
    try {
      const port = dist.handles[0].port;
      const badAuth = await rawTcpExchange(port, JSON.stringify({ rid: 1, op: 'auth', token: 'wrong' }) + '\n');
      expect(badAuth.closed).toBe(true);
      expect(badAuth.data).toMatch(/鉴权失败/);

      // 未鉴权直接发 info：回未鉴权并断开
      const unauth = await rawTcpExchange(port, JSON.stringify({ rid: 2, op: 'info' }) + '\n');
      expect(unauth.closed).toBe(true);
      expect(unauth.data).toMatch(/未鉴权/);

      // 未鉴权前发一个无换行大包（超过 64KiB）：不等到 64MB 上限就断开
      const bigBuf = await rawTcpExchange(port, 'x'.repeat(MAX_UNAUTH_INPUT_CHARS + 4096));
      expect(bigBuf.closed).toBe(true);
      expect(bigBuf.data).toBe('');

      // 未鉴权发非法 JSON 行：回非法请求并断开（不能静默挂住）
      const garbage = await rawTcpExchange(port, 'not-json\n');
      expect(garbage.closed).toBe(true);
      expect(garbage.data).toMatch(/非法请求/);

      // 合法 JSON 但非对象（null）：不能二次抛错打崩 shard 进程；回非法请求并断开
      const nullJson = await rawTcpExchange(port, 'null\n');
      expect(nullJson.closed).toBe(true);
      expect(nullJson.data).toMatch(/非法请求/);

      // 同一包多行：首行非法被拒后，后续 auth 行不得再被处理
      const multiLine = await rawTcpExchange(
        port,
        'not-json\n' + JSON.stringify({ rid: 9, op: 'auth', token: 'secret-320' }) + '\n',
      );
      expect(multiLine.closed).toBe(true);
      expect(multiLine.data).toMatch(/非法请求/);
      expect(multiLine.data).not.toContain('"ok":true');

      // 进程还活着：正常 Token 客户端仍可连上并调用 info
      const alive = await RpcShardClient.connect('127.0.0.1', port, 2000, 'secret-320');
      try {
        const info = (await alive.call('info')) as { hash?: string; tick?: number };
        expect(typeof info.hash).toBe('string');
        expect(info.tick).toBe(0);
      } finally {
        await alive.close();
      }
    } finally {
      await dist.stop();
    }
  }, 20000);

  it('shard-server 未鉴权空闲超时：连上不发字节按 authTimeoutMs 被断开', async () => {
    const dist = await spawnShardProcesses({
      seed: 321,
      shards: [{ id: 'A', seed: 321, modulesEntry: demoEntry }],
      authToken: 'secret-321',
      authTimeoutMs: 300,
    });
    try {
      const port = dist.handles[0].port;
      const result = await rawTcpExchange(port, '', 2500);
      expect(result.closed).toBe(true);
      expect(result.data).toBe('');
    } finally {
      await dist.stop();
    }
  }, 15000);

  it('isLoopbackHost 统一入口：auth 导出与 shard-server 再导出同一函数，并兼容空白/大写/[::1]', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('  LOCALHOST  ')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('[127.0.0.1')).toBe(false);
    expect(isLoopbackHost('::1]')).toBe(false);
    expect(isLoopbackHost('192.168.1.20')).toBe(false);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
  });
});