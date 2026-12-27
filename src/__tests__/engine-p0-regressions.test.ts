/**
 * engine-p0-regressions.test.ts —— Gemini Neon 评审 4 个 P0 的回归测试。
 *
 * P0-1 Sequencer 异步 step() 飞行期间到达的命令必须排队到下一 tick（不能贴已抽空的旧 tick 变过期命令卡死）
 * P0-2 权威（进程内 shards）与客户端副本都走异步 tickAsync：needs 这类 parallelForEach 真实玩法能跑且逐帧对账一致
 * P0-3 handoff 记入 commandLog 并随 SequencerFrame 广播：在线副本、handoff 后新连接快照、离线重放全部一致
 * P0-4 ① shard 宿主串行执行请求（同一 TCP 连接并发两个 step 不重入 Kernel）
 *      ② WorkerCluster 单 shard 失败后隔离（fault），restore(snapshot) 可恢复到快照并继续 tick
 */
import { connect as netConnect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  Cluster,
  compareHashes,
  HANDOFF_COMMAND,
  type ShardSpec,
} from '../engine';
import { createCardDrawModule } from '../gameplays/card-draw';
import { createNeedsModule, getNeeds } from '../gameplays/needs';
import { createStockpileModule } from '../gameplays/stockpile';
import { createPawnModule } from '../gameplays/pawn';
import { Sequencer, SequencerClient } from '../server/sequencer';
import { WorkerCluster } from '../server/cluster-worker';
import { spawnShardProcesses } from '../server/shard-process';
import { createDemoModules } from './helpers/demo-modules';
import { createAsyncDemoModules } from './helpers/async-demo-modules';

