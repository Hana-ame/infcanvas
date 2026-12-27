/**
 * scripts/demo-distributed-server.ts —— 真·分布式演算服务器实测（不是浏览器模拟）：
 *
 *   1) 起 3 个独立 shard 进程（A/B/C，各自一个 PID），每个进程里跑一个分区的 Kernel；
 *   2) Sequencer 权威服务器挂在它们上面（经 TCP 连各 shard 进程）：只负责定序、路由、广播，自己不算世界；
 *   3) 2 个 WebSocket 客户端（玩家）连上来发命令、收帧，各自本地副本逐 tick 比对校验码；
 *   4) 验证：掉线重连拿全量快照追平；离线从命令日志重放也能复现同一份校验码。
 *
 * 跑：npx tsx scripts/demo-distributed-server.ts
 */
import { fileURLToPath } from 'node:url';
import { Cluster, compareHashes, type ShardSpec } from '../src/engine';
import { Sequencer, SequencerClient } from '../src/server/sequencer';
import { spawnShardProcesses } from '../src/server/shard-process';
import { createDemoModules } from '../src/__tests__/helpers/demo-modules';

const entry = fileURLToPath(new URL('../src/__tests__/helpers/demo-modules.ts', import.meta.url));

const IDS = ['A', 'B', 'C'];
const PEER: Record<string, string> = { A: 'B', B: 'C', C: 'A' };
const short = (h: string): string => `${h.slice(0, 10)}…`;

async function main(): Promise<void> {
  console.log('== 1) 起 3 个独立进程 shard（每个分区 = 一个自己的操作系统进程）==');
  const dist = await spawnShardProcesses({
    seed: 2026,
    shards: IDS.map((id) => ({ id, modulesEntry: entry, modulesConfig: { peer: PEER[id] } })),
  });
  console.log(`   主进程（协调/定序）PID = ${process.pid}`);
  for (const h of dist.handles) console.log(`   shard ${h.id}：PID ${h.pid} · TCP ${h.host}:${h.port}`);

  const seq = await Sequencer.start({
    seed: 2026,
    dt: 0.5,
    remoteShards: dist.handles.map((h) => ({ id: h.id, host: h.host, port: h.port })),
    autoTick: false,
    allowCommands: ['spawn', 'pulse'],
  });
  console.log(`   权威服务器（WebSocket）= ${seq.url}（只定序/路由/广播；算力在 3 个 shard 进程里）`);

  const specs: ShardSpec[] = IDS.map((id) => ({ id, modules: createDemoModules(id, { peer: PEER[id] }) }));
  const p1 = await SequencerClient.connect(seq.url, { specs });
  const p2 = await SequencerClient.connect(seq.url, { specs });
  console.log(`   2 个玩家连上：p1 副本 tick=${p1.replica.currentTick}，p2 副本 tick=${p2.replica.currentTick}`);

  try {
    console.log('\n== 2) 玩家发操作 → 服务器编号 → 跑回合 → 广播帧 → 两边副本逐 tick 比对 ==');
    const a1 = await p1.send('spawn', { name: '鼠A1' }, 'A');
    const a2 = await p2.send('spawn', { name: '鼠B1' }, 'B');
    const a3 = await p1.send('pulse', { text: 'A→B 你好', to: 'B' }, 'A');
    const a4 = await p2.send('spawn', { name: '鼠C1' }, 'C');
    console.log(`   4 条命令被服务器编号：(tick=${a1.tick},seq=${a1.seq}) (${a2.tick},${a2.seq}) (${a3.tick},${a3.seq}) (${a4.tick},${a4.seq})`);
    try {
      await p1.send('spawn', {}, 'ZZ');
    } catch (err) {
      console.log(`   未知分区被拒：${err instanceof Error ? err.message : String(err)}`);
    }

    for (let i = 0; i < 4; i++) {
      const frame = await seq.step();
      await p1.waitForFrame(frame.tick);
      await p2.waitForFrame(frame.tick);
      const c1 = p1.checks.at(-1)!;
      const c2 = p2.checks.at(-1)!;
      const shardHashes = IDS.map((id) => `${id}=${short(frame.hashes.shards[id])}`).join(' ');
      console.log(
        `   tick ${frame.tick}：本回合 ${frame.commands.length} 条命令 · 各分区校验码 ${shardHashes} · ` +
          `p1 ${c1.ok ? '✓一致' : '✗不一致'} p2 ${c2.ok ? '✓一致' : '✗不一致'}`,
      );
    }

    console.log('\n== 3) p2 掉线 → 服务器照常算 → p2 重连拿全量快照追平 ==');
    p2.close();
    await p1.send('pulse', { text: 'p2 不在时的消息', to: 'C' }, 'B');
    for (let i = 0; i < 2; i++) {
      const frame = await seq.step();
      await p1.waitForFrame(frame.tick);
      console.log(`   tick ${frame.tick}：p1 仍在跟服务器比对 ${p1.checks.at(-1)!.ok ? '✓一致' : '✗不一致'}（p2 掉线中）`);
    }
    const p2b = await SequencerClient.connect(seq.url, { specs });
    const same = p2b.replica.stateHash() === seq.authoritative.stateHash();
    console.log(
      `   p2 重连：拿到快照 tick=${p2b.replica.currentTick}，校验码和服务器${same ? '一模一样 ✓' : '不一样 ✗'}`,
    );
    const frame = await seq.step();
    await p2b.waitForFrame(frame.tick);
    await p1.waitForFrame(frame.tick);
    console.log(
      `   tick ${frame.tick}：p1 ${p1.checks.at(-1)!.ok ? '✓一致' : '✗不一致'} · p2 ${p2b.checks.at(-1)!.ok ? '✓一致' : '✗不一致'}`,
    );
    p2b.close();

    console.log('\n== 4) 离线重放：从种子 + 命令日志另起一个单进程世界，结果必须逐位一致 ==');
    const replay = Cluster.create({ seed: 2026, shards: specs });
    for (let t = 0; t < seq.tick; t++) {
      for (const cmd of seq.authoritative.appliedCommands()) if (cmd.tick === t) replay.submit(cmd);
      replay.tick(0.5);
    }
    const recon = compareHashes(replay.hashes(), seq.authoritative.hashes());
    console.log(
      `   重放 ${seq.tick} 个回合：单进程重放 vs 3 进程分布式实跑 → ${recon.ok ? '✓ 逐位一致' : `✗ ${recon.diffs.join('; ')}`}`,
    );
    console.log(`   分布式实跑校验码：${short(seq.authoritative.stateHash())} · 单进程重放：${short(replay.stateHash())}`);
  } finally {
    p1.close();
    p2.close();
    await seq.stop();
    await dist.stop();
  }
  console.log('\n实测完成：服务器确实是分布式演算——3 个分区各在自己的进程里算，主进程只定序/路由/广播。');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});