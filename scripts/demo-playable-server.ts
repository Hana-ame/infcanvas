/**
 * scripts/demo-playable-server.ts —— 本地单权威「可玩」服务器（真 WebSocket + 静态页 + needs/world/gathering 玩法）。
 *
 * 结构（跑在本机一个 Node 进程里 → 单权威）：
 *   - 权威服务器：Sequencer（WebSocket，src/server/sequencer.ts），后端用 workerShards：
 *     分区 A / B 各跑在自己的 worker 线程里（每分区一个 Kernel；shard-core 用 tickAsync 驱动 → needs 的
 *     parallelForEach 衰减系统能跑）。
 *     每分区挂八件套：card-draw + pawn + stockpile + world + needs + gathering + tower-defense + turn-tactics（worker-entry.ts 同构）。
 *     开局每个分区撒几丛浆果/几棵树（world.initialFeatures）→ 鼠会自己走过去采果、砍树、吃东西；
 *     同时独立跑一局塔防和一局回合制战棋（同一引擎、互不依赖）。白名单 spawnPawn / addFood / tdPlaceTower / tdReset / ttMove / ttAttack / ttEndTurn / ttReset。
 *   - 静态页：一个小 HTTP 服务 serve scripts/demo-playable-page.html（把 ws 地址 + 各模块参数注入页面）。
 *   - 浏览器页面用原生 WebSocket 连上：收全量快照 → Cluster.fromSnapshot 起本地副本 → 每帧重放命令 + tickAsync(dt)
 *     → compareHashes 与服务器对账（和 SequencerClient 同一套逻辑，只是跑在浏览器里）。
 *
 * 跑：npx tsx scripts/demo-playable-server.ts [--http 8787] [--ws 8788] [--tickMs 250]
 * 打开：http://localhost:8787/
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PlayConfig } from '../src/gameplays/needs/worker-entry';
import { Sequencer } from '../src/server/sequencer';

const SHARDS = ['A', 'B'] as const;
const SEED = 42;
const DT = 1;

/**
 * 演示用的加速参数：
 *  - needs：默认衰减 0.15/s 太慢看不出变化 → 饱食/精力各 0.9/s、心情 0.3/s、精神 0.18/s；初始 55/55/60/70
 *  - stockpile：开局 8 份存粮
 *  - world：原点附近撒 2 丛浆果 + 2 棵树（都在 gathering 磁铁半径 10 内）
 *  - towerDefense：演示节奏放慢（首波 1 秒、每 5 秒一波、敌人 8.6 秒走完全程），开局 30 金币够造 3 座塔
 */
const PLAY_CONFIG: PlayConfig = {
  needs: {
    foodDecay: 0.9,
    restDecay: 0.9,
    moodDecay: 0.3,
    sanDecay: 0.18,
    eatFoodGain: 40,
    eatMoodGain: 2,
    sleepRestWild: 3,
    initialNeeds: { food: 55, rest: 55, mood: 60, san: 70 },
  },
  stockpile: { initial: { food: 8 } },
  world: {
    initialFeatures: [
      { type: 'berry', x: 4, y: 0, amount: 4 },
      { type: 'berry', x: -5, y: 2, amount: 3 },
      { type: 'tree', x: 3, y: 4, amount: 5 },
      { type: 'tree', x: -3, y: -5, amount: 5 },
    ],
  },
  gathering: {},
  towerDefense: {
    firstWaveDelay: 8,
    waveInterval: 20,
    enemySpeed: 0.35,
    enemyBaseCount: 1,
    lives: 15,
    gold: 30,
  },
  turnTactics: {
    size: 6,
    playerHp: 12,
    playerAtk: 4,
    playerMove: 2,
    playerRange: 2,
    enemyHp: 5,
    enemyAtk: 2,
    enemyMove: 1,
    enemyRange: 1,
  },
};

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1]) {
    const n = Number(process.argv[i + 1]);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

async function main(): Promise<void> {
  const httpPort = arg('http', 8787);
  const wsPort = arg('ws', 0);
  const tickMs = arg('tickMs', 250);

  const modulesEntry = fileURLToPath(new URL('../src/gameplays/needs/worker-entry.ts', import.meta.url));
  const seq = await Sequencer.start({
    seed: SEED,
    dt: DT,
    tickMs,
    autoTick: true,
    port: wsPort,
    allowCommands: ['spawnPawn', 'addFood', 'tdPlaceTower', 'tdReset', 'ttMove', 'ttAttack', 'ttEndTurn', 'ttReset'],
    workerShards: SHARDS.map((id) => ({ id, modulesEntry, modulesConfig: PLAY_CONFIG })),
  });

  const pagePath = fileURLToPath(new URL('./demo-playable-page.html', import.meta.url));
  const html = readFileSync(pagePath, 'utf8');

  const http = createServer((req, res) => {
    const hostname = (req.headers.host ?? 'localhost').split(':')[0] || 'localhost';
    const cfg = {
      wsUrl: `ws://${hostname}:${seq.port}`,
      seed: SEED,
      dt: DT,
      shardIds: [...SHARDS],
      ...PLAY_CONFIG,
    };
    const body = html.replace('/*__PLAY_CONFIG__*/null', JSON.stringify(cfg));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(httpPort, '127.0.0.1', () => resolve());
  });

  console.log(`[playable] 页面：http://localhost:${httpPort}/`);
  console.log(
    `[playable] 权威服务器 WS：${seq.url}（分区 ${SHARDS.join('/')} 各一个 worker 线程 · dt=${DT}s · 每 ${tickMs}ms 一回合 · 命令白名单 spawnPawn/addFood/tdPlaceTower/tdReset/ttMove/ttAttack/ttEndTurn/ttReset）`,
  );

  const shutdown = async (): Promise<void> => {
    await seq.stop();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});