const asyncEntry = fileURLToPath(new URL('./helpers/async-demo-modules.ts', import.meta.url));

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('P0 回归：Gemini Neon 共同审阅提出的 4 个硬伤', () => {
  it('P0-1 异步 step() 飞行中到达的命令排到下一 tick（ack.tick=1），之后 step 不抛过期命令', async () => {
    const delayMs = 150;
    const specs: ShardSpec[] = [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs }) },
    ];
    const seq = await Sequencer.start({
      seed: 101,
      dt: 0.1,
      workerShards: [
        { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs } },
        { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs } },
      ],
      autoTick: false,
      allowCommands: ['spawn'],
    });
    const client = await SequencerClient.connect(seq.url, { specs });
    try {
      const step0 = seq.step(); // tick 0 正在等 worker 算（~150ms）
      await sleep(40);
      // 关键：此刻客户端发命令，会被服务器排到 step(0) 之后，拿到 tick=1
      const ack = await client.send('spawn', { name: 'queued' }, 'A');
      expect(ack.tick).toBe(1);
      const frame0 = await step0;
      expect(frame0.tick).toBe(0);
      await client.waitForFrame(0);
      // 旧实现这里会抛「命令 tick 0 已过期（当前 1）」并让之后每次 step 都抛错
      const frame1 = await seq.step();
      expect(frame1.tick).toBe(1);
      expect(frame1.commands.some((c) => c.type === 'spawn')).toBe(true);
      await client.waitForFrame(1);
      expect(client.frameError).toBeNull();
      expect(client.checks.length).toBeGreaterThanOrEqual(2);
      expect(client.checks.every((c) => c.ok)).toBe(true);
      expect(client.replica.stateHash()).toBe(seq.authoritative.stateHash());
      expect(seq.lastError).toBeNull();
    } finally {
      client.close();
      await seq.stop();
    }
  }, 20000);

  it('P0-2 进程内 shards 后端 + needs（parallelForEach）：权威与客户端副本都异步推进，逐帧对账 ok', async () => {
    const specs: ShardSpec[] = [
      { id: 'A', modules: [createCardDrawModule(), createPawnModule(), createStockpileModule(), createNeedsModule()] },
      { id: 'B', modules: [createCardDrawModule(), createPawnModule(), createStockpileModule(), createNeedsModule()] },
    ];
    const seq = await Sequencer.start({
      seed: 41,
      dt: 0.5,
      shards: specs,
      autoTick: false,
      allowCommands: ['spawnPawn'],
    });
    const client = await SequencerClient.connect(seq.url, { specs });
    try {
      const ack = await client.send('spawnPawn', { name: '鼠A', needs: { food: 60 } }, 'A');
      expect(ack.tick).toBe(0);
      await seq.step(); // 旧实现：Cluster.tick 同步 → 抛「系统 needs.decay.sys 是异步的…请用 tickAsync」
      await client.waitForFrame(0); // 旧实现：客户端 applyFrame 同步 tick → 同样抛异步系统错误
      expect(client.frameError).toBeNull();
      expect(client.checks.at(-1)).toMatchObject({ tick: 0, ok: true, diffs: [] });
      expect(client.replica.stateHash()).toBe(seq.authoritative.stateHash());
      const eid = client.replica.kernel('A').entities('pawn')[0].id;
      const needs = getNeeds(client.replica.kernel('A')).needsOf(eid)!;
      expect(needs.food).toBeLessThan(60); // needs.decay.sys 的 parallelForEach 真跑了
      await seq.step();
      await client.waitForFrame(1);
      expect(client.frameError).toBeNull();
      expect(client.checks.length).toBe(2);
      expect(client.checks.every((c) => c.ok)).toBe(true);
      expect(client.replica.stateHash()).toBe(seq.authoritative.stateHash());
    } finally {
      client.close();
      await seq.stop();
    }
  }, 20000);

  it('P0-3 handoff 进 commandLog + 帧广播：在线副本、新连接快照、离线重放全部一致', async () => {
    const sp = (): ShardSpec[] => [
      { id: 'A', modules: createDemoModules('A', { peer: 'B' }) },
      { id: 'B', modules: createDemoModules('B', { peer: 'A' }) },
    ];
    const seq = await Sequencer.start({
      seed: 31,
      dt: 0.5,
      shards: sp(),
      autoTick: false,
      allowCommands: ['spawn'],
    });
    const c1 = await SequencerClient.connect(seq.url, { specs: sp() });
    const c2 = await SequencerClient.connect(seq.url, { specs: sp() });
    let c3: SequencerClient | null = null;
    try {
      await c1.send('spawn', { name: 'x' }, 'A');
      await seq.step();
      await c1.waitForFrame(0);
      await c2.waitForFrame(0);
      const auth = seq.authoritative as unknown as Cluster;
      const eid = auth.kernel('A').entities('pawn')[0].id;

      // 权威立刻迁移（源 shard 摘除、pending 里挂 handoff），并记进 commandLog（tick = 1）
      await seq.handoff('A', 'B', eid);
      // handoff 之后、下一 tick 之前连进来的新连接：快照已经带着迁移后的状态（源已摘、pending 有 handoff）
      c3 = await SequencerClient.connect(seq.url, { specs: sp() });
      expect(c3.replica.currentTick).toBe(1);
      expect(c3.replica.kernel('A').entity(eid)).toBeUndefined();
      expect(c3.replica.snapshot().pending.B).toHaveLength(1);

      const frame1 = await seq.step();
      expect(frame1.tick).toBe(1);
      expect(frame1.commands.some((c) => c.type === HANDOFF_COMMAND && c.args?.from === 'A' && c.args?.to === 'B')).toBe(true);
      await c1.waitForFrame(1);
      await c2.waitForFrame(1);
      await c3.waitForFrame(1);
      for (const c of [c1, c2, c3]) {
        expect(c.frameError).toBeNull();
        expect(c.checks.at(-1)!.ok).toBe(true);
        expect(c.replica.stateHash()).toBe(seq.authoritative.stateHash());
        expect(c.replica.kernel('A').entity(eid)).toBeUndefined();
        expect(c.replica.kernel('B').entity(eid)).toBeDefined();
      }
      expect(c1.checks).toHaveLength(2);
      expect(c2.checks).toHaveLength(2);
      expect(c3.checks).toHaveLength(1); // 新连接只收一帧；snapshot 里已有的 handoff 命令没有重复执行

      // 迁移后继续发命令，所有副本继续逐帧一致
      await c1.send('spawn', { name: 'y' }, 'A');
      await seq.step();
      await c1.waitForFrame(2);
      await c2.waitForFrame(2);
      await c3.waitForFrame(2);
      for (const c of [c1, c2, c3]) {
        expect(c.frameError).toBeNull();
        expect(c.checks.every((x) => x.ok)).toBe(true);
        expect(c.replica.stateHash()).toBe(seq.authoritative.stateHash());
      }

      // 离线重放：把 appliedCommands 按 tick 喂给新 Cluster → 逐位一致（含 handoff 命令）
      const replay = Cluster.create({ seed: 31, shards: sp() });
      const log = seq.authoritative.appliedCommands();
      expect(log.some((c) => c.type === HANDOFF_COMMAND)).toBe(true);
      for (let t = 0; t < seq.tick; t++) {
        for (const cmd of log) if (cmd.tick === t) replay.submit(cmd);
        replay.tick(0.5);
      }
      expect(replay.appliedCommands()).toEqual(log);
      expect(compareHashes(replay.hashes(), seq.authoritative.hashes())).toEqual({ ok: true, diffs: [] });
    } finally {
      c1.close();
      c2.close();
      c3?.close();
      await seq.stop();
    }
  }, 20000);

  it('P0-4① shard-server 请求串行：同一 TCP 连接并发两个 step 不会并发重入 Kernel', async () => {
    const dist = await spawnShardProcesses({
      seed: 7,
      shards: [
        { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 80 } },
        { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 80 } },
      ],
    });
    try {
      const h = dist.handles.find((x) => x.id === 'A')!;
      const replies = await new Promise<{ rid: number; ok: boolean; result?: { tick: number } }[]>((resolve, reject) => {
        const lines: { rid: number; ok: boolean; result?: { tick: number } }[] = [];
        const socket = netConnect({ host: h.host, port: h.port }, () => {
          socket.write(JSON.stringify({ rid: 1, op: 'step', dt: 0.1, inbox: [], commands: [] }) + '\n');
          socket.write(JSON.stringify({ rid: 2, op: 'step', dt: 0.1, inbox: [], commands: [] }) + '\n');
        });
        socket.setEncoding('utf8');
        let buf = '';
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error('等待 shard-server 两条回复超时'));
        }, 10000);
        socket.on('data', (chunk: string) => {
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            lines.push(JSON.parse(line) as { rid: number; ok: boolean; result?: { tick: number } });
            if (lines.length === 2) {
              clearTimeout(timer);
              socket.end();
              resolve(lines);
            }
          }
        });
        socket.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      // 旧实现：两条 handleLine 并发进 Kernel，第二条撞上 busy → ok:false「并发重入」
      expect(replies.map((r) => r.rid)).toEqual([1, 2]);
      expect(replies.every((r) => r.ok === true)).toBe(true);
      expect(replies.map((r) => r.result!.tick)).toEqual([1, 2]);
    } finally {
      await dist.stop();
    }
  }, 30000);

  it('P0-4② WorkerCluster 单 shard 失败 → 隔离拒后续 tick；restore(snapshot) 恢复后可继续且与参照一致', async () => {
    const mkSpecs = (): ShardSpec[] => [
      { id: 'A', modules: createAsyncDemoModules('A', { delayMs: 0 }) },
      { id: 'B', modules: createAsyncDemoModules('B', { delayMs: 0 }) },
    ];
    const wc = await WorkerCluster.create({
      seed: 91,
      shards: [
        { id: 'A', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
        { id: 'B', modulesEntry: asyncEntry, modulesConfig: { delayMs: 0 } },
      ],
    });
    try {
      const ref = Cluster.create({ seed: 91, shards: mkSpecs() });
      const cmd0 = { tick: 0, seq: 1, target: 'A', type: 'spawn', args: { name: 'ok' } };
      ref.submit(cmd0);
      wc.submit(cmd0);
      await ref.tickAsync(0.5);
      await wc.tick(0.5);
      expect(compareHashes(wc.hashes(), ref.hashes())).toEqual({ ok: true, diffs: [] });
      const snap = await wc.snapshot();
      const before = ref.hashes();

      // tick 1：B 分片系统抛 boom（A 分片正常算完）→ 单分片失败
      const bad = { tick: 1, seq: 2, target: 'B', type: 'spawn', args: { name: 'bad', boom: true } };
      wc.submit(bad);
      await expect(wc.tick(0.5)).rejects.toThrow(/分片步进失败/);
      expect(wc.fault).toBeInstanceOf(Error);
      await expect(wc.tick(0.5)).rejects.toThrow(/已隔离/);
      expect(() => wc.submit({ tick: 2, seq: 3, target: 'A', type: 'spawn', args: {} })).toThrow(/已隔离/);

      // 用失败前的快照恢复：集群回到快照那一刻，可继续 tick
      await wc.restore(snap);
      expect(wc.fault).toBeNull();
      expect(compareHashes(wc.hashes(), before)).toEqual({ ok: true, diffs: [] });
      const freshRef = Cluster.fromSnapshot(snap, mkSpecs());
      const good = { tick: 1, seq: 2, target: 'A', type: 'spawn', args: { name: 'after' } };
      freshRef.submit(good);
      wc.submit(good);
      await freshRef.tickAsync(0.5);
      await wc.tick(0.5);
      expect(wc.fault).toBeNull();
      expect(compareHashes(wc.hashes(), freshRef.hashes())).toEqual({ ok: true, diffs: [] });
      expect(await wc.snapshot()).toEqual(freshRef.snapshot());
    } finally {
      await wc.terminate();
    }
  }, 30000);
});