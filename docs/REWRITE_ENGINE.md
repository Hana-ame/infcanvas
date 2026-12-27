# 重构 · 统一逻辑引擎 v4（branch `rewrite/v4-core`）

> 2026-12-27 · 新增 `src/engine/**`（state/kernel/rand/hash/parallel/cluster）+ `src/gameplays/card-draw/**` + `src/server/{worker-modules,entity-task-worker,parallel-node,shard-worker,cluster-worker,sequencer}.ts` + 7 个引擎测试文件（+ 2 个测试 helper）+ 本 doc；旧 `src/sim` / `src/mods` / `src/client` 一个字节没动。
> 指令：用户「比如抽卡玩法只做抽卡，卡一个新的 branch 写进去。背后的逻辑引擎你得统一一下。」

## 1. 旧引擎为什么「不统一」——现场取证

| # | 证据（文件:行） | 问题 |
|---|---|---|
| 1 | `src/sim/systems.ts:100,108,152-177`：`stepPawn` 里写死 `card.id === 'heal'` → `tryReserveHerb` / `releaseHerbReservation`，写 `ctx.scratch['medicine.herbReserved.<eid>']`、扣 `K_STOCK_HERB` | **抽卡内核知道 medicine 包的 heal 卡与草药键** → 抽卡不是「只做抽卡」 |
| 2 | `src/sim/sim.ts:605-631`：`tickWorldHooks`（风化/植物蔓延/屠宰搬运/蓝图施工/搜刮指令）与 `tickPawnBookkeeping` 硬编码在 `step` / `stepChunked` 的系统循环**之外**；另有一批玩法走 `reg.assemble` 的 systems | 两套执行面：一半玩法在系统管线、一半在 `Sim.step` 硬编码 |
| 3 | `src/sim/sim.ts:1-32`：24 条 `import` 里大半是 `src/sim/*` 的 RimWorld 外挂模块（anatomy-health / genetics-skills / triad-specialization / power-fog-engine / rimworld-work / corpse-youtube-play / mmo-* …）；`spawnPawn` / `killPawn` / `enableRimWorldPlayerRules` 直调它们；`playerRimWorldMode` 在 sim.ts 出现 **19 次** | 734 行 god object + 50+ 成员 `SimContext`；「RimWorld 模式」是 if 分支不是模块 |
| 4 | `src/sim/cards.ts:81-82`：模块级 `scratchCandidates` / `scratchWeights` | 要求 `drawCard` 必须「同步且非重入」——靠注释维持的隐形全局状态 |
| 5 | `src/sim/systems.ts:95-121`（`stepPawn`）：抽卡系统还顺手推进 `atkCd` / `interactCd` / `moveStep`（117-120 行） | 抽卡系统干了棋子层的活 |
| 6 | `src/sim/systems.ts:21`：系统序只有 category 大类（`CATEGORY_ORDER`），无显式 `after` 依赖边 | 跨包先后只能靠「注册序刚好对」 |

## 2. 新的统一引擎（`src/engine/`）

`Kernel` 只有五件事 + 三个装配面 —— 其它一切（抽卡、需求、战斗、建筑）都是玩法模块：

| 面 | API | 说明 |
|---|---|---|
| state | `k.state` / `k.snapshot()` / `Kernel.fromSnapshot(snap, modules)` | 纯 JSON：`seed / tick / time / rng / nextId / entities / log / slices / inbox / outbox / outSeq`；snapshot 就是存档，JSON 往返顺带证明无可序列化问题 |
| entities | `k.spawn(kind, fields)` / `k.despawn(id)` / `k.entity(id)` / `k.entities(kind?)` | 引擎只认 `id / kind`（fields 不能覆盖）；数组保序 = 生成序；id 单调不复用 |
| systems | `k.addSystem({ id, after?, update })` | **唯一执行面**：`tick(dt)` = `time += dt` → 按 after 拓扑序（Kahn，注册序破同层 → 稳定）跑全部 `update`。首次 tick 才解析（可跨模块按 id 引用）；引用不存在 / 自引用 / 成环 → 响亮抛错 |
| commands | `k.onCommand(type, h)` / `k.command(type, args)` | 玩家 / 系统输入唯一入口；未知命令抛错 |
| rng | `k.rand(domain, ...keys)` / `k.randStream(domain, ...keys)` / `k.rng()` | `rand` = 无状态计数器式（hash(seed, tick, domain, keys, counter)，并行安全）；`rng()` = 单流 mulberry32，内态读写 `state.rng`，只给 shard 内串行代码用 |
| messages | `k.send(to, kind, data)` / `k.onMessage(kind, h)` | 跨 shard 消息：进 `state.outbox`，下一 tick 开头由 Cluster 灌进目标 `state.inbox` 并消费（见 §6） |
| modules | `GameplayModule { id, requires?, setup(k) }` | Kahn 拓扑装配（缺依赖 / 重复 / 成环抛错）；同层保持输入顺序 |
| api | `k.provide(id, api)` / `k.api<T>(id)` | 模块间唯一共享面 |
| slices | `k.slice<T>(key, init)` | 模块自己的持久状态岛（住在 `state.slices`，随 snapshot 走） |

「统一」三条硬纪律（`src/__tests__/engine-core.test.ts` 钉住）：

1. **tick 里没有硬编码玩法**——旧 `Sim.step` 的 `tickPawnBookkeeping` / `tickWorldHooks` 在新引擎里没有位置，必须各自是 system。
2. **引擎不 import 玩法**：`src/engine/**` 只许 `./`；玩法只许 `../../engine`（测试扫源码钉边界）。
3. **同 state + 同 (tick dt / command) ⇒ 同历史**：时间只许走 `k.state.time`（由 tick 推进）；单 shard 串行代码可用 `k.rng()`，任何按实体/分片并行的代码必须用 `k.rand()`（无状态、与调用顺序无关，见 §6）。有「同 seed 同历史」与「JSON 快照往返 ≡ 不间断运行」两条测试。

## 3. 抽卡玩法 = 只做抽卡（`src/gameplays/card-draw/index.ts`）

### 3.1 它做什么（就这六件）

1. 卡注册表：`register / card / cards`
2. 权重管线：`base × ∏ weightHook × (0.5 + 有效熟练度 / 100)`
3. 候选过滤 + 轮盘赌：`condition` 通过且权重 > 0 的卡里按权重抽 **1** 张（同旧 `drawCard`）
4. 承诺与到期：`cardId / busyUntil / uses / 熟练度`，承诺的那一 tick 起每 tick 调 `action`，到期重抽
5. 熟练度惰性衰减：读时按 `(now − 上次触碰 t) × decay` 折算，O(1)
6. 兜底卡 `_stun`：无候选 / 全被否决时的安全网（权重 0、无动作）——唯一内置卡

默认参数与旧 tuning 同值：`defaultDurationSec 4 / masteryGain 1.5 / masteryDecayPerSec 0.02 / masteryCap 100`，可经 `createCardDrawModule(opts)` 覆写。

### 3.2 它不做什么（旧代码的东西 → 新落点）

| 旧位置 | 新落点 |
|---|---|
| `stepPawn` 的 `heal` 草药特判（systems.ts:100/108/152） | medicine 模块自己 `addBeforeCommit` + `addOnEnd`（见 3.3） |
| 需求 / 特质 / 饥饿的权重调制（旧 `registerHook('cardWeight')` + 写死的 `trait.seriesMul`） | `addWeightHook`（特质属于拥有它的玩法，不再硬编码在抽卡里） |
| 「被玩家命令接管，暂时别抽」（旧 `holdUntil` 判断） | `addDrawGate` |
| `stepPawn` 顺手做的 `atkCd` / `interactCd` / `moveStep` | pawn 层自己的 system |
| 26 张具体卡 | 各自玩法 `register` |
| 模块级 `scratchCandidates` 缓冲 | 局部数组（先保正确，热点到了再说复用） |

### 3.3 钩子面（API）

| 钩子 | 签名 | 语义 |
|---|---|---|
| `addWeightHook` | `(actor, card, k) => number` | 权重乘数（≥0），按注册序连乘 |
| `addBeforeCommit` | `(actor, card, k) => boolean` | 承诺前闸；任一 false → 否决 → 落回 `_stun`；可带副作用（如预留）；被后面的钩子否决时对全部 `onEnd` 发 `vetoed` 归还 |
| `addOnEnd` | `(actor, card, reason, k) => void` | 卡结束：`expired`（到期）/ `replaced`（forceCard 换卡）/ `unenroll`（退场）/ `vetoed`（被否决） |
| `addDrawGate` | `(actor, k) => boolean` | 任一 false → 本 tick 不抽、也不结束旧卡 |

其余：`enroll / unenroll / actor / effectiveMastery / cardWeight / forceCard / draw`（`draw` = 只跑候选+权重+轮盘，不 commit）。

**旧 heal 特判的新写法**（测试 `card-draw.test.ts` 里的「假 medicine 模块」同款）：

```ts
const cd = k.api<CardDrawApi>('card-draw');
cd.addBeforeCommit((actor, card) => {
  if (card.id !== 'heal') return true;
  const cost = herbCost * (card.duration ?? defaultDurationSec);
  if (herbs < cost) return false; // 不够料 → 否决 → 落回 _stun
  herbs -= cost;
  reservation.set(actor.id, cost);
  return true;
});
cd.addOnEnd((actor, card, reason) => {
  const r = reservation.get(actor.id);
  if (r !== undefined) { herbs += r; reservation.delete(actor.id); }
});
```

### 3.4 与旧 `cards.ts` 的对照

- 权重公式一致：`base × hooks × trait.seriesMul × (0.5 + mastery/100)`；区别是 `trait.seriesMul` 改成由「拥有特质的玩法」注册一个 weightHook（测试里用钩子演示）。
- 熟练度惰性衰减、`_stun` 兜底、`duration` 缺省回落 `defaultDurationSec`：与旧实现同语义。
- 不再有「必须非重入」的模块级缓冲。

## 4. 文件清单 & 验证

| 文件 | 行数 | 说明 |
|---|---:|---|
| `src/engine/state.ts` | 95 | 纯数据 state 类型 + `createKernelState` + `ID_STRIDE`（含 seed/idBase/epoch/tick/inbox/outbox/outSeq） |
| `src/engine/kernel.ts` | 606 | `Kernel`（state/entities/systems/commands/rng/rand/messages/modules/api/slices + stateHash/adopt/exportEntity/importEntity/resolveBatches/tickAsync/parallelForEach） |
| `src/engine/rand.ts` | 58 | 无状态随机：`statelessRand` / `mix32` / `hashStr` / `randStream` |
| `src/engine/hash.ts` | 41 | `stableStringify`（key 排序规范化）+ `hashValue`（16 hex 指纹） |
| `src/engine/parallel.ts` | 48 | 按实体并行的数据形状：`EntityView / EntityPatch / PATCH_REMOVE / EntityTaskFn / ParallelRunRequest / ParallelExecutor / entityRndStream` |
| `src/engine/cluster.ts` | 346 | `Cluster`（进程内多 shard harness：消息路由 / 命令定序 / 快照 / hashes 对账 / handoff / resetShard+epoch / tickAsync）+ `deriveShardSeed` / `compareHashes` |
| `src/engine/index.ts` | 37 | 公开面 |
| `src/gameplays/card-draw/index.ts` | 350 | 抽卡玩法（只做抽卡）+ `handoffOut / handoffIn` |
| `src/server/worker-modules.ts` | 29 | worker 侧按入口装载 `GameplayModule[]` |
| `src/server/entity-task-worker.ts` | 58 | 并行任务 worker：按实体跑 `parallelTasks[taskId]` |
| `src/server/parallel-node.ts` | 115 | `NodeParallelExecutor`（worker_threads 线程池，`ParallelExecutor` 实现） |
| `src/server/shard-worker.ts` | 96 | 一个 worker 长驻一个 shard 的 Kernel（info / step / snapshot / exportEntity / loadState 协议） |
| `src/server/cluster-worker.ts` | 279 | `WorkerCluster`（真多核 shard 集群，与进程内 `Cluster` 逐位一致） |
| `src/server/sequencer.ts` | 414 | `Sequencer`（WebSocket 权威）+ `SequencerClient`（本地副本逐帧对账 / 快照重连） |
| `src/__tests__/engine-core.test.ts` | 178 | 9 用例：模块拓扑 / 系统 after / 命令 / 实体 / slice / 确定性+快照 / 边界（含 engine 只 import './'） |
| `src/__tests__/card-draw.test.ts` | 271 | 12 用例：权重公式 / 承诺到期 / 熟练度衰减 / `_stun` / 轮盘分布 / 确定性 / action dt / beforeCommit 预留 / 抽卡闸 / forceCard+unenroll / 多 Kernel 隔离 |
| `src/__tests__/engine-cluster.test.ts` | 300 | 11 用例：无状态 rand / 消息 T+1 投递与 (from,seq) 排序 / shard 顺序无关 / 命令全序+广播+日志 / 快照续跑 |
| `src/__tests__/engine-handoff.test.ts` | 258 | 11 用例：stateHash / compareHashes / adopt-export-import / 跨 shard handoff（含 card-draw actor）/ 失败不动源 / epoch 围栏（resetShard、陈旧 pending 丢弃）/ shard id 段 |
| `src/__tests__/engine-parallel.test.ts` | 208 | 7 用例：access 批次 / parallel 缺 access 抛错 / parallelForEach 内联 / patch 合并与 $remove / 改 id/kind 抛错 / 同步 tick 撞异步抛错 / `NodeParallelExecutor` 与内联逐位一致 + worker 错误回传 |
| `src/__tests__/engine-worker.test.ts` | 89 | 2 用例：WorkerCluster ≡ Cluster 逐 tick hashes 全等 + 终态 snapshot 全等 + handoff 一致 / worker 错误传播 |
| `src/__tests__/engine-sequencer.test.ts` | 130 | 2 用例：ack 定序→step 广播→副本逐帧对账→掉线 snapshot 重连→离线重放一致 / autoTick 实时冒烟 |
| `src/__tests__/helpers/demo-modules.ts` | 60 | 测试用模块入口（card-draw + demo.world 系统 + spawn/pulse 命令 + 跨 shard pulse） |
| `src/__tests__/helpers/needs-modules.ts` | 56 | 测试用 `parallelTasks`（needs.decay / needs.stamina）+ 两个 parallel 系统 |

验证（2026-12-27 做完整后重跑）：

- `npx tsc --noEmit` → 0 错
- `npx vitest run` → **74 files / 710 passed**（上轮 70/688 + engine-handoff 11 + engine-parallel 7 + engine-worker 2 + engine-sequencer 2；旧用例只改了 `engine-cluster.test.ts` 2 行 pending 期望补 `fromEpoch/toEpoch`）
- 引擎相关 7 个测试文件合计 54 用例：engine-core 9、card-draw 12、engine-cluster 11、engine-handoff 11、engine-parallel 7、engine-worker 2、engine-sequencer 2

## 5. 下一步（建议顺序）

1. ✅ 本 branch：Kernel + card-draw 只做抽卡；✅ 分布式 + 多核协同底座（§6.1–§6.2）；✅ 做完整五项：stateHash 对账 / 实体 handoff + epoch 围栏 / WorkerCluster / parallelForEach + NodeParallelExecutor / WebSocket Sequencer（§6.3–§6.10）
2. 迁移第一批：pawn 模块（实体 + 移动/寻路/冷却 system，接走旧 `stepPawn` 的杂项）→ needs → gathering → building → cooking → …
3. RimWorld 外挂层逐模块定去留（anatomy-health / genetics-skills / triad-specialization / culinary-dishes / power-fog-engine / rooms-power-fog / mmo-* / npc-bases / multiplayer-raid / rimworld-work / rimworld-ecology-butcher / corpse-youtube-play / social-trade-weathering / hpa-infinite / architect-defs）：留下的按 `GameplayModule` 写，不许再回头改 Kernel。
4. 行为验收：旧 `golden.test.ts` 的指纹 + `survival-loop.test.ts` 当黑盒基线，新引擎在同样 seed 上跑等价 transcript 后再换血。
5. 客户端最后接（读 `k.state`；操作走 `k.command`）。
6. 最后删旧 `src/sim` / `src/mods`。

## 6. 分布式 + 多核协同（2026-12-27 追加）

> 用户：「逻辑引擎怎么做，要满足分布式+多核协同的。」
> 已落地：无状态随机 `k.rand` / `k.randStream` / `statelessRand`、跨 shard 消息 `k.send` / `k.onMessage`、`state.seed/tick/inbox/outbox/outSeq`、`src/engine/cluster.ts` 的 `Cluster`（进程内多 shard harness）+ `engine-cluster.test.ts` 11 用例。旧 `src/sim` 仍然零改动。
> 做完整（同日）：§6.3–§6.10 的五项——stateHash 对账、实体 handoff + epoch 围栏、worker_threads 的 WorkerCluster、parallelForEach + NodeParallelExecutor、WebSocket Sequencer 原型——也全部落地并有测试。

### 6.1 为什么不能「多开线程跑同一个 Sim」

旧 `src/server/worker-pool.ts` 的头注释把话说死了：

- **只有一个 rng 流**：`mulberry32` 是有游标的单流，「谁先抽谁先拿数」；把 pawn 按 shard 分到不同线程后，各线程抽数的先后取决于线程调度 → 结果不确定。
- **per-pawn 系统读全局表**：旧 `behavior` 系统里寻路 / 读 `pawnMap`，跨线程分片会引入遍历顺序分歧（并且 JS 线程之间没有共享对象，`structuredClone` 才是传值方式）。
- 实测数据（同文件）：整 tick `step` ≈ 5.9ms，`structuredClone(pawns)` ≈ 8.4ms —— **每 tick 全量拷状态比算一遍还贵**，所以并行必须「每线程长驻自己的状态、只传消息」。

结论：并行不能靠「把同一个大 state 拆开抢着写」，只能靠**把状态分进互不共享的 shard，shard 内串行，shard 间传消息**。

### 6.2 三层设计（都由引擎提供原语，玩法模块不用自己造）

| 层 | 解决什么 | 落点 |
|---|---|---|
| ① 分片 + 消息（actor 式） | 多核跑得动 | 一个 shard = 一个独立 `Kernel`；世界按 64×64 chunk 聚合切 shard；跨 shard 只许 `k.send(to, kind, data)` → `k.onMessage(kind, h)` |
| ② 无状态计数器随机 | 拆片 / 迁移 / 重放不改结果 | `k.rand(domain, ...keys)` = `statelessRand(seed, tick, domain, keys, counter)`，`k.randStream(...)` 取连续值 |
| ③ tick 定序 + 命令日志 | 分布式一致 / 可重放 / 可审计 | `Cluster` 公共 tick + `TickCommand{tick, seq, target, type, args}` 按 `(tick, seq)` 全序应用、append-only 进 `commandLog`；消息固定 `dueTick = T+1` |

#### ① 分片 + 消息

```ts
// 发：进 state.outbox（本 tick 内可任意次；seq 由 state.outSeq 单调分配）
k.send('shard-east', 'damage', { target: 42, amount: 7 });

// 收：在下一个 tick 开头（time/tick 推进之后、系统之前）按 inbox 顺序被调
k.onMessage('damage', (kk, msg) => {
  // msg.from = 源 shard id；msg.data；msg.seq
  applyDamage(kk, msg.data);
});
```

- **因果延迟固定 1 tick**（`dueTick = T+1`）：同一 tick 里 shard 之间不可能「你等我、我等你」——没有锁，也没有死锁；tick 边界就是全局 barrier。
- **消息顺序确定**：一个目标 shard 的 inbox 在投递前按 `(from, seq)` 排序 → 只看 `(from, seq)` 不看哪个 shard 先跑完。
- **未知 kind 静默忽略**：灰度升级时老 shard 可以忽略新消息；**重复注册 kind / 发给不存在的 shard** 则响亮抛错（拼写错不静默）。
- 每个 shard 是普通 `Kernel`：模块 `setup` 照旧（`card-draw` 模块对象直接复用到多个 shard 都没问题，setup 每次重跑）。

#### ② 无状态计数器随机（`k.rand`）

```
statelessRand(seed, tick, domain, keys…, counter) =
  mix32( …mix32( mix32(seed ^ K0) ^ fnv1a(domain) ) ^ mix32(tick × K1) ^ Σ 混入 key … ) / 2^32
```

- 全是 32 位整数位运算（`Math.imul` + 位异或，不用 `Math.sin` / 平台浮点）→ 跨机器、跨浏览器/Node 逐位一致。
- **值只由入参决定**：跟调用顺序、调用次数、谁先谁后完全无关。测试钉住：同 `(seed,tick,domain,keys)` 无论正序/反序/只调一个，值全一样；不推进 `state.rng`；`fromSnapshot` 后同参数同值。
- 用法约定：`domain` = 谁在用（如 `'card-draw.draw'`、`'pawn.behavior'`）；`keys` = 这次抽样绑定的身份（实体 id、chunk 坐标、序号）；同一 tick 内抽多个数 → 换 key 或用 `k.randStream(domain, ...keys).next()`（counter 0,1,2…）。
- `k.rng()` 保留：shard 内严格串行时用它没问题（`card-draw` 的轮盘赌仍在用）。**但它不能进并行代码**——哪天真把 shard 内按实体并行化，抽卡那一步把 `k.rng()` 换成 `k.rand('card-draw.draw', actor.id, ...)` 即可，值分布不变。

#### ③ tick 定序 + 命令日志（`Cluster`）

```ts
const c = Cluster.create({
  seed: 20261227,
  shards: [
    { id: 'shard-west', modules: [cardDraw, pawns, needs] },
    { id: 'shard-east', modules: [cardDraw, pawns, needs] },
  ],
});
c.submit({ tick: 0, seq: 1, target: 'shard-west', type: 'move', args: { pawn: 3, x: 10, y: 2 } });
c.submit({ tick: 0, seq: 2, target: '*', type: 'weather', args: { kind: 'rain' } });
c.tick(0.1); // 全局 tick +1
```

- shard 子种子 = `deriveShardSeed(clusterSeed, shardId)`（hash，不是按数组下标）→ **shard 列表换顺序 / 加删 shard 不改其它 shard 的随机序列**。
- `cluster.shardIds` 按字典序固定；`currentTick` 是下一个 `tick()` 要处理的编号（从 0 起，与 `Kernel.state.tick` 同相位：跑完第 N 个全局 tick 后两者都是 N）。
- `snapshot()` 产出纯 JSON `ClusterSnapshot{seed, tick, shards, pending, commandLog}`；`Cluster.fromSnapshot(snap, specs)` 恢复后继续跑与不中断逐字段一致（**在途 pending 消息也在快照里**——断点续跑不丢消息）。

**一次 `Cluster.tick(dt)` 的 5 步管线（barrier 语义）**：

```
1. 灌 inbox   上个 tick 路由好的 pending → 各 kernel.state.inbox（已按 (from,seq) 排序）
2. 应用命令   本 tick T 的命令按 seq 全序：target='*' 广播到所有 shard，否则只发目标 shard
3. 各 shard   kernel.tick(dt)（shard 内走 Kernel 的串行 after 拓扑；执行先后不影响结果）
4. 路由消息   收各 shard outbox → 进目标 shard 的 pending（dueTick = T+1），按 (from,seq) 排序
5. barrier    cluster tick = T+1
```

**确定性不变量（`src/__tests__/engine-cluster.test.ts` 钉住）**：shard 传入顺序无关（`[A,B]` 与 `[B,A]` 终态逐字段一致）；消息 `T+1` 投递且 `(from,seq)` 排序；命令 `(tick,seq)` 全序 + `'*'` 广播 + `commandLog` append-only；过期命令提交抛错；未知目标抛错；快照续跑一致。

### 6.3 真多核 / 真分布式：五项落地一览

| # | 能力 | 落点 | 测试 |
|---|---|---|---|
| 1 | 状态对账指纹 | `Kernel.stateHash()`（`hashValue(state)` 16 hex，key 排序规范化）；`Cluster.hashes()` → `{tick, shards:{id:hash}, pending:hash}`；`Cluster.stateHash()`；`compareHashes(local, remote)` → `{ok, diffs[]}`（逐项 `tick:` / `shard <id>:` / `pending:`） | `engine-handoff.test.ts` / `engine-worker.test.ts` / `engine-sequencer.test.ts` |
| 2 | 实体 handoff + epoch 围栏 | `Kernel.exportEntity(eid)` / `importEntity(packet)`（逐模块 `handoffOut` / `handoffIn` 打包/还原）；`Cluster.handoff(from, to, eid)`；`KernelState.epoch`；`InMessage{fromEpoch, toEpoch}`；`Cluster.resetShard(id, {seed?, state?})` | `engine-handoff.test.ts` 11 用例 |
| 3 | worker_threads 真多核 shard runner | `src/server/shard-worker.ts`（一个 worker 长驻一个 shard 的 Kernel）、`src/server/cluster-worker.ts` 的 `WorkerCluster`（管线与进程内 `Cluster` 同构，`Promise.all` barrier） | `engine-worker.test.ts`：与 `Cluster` 逐 tick `compareHashes` 全等 + 终态 `snapshot()` 全等 |
| 4 | shard 内按实体并行 | `Kernel.parallelForEach(kind, taskId, params?, opts?)`（async）、`SystemDef.parallel` / `SystemDef.access`、`Kernel.tickAsync(dt)`、`GameplayModule.parallelTasks`；`src/server/parallel-node.ts` 的 `NodeParallelExecutor`（worker 线程池） | `engine-parallel.test.ts` 7 用例：内联 ≡ worker 池逐位一致 |
| 5 | 网络 Sequencer 原型 | `src/server/sequencer.ts`：`Sequencer`（WebSocket 权威，`(tick,seq)` 定序，帧广播）+ `SequencerClient`（本地 `Cluster.fromSnapshot` 副本，每帧 `compareHashes` 对账；掉线重连先收全量 snapshot 再追帧） | `engine-sequencer.test.ts` 2 用例 |
| 6 | **分布式演算服务器（独立进程 shard）** | `src/server/shard-core.ts`（传输无关内核代理）+ `shard-server.ts`（独立 OS 进程 + TCP）+ `remote-cluster.ts` 的 `RemoteCluster` + `shard-cluster.ts`（WorkerCluster/RemoteCluster 共用管线）+ `shard-process.ts`（起进程/连进程）；`Sequencer` 三后端 `shards` / `workerShards` / `remoteShards` 三选一（§6.11） | `engine-distributed-server.test.ts` 3 用例：PID 互异 + 逐 tick/快照/handoff 全等 + 分布式权威下 WS 客户端逐帧一致 |

### 6.4 对账：stateHash / hashes / compareHashes

```ts
const a = Cluster.create({ seed: 7, shards: specs });
const b = Cluster.fromSnapshot(a.snapshot(), specs);
a.tick(0.1); b.tick(0.1);
a.hashes();        // { tick: 1, shards: { A: '…16hex', B: '…16hex' }, pending: '…16hex' }
a.stateHash();     // hashValue(hashes()) → 整个集群一个 16 hex 指纹（可放日志 / 心跳 / 对账包）
compareHashes(a.hashes(), b.hashes()); // { ok: true, diffs: [] }
```

- `Kernel.stateHash()` = `hashValue(this.state)`：`stableStringify` 做 key 递归排序（undefined 字段剔除、NaN → null）→ 双 32 位混洗 → 16 位 hex。**只依赖 state 的 JSON 值**，与对象 key 插入顺序无关 → 跨进程 / 跨机器可对。
- `Cluster.hashes()` 把 `pending` 也纳入（在途消息丢了也算分叉）；`tick` 不同 → `tick: a ≠ b`。
- 用法：副本每 N tick 比一次；对账不一致就报 `diffs`（哪个 shard / pending 分叉），再用「快照 + 重放」追（§6.8）。

### 6.5 实体 handoff + epoch 围栏

**id 全局唯一（先给 shard 分 id 段）**：`KernelState.idBase`（单 Kernel 默认 1）。`Cluster`（以及 `WorkerCluster`）按 `shardIds`（字典序）的 rank 给每个 shard 分配互不相交的 id 段：`idBase = 1 + rank × ID_STRIDE`（`ID_STRIDE = 1_000_000`，`state.ts` 定义、`engine/index.ts` 导出）。`spawn` 只在本段 `[idBase, idBase+ID_STRIDE)` 内分配（跳过已被 `adopt` 占用的号，段耗尽响亮抛错）；`adopt` 只在自己段的 id 才前移 `nextId`，**别处 shard 迁来的 id 不动本 shard 的分配游标** → 同一 Cluster 任意两个 shard 实体 id 不撞号，handoff 保留 id 安全（例：shard A 的实体从 1 起、shard B 从 1_000_001 起）。

**实体打包（模块自己带状态）**：

```ts
export interface GameplayModule {
  // …
  handoffOut?(k: Kernel, eid: number): unknown;           // 实体迁出前：把「按实体 eid 挂在模块里的状态」摘出来打包
  handoffIn?(k: Kernel, eid: number, data: unknown): void; // 实体迁入后：把它装回去
}
```

`card-draw` 已实现：`handoffOut` 把 `state.actors[eid]` 摘走 + 记 `orderIndex`（并维护 `state.order`）；`handoffIn` 恢复 `actors[eid]` 并插回 `order` 原位。`card-draw.behavior` 遍历 `order` 时实体不存在就 skip。`Kernel.importEntity(packet)` 收编时对未注册的模块包静默忽略（灰度）。

**Cluster.handoff(from, to, eid)**：源 shard `exportEntity`（逐模块 `handoffOut` → `despawn`）→ `HANDOFF_KIND('__handoff')` 消息直接进目标 `pending`（`fromEpoch = 源 epoch`、`toEpoch = 目标当前 epoch`、`seq = 源 outSeq++`）→ **下一 tick 开头**目标 `flushInbox` 遇 `HANDOFF_KIND` 调 `importEntity`。源状态变化立刻生效；错误（没有实体 / 源=目标 / 未知 shard）抛错且不动状态。`HANDOFF_KIND` 是引擎保留 kind，用户 `onMessage('__handoff')` 抛错。

**epoch 围栏**：`KernelState.epoch`（初始 0）。`Cluster.resetShard(id, { seed?, state? })`：新 Kernel 的 `epoch = 旧 epoch + 1`，清空该 shard 的 `pending`（计入 `droppedStaleCount`）；另外投递时 `InMessage.toEpoch !== 目标.state.epoch` 的消息一律丢弃并计入 `droppedStaleCount` → 即使「旧快照 + 新 pending」拼在一起（异地重载 / 网络延迟），旧世代消息也进不了新世代 state。`Cluster.epochOf(id)` 读当前世代。`WorkerCluster` 目前 epoch 恒 0（不做 resetShard）。

### 6.6 真多核 shard runner：WorkerCluster

| 文件 | 职责 |
|---|---|
| `src/server/worker-modules.ts` | `loadWorkerModules(entry, ctx)`：worker 里动态 import 入口（default 或具名 `createWorkerModules` 导出 `({ shardId, config }) => GameplayModule[]`） |
| `src/server/shard-worker.ts` | 一个 worker 长驻一个 shard 的 `Kernel`。协议（每请求带 `rid`，回 `{rid, ok:true, result}` / `{rid, ok:false, error}`）：`info → {hash,tick,epoch}`；`step {dt, inbox, commands}` → `{outbox, hash, tick}`；`snapshot → KernelState`；`exportEntity {eid} → {packet, seq}`（只打包，不自己发）；`loadState {state} → {hash}`。启动 post `{ready}` |
| `src/server/cluster-worker.ts` | `WorkerCluster.create({seed, shards:[{id, seed?, modulesEntry, modulesConfig?}]})` → 起 N 个 Worker，向每个 shard 传入与 `Cluster` 同规则的 `nextIdBase`。方法：`submit / tick(dt) / handoff(from,to,eid) / hashes() / stateHash() / snapshot() / terminate()` |

`WorkerCluster.tick(dt)` 与进程内 `Cluster.tick` 的 5 步一一对应：主线程清空 pending → 命令按 `(tick,seq)` 分到各 shard → `Promise.all(shardIds.map(step))`（**真多核**：每个 shard 一个线程，各跑 `kernel.tickAsync`）→ 收 outbox 路由写 pending（`fromEpoch:0, toEpoch:0`）→ `tick+1`。worker 的模块入口用 `execArgv: ['--import','tsx']`（Node 22 + tsx）直接跑 `.ts` 入口（worker 是独立 Node 线程，不走 vitest 模块图——所以通过文件 URL / 绝对路径动态 import，模块对象与进程内的那份互不相干，状态独立）。

**契约（`engine-worker.test.ts` 钉住）**：同 seed + 同命令 + 同入口 ⇒ 与进程内 `Cluster` 每 tick `compareHashes(wc.hashes(), cluster.hashes())` 全等；终态 `await wc.snapshot()` 与 `cluster.snapshot()` 深度全等（含 card-draw actor、跨 shard 消息日志、pending）；handoff 同样一致；worker 侧错误（无实体 / 未知命令 / 未知 shard / 源=目标）经 Promise reject 带回主线程。

### 6.7 shard 内按实体并行：parallelForEach / access / NodeParallelExecutor

**系统声明**：

```ts
export interface SystemAccess { reads?: readonly string[]; writes?: readonly string[] } // 'entity:<kind>' / 'slice:<key>' …
export interface SystemDef {
  id: string; after?: string[];
  update?: (k: Kernel, dt: number) => void | Promise<void>;
  access?: SystemAccess;   // parallel: true 时必填
  parallel?: boolean;      // 标了必须走 tickAsync（同步 tick 遇异步/parallel 系统 → 抛错提示改用 tickAsync）
}
export interface GameplayModule {
  id: string; requires?: string[];
  setup(k: Kernel): void;
  parallelTasks?: Record<string, EntityTaskFn>;  // 按实体并行任务的纯函数表（可被 worker 线程池装载）
  // …
}
```

**并发批次（装配期暴露写冲突）**：`resolveBatches()` 按 after 拓扑执行序**把相邻的 parallel 系统合并成一批**并发执行（`Promise.all`）——前提是 access 声明的写集互不相交、且不读对方写的资源（`accessCompatible`：A.writes∩B.writes、A.writes∩B.reads、B.writes∩A.reads 任一非空即不兼容）；不满足、没标 parallel、或中间隔着非 parallel 系统，就另起一批 → 串行。同批内读写不相交 ⇒ 并发与串行结果逐位一致。`systemBatchIds()` 可看分层结果。

**`await k.parallelForEach(kind, taskId, params?, opts?: { domain? })`**（async，只能在 `tickAsync` 的异步系统里调）：

1. 目标 = `kind` 的全部实体按 `id` 升序；空集返回 0。
2. 给每个实体做 JSON 深拷贝视图（`EntityView`）；随机用 `entityRndStream(seed, tick, domain, eid)`（= `randStream(seed, tick, domain, [eid])`）——**只由 (seed,tick,domain,eid) 决定，跟哪个线程算无关**。
3. `KernelOptions.executor`（`ParallelExecutor`）存在 → `await executor.run({taskId, seed, tick, domain, entities: views, params})` 并校验返回长度；不存在 → 本线程逐个调 `module.parallelTasks[taskId]`（内联基线）。
4. 合并：结果按 eid 升序逐条 apply —— `patch[PATCH_REMOVE] === true` → `despawn`；否则逐 key 写 `entity[key] = val`（改 `id`/`kind`/`$remove` 抛错）。返回 applied 数。
5. 错误文案：任务未注册 → `并行任务未注册：<taskId>`；重复注册 → `并行任务重复：…`；parallel 系统没声明 access → `系统 <id> 标了 parallel 但没声明 access（reads/writes）`；同步 `tick` 撞到异步/parallel 系统 → `系统 <sys.id> 是异步的（或被标成了 parallel）：请用 tickAsync(dt) 驱动`。

**`NodeParallelExecutor`（`src/server/parallel-node.ts`）**：`await NodeParallelExecutor.create({ size?, modulesEntry, modulesConfig? })` 起 worker 线程池（缺省 `min(4, max(1, availableParallelism()-1))` 个；每个 worker 是 `src/server/entity-task-worker.ts`，同一套 `parallelTasks` 从 `modulesEntry` 装载，`create` 时 `ping` 预热）；`run(req)` 按 `ceil(n/size)` 切块 `Promise.all` 派给 worker 逐实体跑任务，按块序拼回；`terminate()` 后再 `run` 抛错。**契约（`engine-parallel.test.ts`）**：worker 池与内联逐位一致（`snapshot()` 全等）；worker 侧任务错误传回主线程。

### 6.8 网络 Sequencer 原型（WebSocket）

`src/server/sequencer.ts`：

```ts
const seq = await Sequencer.start({
  seed: 31, dt: 0.5, shards: specs,
  autoTick: false,                       // true 时 setInterval(tickMs ?? 100) 自动 step()
  tickMs: 100,
  port: 0,                               // 0 = 随机端口；只听 127.0.0.1
  allowCommands: ['spawn', 'pulse'],     // 白名单；不给 = 允许一切已注册命令
});
seq.url;        // ws://127.0.0.1:<port>
await seq.step(); // 推进一个 tick（统一返回 Promise；分布式后端异步），返回 SequencerFrame{tick, dt, commands, hashes, hash} 并广播
seq.tick;       // = 权威后端 currentTick（下一次 step 的 tick 编号）
seq.authoritative; // 权威后端（Cluster | WorkerCluster | RemoteCluster，见 §6.11）：appliedCommands() / hashes() / stateHash()
await seq.stop();  // 停监听 + terminate 自己起的后端（WorkerCluster / RemoteCluster 连接）
```

协议（JSON）：

- 服务端 → 客户端：连接建立立刻 `{t:'snapshot', dt, snapshot: ClusterSnapshot, hashes}`；之后每 tick `{t:'frame', tick, dt, commands: TickCommand[], hashes, hash}`。
- 客户端 → 服务端：`{t:'cmd', id, type, args?, target?}` → `{t:'ack', id, ok:true, tick, seq}` 或 `{t:'ack', id, ok:false, error}`。服务端把命令的 `tick` 设为**当前** `cluster.currentTick`、`seq` 由 `nextSeq`（从 1 单调递增）分配 → 写进 `cluster.submit`。白名单外 → `命令不在白名单：…`；`target` 缺省 `'*'`（广播），非 `'*'` 先验 `cluster.kernel(target)`（未知 → `未知 shard：…`）。

`SequencerClient`（客户端本地副本）：

```ts
const c = await SequencerClient.connect(seq.url, { specs, timeoutMs? });
c.replica;        // Cluster.fromSnapshot(首帧 snapshot) → 之后每帧喂 commands + tick(dt)
c.checks;         // ReplicaCheck[]：每帧 {tick, ok, diffs, local, remote}；inSync = 最近一帧 ok
c.send(type, args?, target?); // Promise<{tick, seq}>
await c.waitForFrame(t);      // frame.tick >= t 的帧已处理完
await c.waitForNextFrame();
c.replica.stateHash(); c.lastServerFrame; c.close();
```

- **逐帧对账**：收到 `frame` 且 `frame.tick === replica.currentTick` → `replica.submit(...frame.commands)` → `replica.tick(frame.dt)` → `compareHashes(replica.hashes(), frame.hashes)` 入 `checks`。`frame.tick` 比本地副本大 → 记一条 `ok:false` 的帧缺口（理论上不出现）；小 → 旧帧忽略（重连前遗留）。
- **掉线重连（snapshot + 追帧）**：客户端重连（新 `SequencerClient.connect`）→ 先收全量 `ClusterSnapshot`（含 `pending` 在途消息与 `commandLog`）→ `Cluster.fromSnapshot` 直接与权威同 hash → 之后继续按帧追。**离线重放**：`Cluster.create({seed, shards})` 上把 `seq.authoritative.appliedCommands()` 按 tick 重放（每 tick 先 submit 该 tick 命令再 `tick(dt)`）→ 与权威 `compareHashes` 全等（`engine-sequencer.test.ts` 钉住）。
- **权威后端三选一（§6.11）**：`shards`（进程内 Cluster）/ `workerShards`（每 shard 一个 worker 线程）/ `remoteShards`（每 shard 一个独立进程，TCP）。`step()` 是异步的（`await seq.step()`）；tick 与 snapshot 走同一条串行队列（快照永远取在两个 tick 之间，且先于其后任何一帧发给该连接）。未知 shard 校验用后端的 `hasShard(id)`。

### 6.9 踩坑与测试事实

- `npx tsc --noEmit` → 0 错；`npx vitest run` → **75 files / 713 passed**（2026-12-27 加完分布式进程 shard 后全量重跑；其中引擎相关 8 个文件 57 用例）。
- worker_threads 里跑 TypeScript 入口：`new Worker(new URL('./xxx.ts', import.meta.url), { execArgv: ['--import', 'tsx'] })` 在 Node 22.23 + tsx 4.x 下可用，vitest 2.x 里同样生效（worker 自己走 tsx loader，不走 vitest 转换）。
- 一个真 bug（被 `engine-worker.test.ts` 抓出来）：最初 shard 各自 `nextId` 从 1 起 → A、B 各 spawn 一只鼠都是 id 1，handoff A→B 撞号 `adopt 实体 id 冲突：1`。修法 = §6.5 的 shard id 段（`idBase = 1 + rank × ID_STRIDE`；`Cluster` 与 `WorkerCluster`/`shard-worker` 同规则传 `nextIdBase`）。
- Sequencer 语义：`Cluster.handoff` 最初走 `src.send` 进 outbox 会延迟到「handoff 后第 2 个 tick」才收编；改为直接推进目标 `pending`（`fromEpoch/toEpoch` 盖当前世代、`seq = 源 outSeq++`），下一个 tick 开头收编（与 `send` 的 T+1 语义一致）。

### 6.10 遗留 / 下一步

1. `WorkerCluster` 补 `resetShard` / epoch（目前 epoch 恒 0；`shard-worker.ts` 已有 `loadState`，`WorkerCluster` 暴露出来 + 传 epoch 递增即可）。`RemoteCluster` 同理（协议已有 `loadState`）。
2. ~~Sequencer 接 `WorkerCluster`~~ ✅ 已做（§6.11：`workerShards` 线程后端 + `remoteShards` 独立进程后端）。剩：多机版 Sequencer 的持久化 commandLog / 鉴权 / 心跳；shard-server 的 TLS 与重连。
3. 旧 `src/sim` 玩法逐模块迁到 `GameplayModule`（`pawn` → ~~`needs`~~ ✅ 已做（§6.12）→ `gathering` → `building` → …）；~~`needs` 适合当第一个 `parallelForEach` 真实用户~~ ✅ 已是（§6.12）。
4. 行为验收：旧 `golden.test.ts` / `survival-loop.test.ts` 黑盒基线在新引擎等价 transcript 后换血；最后删旧 `src/sim` / `src/mods`。

### 6.11 分布式演算服务器：独立进程 shard（TCP）+ Sequencer 三后端（2026-12-27 追加）

**目标**：服务器不是单线程里跑一个 `Cluster`——每个分区（shard）跑在**自己的独立操作系统进程**里（不同 PID、不共享内存、独立事件循环），进程之间只传消息（TCP）；主进程只负责定序 / 路由 / 广播 / 对账，算力落在各分区进程里并行跑。`RemoteCluster` 与进程内 `Cluster` 走同一套 5 步管线、逐位一致。

| 文件 | 职责 |
|---|---|
| `src/server/shard-core.ts` | **传输无关**的 shard 内核代理 `createShardCore({ shardId, seed, nextIdBase?, modulesEntry, modulesConfig?, state?, extraInfo? })`：`info / step / snapshot / exportEntity / loadState` 五个 op（与原来 shard-worker 协议相同；`info` 顺带回 `pid` 与 `extraInfo`）。线程宿主与进程宿主共用这一份 |
| `src/server/shard-worker.ts` | worker_threads 宿主（`parentPort` 收发，`extraInfo` 带 `threadId`）→ `WorkerCluster` 用 |
| `src/server/shard-server.ts` | **独立进程宿主**：`node --import tsx src/server/shard-server.ts '<JSON 配置>'`，TCP 监听（换行分隔 JSON，同一套 `{rid, op}` 协议）；ready 后 stdout 打一行 `{"ready":true, "shardId","host","port","pid"}`。把 `host` 换成别的机器的地址即可跨机部署 |
| `src/server/shard-cluster.ts` | `ShardedCluster` 抽象基类：5 步 tick 管线（pending→inbox / 命令定序 / `Promise.all` 各 shard step / outbox 路由 / barrier）、`submit / tick / handoff / hashes / stateHash / snapshot / appliedCommands / hasShard / terminate`。子类只实现「怎么调到一个 shard」（`ShardCaller.call(op, payload)`） |
| `src/server/cluster-worker.ts` | `WorkerCluster extends ShardedCluster`（每 shard 一个 worker 线程；`WorkerShardSpec` 不变） |
| `src/server/remote-cluster.ts` | `RemoteCluster extends ShardedCluster` + `RpcShardClient`（`node:net` TCP 连接 `host:port`，`rid` 配对）。`RemoteCluster.create({ seed, shards: [{ id, host?, port }] })` |
| `src/server/shard-process.ts` | 本机起进程的小工具：`spawnShardProcess({ shardId, seed, nextIdBase?, modulesEntry, modulesConfig?, host? })` → `{ id, host, port, pid, stop() }`；`spawnShardProcesses({ seed, shards: [{ id, modulesEntry, modulesConfig? }] })` → `{ cluster, handles, stop() }`（id 段规则与 Cluster/WorkerCluster 相同） |
| `src/server/sequencer.ts` | `SequencerOptions` 新增 `workerShards?`（线程后端）与 `remoteShards?`（独立进程后端）；与原来的 `shards`（进程内）**三选一**。`step()` 改为 `Promise<SequencerFrame>`（分布式后端异步，测试要 `await seq.step()`）；tick 与 snapshot 进同一条串行队列（快照永远取在两个 tick 之间、且先于其后任何一帧发给该连接）；`autoTick` 上一 tick 没算完就跳过本次；`stop()` 会 `terminate()` 自己起的后端。`Cluster` 新增 `hasShard(id)` 供 target 校验 |

**三种权威后端（协议 / 帧 / 客户端完全不变）**：

```ts
// ① 进程内（单线程，最轻；测试 / 小规模）
Sequencer.start({ seed, shards: specs, … })
// ② 线程分片（本机多核：每个 shard 一个 worker_threads 线程）
Sequencer.start({ seed, workerShards: [{ id: 'A', modulesEntry, modulesConfig }, …], … })
// ③ 独立进程 / 跨机（分布式演算：每个 shard 一个 OS 进程，TCP）
const dist = await spawnShardProcesses({ seed, shards: [{ id: 'A', modulesEntry, modulesConfig }, …] });
Sequencer.start({ seed, remoteShards: dist.handles.map(h => ({ id: h.id, host: h.host, port: h.port })), … })
```

**实测（`npx tsx scripts/demo-distributed-server.ts`，2026-12-27 本机）**：3 个 shard 进程 PID 70254 / 70261 / 70272（主进程 70231，互不相同）→ Sequencer 只定序路由广播 → 2 个 WebSocket 客户端各发命令 → 4 个 tick 每帧两边副本比对全 ✓ → 掉线 2 tick 后重连拿快照 tick=6 校验码一致 → 从命令日志单进程重放 7 个 tick 与 3 进程分布式实跑**逐位一致**（`c117b057bd…`）。

**测试（`engine-distributed-server.test.ts` 3 例钉住）**：① 两个 shard 的 PID 互不相同且 ≠ 测试主进程；`RemoteCluster` 与进程内 `Cluster` 逐 tick `compareHashes` 全等、终态 `snapshot()` 全等、`appliedCommands()` 全等、handoff 一致；② `Sequencer` 用 `remoteShards`：WebSocket 定序 / 广播帧 / 副本逐帧比对一致 / 未知 shard 拒绝 / 掉线重连快照追平；③ `Sequencer` 用 `workerShards` + `autoTick`：客户端自动追帧每帧一致。

**踩坑**：vitest 的 SSR 转换里 `import.meta.resolve` 不存在（`__vite_ssr_import_meta__.resolve is not a function`）→ `shard-process.ts` 改用 `createRequire(import.meta.url).resolve('tsx/package.json')` 推出 `node_modules/tsx/dist/loader.mjs` 的 file URL 传给子进程 `--import`（解析不到才回退裸包名 `tsx`）。

### 6.12 第一批真实玩法迁移：needs（2026-12-27 追加，单权威单线程基线）

**范围**：把旧 `src/mods/packs/needs.ts` 的第一块迁成 v4 的 `GameplayModule` —— `src/gameplays/needs/index.ts`（`createNeedsModule` / `getNeeds`；`id: 'needs'`，`requires: ['card-draw']`）。这轮不碰服务器/分布式（`src/server/**`、`src/engine/**` 零改动）→ 在进程内单权威（`Kernel` / `Cluster.tickAsync`）先跑通，合并分布式后端后直接按 shard 装配（`worker-entry.ts` 已备好 modulesEntry）。

**做什么**：
- 需求四维 `pawn.needs = { food, rest, mood, san }`（0..100，随实体走 → handoff 自动带走）；默认初始 `{90, 90, 70, 90}`（旧 `sim.ts:141`）、衰减 `0.15 / 0.15 / 0.05 / 0.03` 每秒（旧 tuning 同数）、下限 clamp 0。
- **`needs.decay.sys`（parallel + access）**：`parallel: true`，`access: { reads: ['entity:pawn'], writes: ['entity:pawn'] }`，`await k.parallelForEach('pawn', 'needs.decay', { dt, rates }, { domain: 'needs.decay' })`；纯函数 `parallelTasks['needs.decay'] = needsDecayTask`（只读实体视图 + params 里的 dt/rates，不用随机流）→ 不配 executor 内联串行、配 `NodeParallelExecutor` worker 线程池，两条路径逐位一致。**注意**：装了 needs 后内核有 async 系统 → 必须 `tickAsync(dt)`（同步 `tick()` 会抛错提示 tickAsync），`Cluster.tickAsync` 同理；批次划分 `[['card-draw.behavior'], ['needs.decay.sys']]`。
- **种子卡**（注册进 card-draw；旧 4 条权重钩子逐条照搬）：`wander`（闲逛 weight 3 / 3s，心情 +0.5/s）、`eat`（吃东西 weight 8；condition `food<95 && stock.food>0`；action 扣 1 份库存 → food +40、mood +2 → `cd.finish(actor.id)` 即时收工、下一 tick 重抽）、`sleep`（睡觉 weight 6 / 10s；condition `rest<70`；action rest +3/s（旧 sleepRestWild）；rest ≥ 98 自动 finish）。
- **card-draw 补一个 `finish(actorId)`**（旧 sim 的 `finishCard`）：结束当前卡（`onEnd('finished')`，`CardEndReason` 加 `'finished'`），`busyUntil = 当前时刻` → 下一 tick 重抽（用于 eat 这种「一口就完事」的即时卡）。
- **权重钩子**：food<45 → eat ×4 / gather ×2.5（<55 → ×1.8 / ×1.4）；rest<35 → rest ×5（<50 → ×2）；mood<70 → wander ×1.5 / social ×2；san<40 → fight ×0.5 / rest ×1.5。需求只推权重、不是强规则（抽不到就继续饿）——与旧包同原则。
- **库存**：本模块 slice `needs` = `{ food }`（`api.addFood / food`；旧 `ctx.stockpile.food` 的 v4 落点）。多 shard 时库存归单个 shard；跨 shard 调拨/烹饪/狩猎（meal/meat）等 cooking/hunting 迁入后再接。
- **命令** `spawnPawn`（`args: { name?, needs? }`）→ 生成 `pawn` + `enroll`，供 Cluster/Sequencer 的 `TickCommand` 用；api：`spawnPawn / needsOf / setNeeds / addFood / food`。
- **未迁（注明）**：旧 needs 里靠地图/寻路/火堆的「睡觉磁铁找火」「闲逛随机走格」—— v4 还没有 world/pawn-move/building 模块，先原地睡 + 只回心情；等 building/world 迁入后按旧磁铁范式接回。旧 `needs.ts` 三种食物（熟食/肉/生食）同。

**文件**：新增 `src/gameplays/needs/index.ts`、`src/gameplays/needs/worker-entry.ts`（worker/modulesEntry 入口：`[createCardDrawModule(), createNeedsModule(cfg?.needs)]`）、`src/__tests__/needs-gameplay.test.ts`（10 用例）；改 `src/gameplays/card-draw/index.ts`（`finish` + `'finished'`）。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **76 files / 723 passed**（新增 needs 10 例；needs-gameplay 10、card-draw 12、engine-core 9 单跑全绿）。用例点名：衰减数值 / clamp 0 / 同步 tick 抛 tickAsync / batch 划分 / 权重乘数阈值（含探针卡 gather·social·fight）/ 无库存 eat 进不了候选 / eat 即时卡 finish 后重抽 / sleep 睡饱即醒 / 两次独立跑 hash 全等 / 快照续跑 ≡ 直跑 / NodeParallelExecutor 与内联 stateHash·snapshot 全等 / Cluster 命令 spawnPawn + handoff 保留 needs 与抽卡账本 + 快照续跑一致。

### 6.13 本地单权威「可玩全栈」：真 WebSocket 后端 + 浏览器前端逐帧对账（2026-12-27 追加，fork 线）

**目的**：把「可跑后端」和「可跑前端」真正接起来 —— 单权威（本机一个 Node 进程）WebSocket 服务器 + 浏览器页面（原生 `WebSocket`，不是 Node 的 `SequencerClient`），页面里跑本地副本逐帧对账。

**文件**：
- `scripts/demo-playable-server.ts`：一个 Node 进程起两样东西 ① `Sequencer`（单权威 WebSocket，后端 `workerShards`：分区 A/B 各一个 worker 线程；`shard-core` 用 `tickAsync` 驱动，所以 needs 的并行衰减系统能跑；`dt=1`、每 250ms 一回合、`allowCommands: ['spawnPawn','addFood']`；演示用加速 NeedsOptions：foodDecay/restDecay 0.9/s、mood 0.3、san 0.18，初始 `{55,55,60,70}`，库存 8）② 一个小 HTTP 服务 serve 页面并把 `wsUrl / seed / dt / shardIds / needs 参数` 注入 `window.__PLAY__`（页面里是 `/*__PLAY_CONFIG__*/null` 占位，服务端每次请求替换）。
- `scripts/demo-playable-page.html`（单文件，内嵌 esbuild 打的 IIFE `V4` 包：engine + card-draw + needs，约 49KB 脚本）：`new WebSocket(wsUrl)` → 收 `snapshot` → `V4.Cluster.fromSnapshot(snapshot, specs)` 建本地副本（`createCardDrawModule()` + `createNeedsModule(cfg.needs)`，与 `needs/worker-entry.ts` 同构）→ 每个 `frame` 按序 `replica.submit(...frame.commands)` → `await replica.tickAsync(frame.dt)`（浏览器里 `parallelForEach` 内联跑）→ `V4.compareHashes(replica.hashes(), frame.hashes)` → 顶部徽标「✓ 最近一帧一致（已核对 N 帧）」/「✗ 不一致」；渲染每只鼠的四条需求条、当前卡 + 剩余秒数、分区存粮、分区校验码；按钮发 `{t:'cmd', type:'spawnPawn'|'addFood', target}`，`ack` 显示「第几回合 · 第几条」；断线 1.5s 自动重连（新快照重建副本）。
- `src/gameplays/needs/index.ts`：加命令 `addFood`（`args.n` 加到该 shard 的库存 slice；`spawnPawn` 已有）；`needs-gameplay.test.ts` 加 1 例（target A 加 7 → A=7、B=0）。

**验证**：
- `npx tsc --noEmit` 0 错；`npx vitest run` → **76 files / 724 passed**（needs 11 例）。
- 端到端（真服务器 + jsdom 跑真页面、真 `WebSocket`）：`npx tsx scripts/demo-playable-server.ts --http 18877 --ws 18878` → 页面连上 `ws://127.0.0.1:18878` → 快照回合 27 → 帧对账 ✓ → 点「＋撒 5 份存粮」存粮 8→13（ack：「第 27 回合 · 第 1 条」）→ 点「＋生成一只鼠」出现 `鼠A1 #1 闲逛 · 还剩 3.0 秒`（饱食 54 / 精力 54 / 心情 60 / 精神 70）→ 6 秒观察：卡在 闲逛 / 睡觉 / 吃东西即时卡（显示「刚干完，下回合再抽」）之间切换，数值逐帧变化（54,54,60,70 → 51,51,61,69 …），全程 27 帧逐帧对账 ✓ → `E2E OK`。
- Windows 宿主 → WSL：`http://localhost:18877/` 200（注入 `ws://localhost:18878`），.NET `ClientWebSocket` 连 `ws://localhost:18878` 收到 snapshot JSON（localhost 转发两端口都通）。
- 未改 `src/server/**`、`src/engine/**`（另一 fork 的分布式服务器文件零改动）。

**注意 / 已知限制**：进程内 `Cluster.tick()` 是同步的，装 needs（async parallel 系统）会抛「请用 tickAsync」→ 所以本地服务器用 `workerShards` 后端（`shard-core` 的 step 本来就是 `await k.tickAsync`）；纯单线程 `shards` 后端若要挂 needs，需让 Sequencer 的 authority tick 走 `Cluster.tickAsync`（✅ 已在 §6.14 修复：Sequencer 优先调用 `authority.tickAsync`，客户端副本 `await tickAsync`）。页面刷新即重拿最新快照。

### 6.14 Gemini Neon 共同审阅 4 个 P0 修复（2026-12-27 追加）

**背景**：通过本机 9413 CDP 打开 Gemini（Task 模式、Neon 模型），原生导入 GitHub 分支 URL `https://github.com/Hana-ame/infcanvas/tree/rewrite/v4-core` 审阅全量代码。Gemini 肯定架构方向，但指出 4 个 P0 级硬伤 + 若干 P1/P2（完整记录见知识库 `infcanvas-v4-gemini-review-2026-12-27.md`）。本轮只修 4 个 P0 并补回归，P1/P2 留待下一批。

| 编号 | 问题 | 修法 | 落点 |
|---|---|---|---|
| P0-1 | Sequencer 异步 step() 飞行期间到达的命令会被贴到已抽空的旧 tick，下一帧抛「过期命令」并永久卡死权威循环 | 命令接收（onClientMessage）也进 `enqueue` 串行队列：等当前 tick 跑完、`currentTick` 前进后再分配 tick/seq 并回 ack；校验失败仍回 `ack ok:false` | `src/server/sequencer.ts` |
| P0-2 | Sequencer 对进程内 `Cluster` 调同步 `tick()`、`SequencerClient.applyFrame` 也调同步 `tick()` → 挂上 needs 等异步玩法直接抛「请用 tickAsync」 | `SequencerAuthority` 增可选 `tickAsync?`，`step()` 优先 `await authority.tickAsync(dt)`（进程内 Cluster 走 `Cluster.tickAsync`，分布式后端的 `tick` 本身返回 Promise）；`SequencerClient.applyFrame` 改异步：帧按 `frameChain` 串行排队并 `await r.tickAsync(frame.dt)`；`waitForFrame/waitForNextFrame` 在异步推进完成后才 resolve | `src/server/sequencer.ts` |
| P0-3 | handoff 是旁路操作：不进 commandLog、不随帧广播 → 在线客户端副本与离线重放都分叉 | `Cluster.handoff` / `ShardedCluster.handoff` 立刻迁移源 shard 的同时记一条保留命令 `HANDOFF_COMMAND='$handoff'`（`tick=当前待跑 tick`，内部负 seq 排在同 tick 用户命令前，args `{from,to,eid}`）进 commandLog；`Cluster.tick/tickAsync` 与 `ShardedCluster.tick` 加 **phase 0**（先执行到期 handoff 命令再 deliverInbox，目标 shard 同 tick 开头收编，与原先立即生效语义一致）；`Sequencer.step()` 用 `broadcastCursor` 按日志下标切片，tick 之间记录的 handoff 命令也会进下一帧；`Sequencer.handoff(from,to,eid)` 走串行队列；新连接快照里已有的 handoff 命令（`SequencerClient.applyFrame` 用 `tick:seq:type` 判重）不会在下一帧重复执行；`ShardedCluster.handoff` 用 `exportEntity` 回传的新 hash 刷新 `shardHashes[from]` | `src/engine/cluster.ts`、`src/engine/index.ts`、`src/server/shard-cluster.ts`、`src/server/shard-core.ts`、`src/server/sequencer.ts` |
| P0-4 | shard 宿主 `void handleLine` / async message 并发重入 Kernel；单 shard 失败后其他 shard 已前进 → 集群撕裂 | ① `createShardCore` 内部加请求串行队列（线程宿主 + 进程宿主共用，一次只让一个请求进 Kernel；队列异常后继续接下一个）；② `ShardedCluster.tick` 用 `Promise.allSettled` 等全部在途请求落地，任一失败则置 `fault` 隔离（之后 `tick/submit/handoff` 全部抛「集群已隔离…」），新增 `async restore(snapshot)` 用各 shard 的 `loadState` 重建并恢复 tick/pending/commandLog/指纹缓存、清除隔离，可继续 tick；③ `exportEntity` 顺带回最新 `hash`。另顺手修 P1-3 的连接顺序：新连接快照发完才加入广播集 | `src/server/shard-core.ts`、`src/server/shard-cluster.ts`、`src/server/shard-server.ts`、`src/server/shard-worker.ts` |

**测试**：新增 `src/__tests__/engine-p0-regressions.test.ts` 5 例 + 辅助异步模块 `src/__tests__/helpers/async-demo-modules.ts`：
- P0-1：workerShards + 慢异步系统（150ms），`step(0)` 飞行中 `send()` → ack.tick=1，之后 step(1) 不抛且帧含该命令，客户端逐帧对账 ok；
- P0-2：进程内 `shards` 后端 + 真实 `card-draw + pawn + needs`（parallelForEach），`SequencerClient` 逐帧对账 ok、副本 needs 真衰减；
- P0-3：在线两个副本 + handoff 后新连接快照 + 后续帧 + 离线重放 commandLog 全部逐位一致（覆盖快照后下一帧含 handoff 不重复执行）；
- P0-4①：直接向 `shard-server` 同一 TCP 连接并发写两条 `step`，两条都 ok 且 tick 依次为 1、2（不会撞上「并发重入」）；
- P0-4②：WorkerCluster 一个 shard 系统抛 boom → tick 拒绝且 `fault` 隔离、后续 tick/submit 抛「已隔离」；`restore(snapshot)` 后 hash 回到快照并可继续 tick，与 `Cluster.fromSnapshot` 参照逐位一致。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **79 files / 738 passed**（引擎相关含 P0 回归 10 文件 72 例）。

**本轮未修（仍按 Gemini 清单留在 P1/P2）**：card-draw 单流 `k.rng()` 与 `onDespawn` 钩子、`entities()`/`slice` 写边界、分布式 epoch 围栏（`fromEpoch/toEpoch` 仍写死 0）、`resetShard` 时钟对齐、RPC/worker 超时与 `exit` 监听、TCP/WS 鉴权与背压、每 tick 全量 stateHash/JSON 拷贝性能优化等。

### 6.15 Gemini 第二轮复审后的 2 个新 P0 + P1 修复（2026-12-27 追加）

**背景**：Gemini（Neon / Task 模式，重新导入分支 URL `https://github.com/Hana-ame/infcanvas/tree/rewrite/v4-core`）第二轮复审结论：4 个 P0 中 3 个通过（P0-1/P0-2/P0-4①），P0-3 主链路通过但恢复组合有边界，P0-4② 未完全闭环；另抓出 2 个新 P0 + 4 个 P1 + 若干 P2。本轮把 2 个新 P0、4 个 P1 与主要 P2 一起修掉并补回归。

| 类别 | 问题 | 修法 | 落点 |
|---|---|---|---|
| 新 P0 | 隔离态下 `snapshot()/hashes()` 未拦截，新连接可能拿到「一半新一半旧」的撕裂快照 | `ShardedCluster.hashes()` / `snapshot()` 开头调 `assertHealthy()`，`snapshot()` 取完后再次校验；`Sequencer.sendSnapshot` 失败时关闭该连接（1011）且不加入广播集 | `src/server/shard-cluster.ts`、`src/server/sequencer.ts` |
| 新 P0 | worker 线程真崩溃退出（OOM / `process.exit`，不触发 `error`）→ 等待 Promise 永不 settle，tick / parallelForEach 永久挂死 | `ShardWorker` 监听 `exit`，记录 `dead` 并 reject ready + 全部 waiters，后续 `call()` 立刻拒绝；`NodeParallelExecutor` 每 worker 记录 `dead` + 监听 `exit`，`create()` 预热失败自动 terminate；`RemoteCluster` 的 `RpcShardClient` 增单次 RPC 超时（默认 10s）、断连后按需自动重连同一 host:port、回复缓冲 64MB 上限、close 直接 destroy 不等对端；`shard-server` 写前检查 + 输入缓冲 64MB 上限；`spawnShardProcess` 支持指定端口（同端口重启恢复） | `src/server/cluster-worker.ts`、`src/server/parallel-node.ts`、`src/server/remote-cluster.ts`、`src/server/shard-server.ts`、`src/server/shard-process.ts` |
| P1 | 客户端可注入保留命令 `$handoff`（未配白名单时绕过 `Sequencer.handoff()`） | `Sequencer.onClientMessage` 无条件拒绝 `msg.type === HANDOFF_COMMAND`（先于白名单判断） | `src/server/sequencer.ts` |
| P1 | `ShardedCluster.tick()` phase 0/1/2 抛错不置 `_fault`，状态半改后继续静默分叉 | phase 0 先整体预校验（过期 / 未知 shard / 源=目标 / 非整数 eid）再执行；整个 tick 管线（phase 0~5）包进外层 try/catch，任何异常都置 `_fault` 并抛出 | `src/server/shard-cluster.ts` |
| P1 | Sequencer 无统一恢复入口；外部直接恢复底层集群会让 `broadcastCursor` 失步（回滚后日志变短、游标停高位），后续帧漏发命令、在线副本分叉且不重推快照 | `Cluster` 新增原地 `restore(snap)`（重建 Kernel / pending / commandLog / tick / nextHandoffSeq，清空 queue）；`Sequencer.restore(snap)` 串行调用后端 restore，重置 `broadcastCursor`、上行 `nextSeq`（日志最大 seq+1）、`lastFrame` / `lastError`，并向全部在线客户端重推全量快照 | `src/engine/cluster.ts`、`src/server/sequencer.ts` |
| P1 | `SequencerClient` 收到 snapshot 未与在途 `frameChain` 串行，旧帧收尾会把 check / lastServerFrame 写回新快照之后 | snapshot 处理也进 `frameChain`（`applySnapshot`）；`waitForNextFrame` 等待者改带 reject；`known` 去重只扫日志尾部当前 tick（去掉每帧 O(历史)）；close 时立刻 reject `tickWaiters` / `frameWaiters`；已关闭后 `waitForFrame/NextFrame` 立刻拒绝 | `src/server/sequencer.ts` |
| P2 | `autoTick` 与命令/快照共享 `pendingTasks` 计数，高频命令会饿死自动节拍 | 改为独立 `stepping` 标志；`enqueue` 移除 `pendingTasks` | `src/server/sequencer.ts` |
| P2 | 玩法边界静态扫描漏副作用 import / 动态 import / require / `.mts` | `gameplay-boundary.test.ts` 统一 `importSpecifiers()` 收集四类说明符，walk 纳入 `.mts`（仅存在玩法插件的 `rewrite/v4-gameplays` 分支；本分支无玩法插件，保留基线版扫描） | `rewrite/v4-gameplays` 的 `src/__tests__/gameplay-boundary.test.ts` |

**新增测试**：`src/__tests__/engine-p0-round2.test.ts` 10 例 + 崩溃辅助模块 `src/__tests__/helpers/crash-demo-modules.ts`：
1. 隔离态 `hashes/stateHash/snapshot` 均抛「已隔离」，`restore` 后恢复；
2. 隔离态下 `SequencerClient.connect` 拿不到快照（连接被断开/报已隔离）；
3. `ShardedCluster.tick` phase 0 非法 handoff 与 phase 2 未知 target 都置 `fault`；
4. `WorkerCluster` 中 shard `process.exit` 与 `NodeParallelExecutor` 中 worker `process.exit` 都快速拒绝不挂死，后续调用立刻拒绝；
5. 客户端伪造 `$handoff` 被拒（无白名单时也拒），正常命令照常；
6. `Sequencer.restore` 后在线客户端收到重推快照、游标/seq 重置、后续帧逐帧对账一致；
7. 慢异步系统下 frame 在途时收到 snapshot，旧帧不会把 `checks`/`lastServerFrame` 写回；`close()` 立即拒绝 `waitForFrame`/`waitForNextFrame`；
8. `WorkerCluster` 走 `Sequencer.handoff`：在线副本与新连接快照一致；
9. `RemoteCluster` 对端不回包时 RPC 超时快速失败；
10. `RemoteCluster` 分片进程被杀 → 隔离，同端口重启后 `restore` 自动重连并 `loadState` 恢复，后续 tick 与参照一致。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **81 files / 754 passed**（`rewrite/v4-core` 纯引擎分支；本批新增 10 例。带玩法插件的 `rewrite/v4-gameplays` 分支为 86 files / 782 passed）。

**仍未处理（后续）**：分布式 epoch 围栏（`fromEpoch/toEpoch` 仍写死 0）、TCP/WS 鉴权与 TLS、慢客户端背压、每 tick 全量 stateHash/JSON 拷贝性能优化等。

### 6.16 Gemini 第三轮复审后的 2 个新 P1 + P2 收敛（2026-12-27 追加）

**背景**：Gemini（Neon / Task 模式，重新导入分支 URL）第三轮复审确认：第二轮遗留的 2 个新 P0 与 4 个 P1 核心问题全部修好；静态验证新底座与旧 `src/sim`、`src/client`、`src/server/game-server.ts` 零耦合；本轮新增 0 个 P0，但新抓 2 个 P1（都在本轮新增的故障恢复/断连路径）和若干 P2。该轮复审时原工作分支同时包含玩法提交，之后按分支分离规则把玩法（库存/世界/采集、插件解耦、塔防）移到 `rewrite/v4-gameplays`；本分支 `rewrite/v4-core` 重建为纯引擎历史 `a27d84f → 8d4f9f0 → e24acbc`，引擎修复内容逐项保留。

| 类别 | 问题 | 修法 |
|---|---|---|
| 新 P1 | `RpcShardClient.ensureSocket()` 建连途中调用 `close()`：只 `destroy()` 未传 Error（只发 close 不发 error），且无 close 监听、未清 `connecting`，调用会挂满 `timeoutMs`；`connect` 回调未检查 `closed`，关闭后可能复活 socket | `ensureSocket` 对建连中 socket 加 `once('close')` → `failConnect`；`connect` 回调开头 `if (this.closed)` 立刻失败；`close()` 先清 `connecting`，`pending.destroy(new Error('shard server 连接已关闭'))` 借 error 事件同步清理 timer 并 reject |
| 新 P1 | `ShardedCluster.restore(snap)` 边检查边 `loadState`：缺片或半途某 shard `loadState` 失败时，已加载的 shard 停在新态、其余在旧态，但 `_fault` 仍为 null → 未隔离的撕裂集群 | 先整体校验所有 shard 状态存在（缺片一个 `loadState` 都不发、健康集群不受影响）；`loadState` 循环包 try/catch，任何失败置 `_fault` 再抛出；seed 比较改为 `snap.seed >>> 0` 与 `Cluster.restore` 一致；`snapshot()` 记录起始 tick，取完后校验 `_tick` 未变（并发 tick 成功的混合快照作废） |
| P2 | `RpcShardClient.call()` RPC 超时只删 waiter、不丢 socket，半开连接会被后续 `restore()` 复用再次超时 | 超时直接 `dropSocket(socket, err)`（拒绝同连接全部等待者并销毁），下一次 `call()` 走 `ensureSocket()` 重连 |
| P2 | `SequencerClient.close()` 只调 `ws.close()`，半开连接时等待者拖到超时；`waitForFrame`/`waitForNextFrame` 超时回调不移除 waiter | 抽出 `rejectPendingWaiters()`，`ws.on('close')` 与本端 `close()` 都立刻调用；两个 wait 超时回调先把自身从 waiter 数组移除 |
| P2 | `ShardWorker`：`exit` 无条件覆盖 `error` 留下的原始死因；`postMessage` 同步抛错漏删 waiter；`close()` 不 reject 未 settle 的 `ready`；`WorkerCluster.create` 的 `initHashes()` 在 try/catch 外（失败泄漏线程） | `error`/`exit` 只在 `dead` 为空时写入；`call` 用 try/catch 删 waiter 并 reject；`close()` 调用 `readyRejectFn`；`create` 把 `initHashes()` 并入 try/catch，失败关闭全部 worker |
| P2 | `NodeParallelExecutor` 用递增 rid 作稀疏数组下标；`error`/`exit` 死因被覆盖 | `waiters` 改 `Map<number, Waiter>[]`；`dead` 只在为空时写入 |
| P2 | `gameplay-boundary` 扫描漏 `.cts/.js/.mjs` 与模板字符串动态 `import()`/`require()` | 只在 `rewrite/v4-gameplays` 分支生效：`walk` 扩到 `.ts|.mts|.cts|.js|.mjs`，`importSpecifiers` 增加模板字面量 `import(\`...\`)` 与 `require(\`...\`)`（本分支无玩法插件，保留基线版扫描） |
| 测试清理 | round2 测试里 `mkSpecs` 死代码；Test 8 标题「带模块状态」实际未验证模块私有状态 | 删除未用 `mkSpecs`；标题改为「在线副本与新连接快照一致」 |

**新增测试**：`src/__tests__/engine-p0-round3.test.ts` 6 例：
1. `ShardedCluster.restore` 缺片先整体校验：0 次 `loadState`、fault 为 null；
2. `restore` 半途 `loadState` 失败 → 置 `fault`，后续 tick / hashes 抛已隔离；
3. `snapshot()` 期间并发 tick 推进 → 快照抛「已推进」作废，集群健康未隔离；
4. `RpcShardClient` 建连途中 `close()` → 1s 内 reject 且 `closed=true`；
5. `RpcShardClient` RPC 超时 → 丢弃第一条假死连接，下一次 call 自动建立第二条连接成功；
6. `SequencerClient.close()` 在底层 ws 不回 close 事件时也立刻拒绝 `waitForFrame` / `waitForNextFrame`。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **81 files / 754 passed**（`rewrite/v4-core` 纯引擎分支，含本批新增 6 例；玩法分支 `rewrite/v4-gameplays` 为 86 files / 782 passed）。

**仍未处理（后续）**：分布式 epoch 围栏（`fromEpoch/toEpoch` 仍写死 0）、TCP/WS 鉴权与 TLS、慢客户端背压、每 tick 全量 stateHash/JSON 拷贝性能优化；64MB 上限小阈值单测、Sequencer.restore 走 worker/remote 后端的专门测试可继续补强；玩法分支的注释内 import 误报（fail-closed）可后续处理。第四轮复审记录的 4 个非阻断 P2（关闭后 `send()` 立即拒绝、并发快照加 `stateEpoch`、round3 测试补 `send` 断言、边界扫描补 `.cjs`）中，前 3 项已于 §6.17 在 `rewrite/v4-core` 修掉，第 4 项随玩法分支处理。

### 6.17 Gemini 第四轮复审确认 + 非阻断 P2 收尾（2026-12-27 追加）

**第四轮结论**：重新导入 `rewrite/v4-core` 后 Gemini 确认：第三轮抓出的 2 个新 P1 全部修好且无新回归；`engine-p0-round3.test.ts` 6 例中 5 例完全真实覆盖（第 6 例标题含 `send ack` 但测体漏发 `send`，属非阻断）；玩法分支的塔防插件边界合规；**P0 = 0、P1 = 0，可以作为独立旁路底座合入（不替换 main）**。仅记录 4 个可选 P2。

本批在纯引擎分支 `rewrite/v4-core` 收尾其中 3 项（另 1 项 `.cjs` 扫描扩展属于玩法分支 `rewrite/v4-gameplays`，本分支不动）：

| 项 | 修法 | 落点 |
|---|---|---|
| `SequencerClient.send()` 关闭后仍会建 timer 并调 `ws.send`；底层同步抛错时 timer/ack 不清理 | 开头加 `if (this.closed) return Promise.reject(new Error('连接已关闭'))`；`ws.send` 包 try/catch，异常时 `clearTimeout` + `acks.delete(id)` + reject | `src/server/sequencer.ts` |
| `ShardedCluster.snapshot()` 只比对 `_tick` 与 `_fault`，绕过 Sequencer 并发 `handoff()` 或同 tick `restore()` 时漏检 | 新增单调 `stateEpoch`：`tick` 开始与 barrier 完成、`handoff` 成功、`restore` 成功后各递增；`snapshot()` 记录起始 `stateEpoch`，取完后同时校验 `_tick` 与 `_stateEpoch` 未变，否则抛「快照期间集群状态已变化」 | `src/server/shard-cluster.ts` |
| round3 测试标题含 `send ack` 但未实际断言 `send` 被拒；round2 文件头仍写「（带模块状态）」 | 关闭后补 `await expect(c.send('spawn', ...)).rejects.toThrow(/连接已关闭/)`；更新快照报错断言；清理 round2 文件头注释 | `src/__tests__/engine-p0-round3.test.ts`、`src/__tests__/engine-p0-round2.test.ts` |
| core 文档口径与分支拆分后的实际不符 | 修订 §6.15/§6.16：core 分支保留纯引擎历史 `a27d84f → 8d4f9f0 → e24acbc`，玩法与边界扫描扩展在 `rewrite/v4-gameplays`；core 验证口径 81 files / 754 passed | 本文件、`docs/PROGRESS.md` |

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **81 files / 754 passed**（纯引擎分支，用例数不变：3 个 P2 收尾不改变用例条数）。

### 6.18 Gemini 第五轮复审后的第一梯队加固：分布式 epoch 围栏 / 背压 / Token 鉴权 / Worker 超时（2026-12-27 追加）

**背景**：Gemini 第五轮复审验收 `abb25ef` 仍为 P0=0 / P1=0，可作独立旁路合入；新记录 `stateEpoch` 在 `handoff()/restore()` 的首个 `await` 前未递增导致并发快照可拍到撕裂态（P2），并给出第一梯队加固计划 P1-1~P1-4；本批全部实施并补 16 例回归（`src/__tests__/engine-hardening.test.ts`）。

| 项 | 问题 | 修法 | 落点 |
|---|---|---|---|
| P1-1 分布式 epoch 围栏 + `resetShard` | `ShardedCluster` 的 `fromEpoch/toEpoch` 写死 0，`resetShard` 在分布式后端缺失；旧世代在途消息可能被新世界误收编；Sequencer 无重置入口 | `shard-core`：`info/step/exportEntity/loadState` 返回 `epoch`，`step` 按当前 epoch 过滤 inbox，新增 `resetShard` op（`epoch=old+1`，给 state 续跑否则原/新 seed 重开且保持 idBase，`build` 支持 seed 覆盖）；`ShardedCluster`：`shardEpochs`/`_droppedStale` 字段、`initHashes` 读 epoch、`epochOf(id)`/`droppedStaleCount`、phase 0 / outbox / `handoff()` 用真实 epoch 盖章、tick phase 1 与 `stepReply` 更新并过滤过期消息、`restore` 记录 epoch、新增 `resetShard(id,{seed?,state?})`（健康/存在校验、stateEpoch++ 前后各一次、旧 pending 清空计入 droppedStale、失败置 `_fault`）；`Sequencer.resetShard` 走串行队列并在成功后向在线客户端重推快照 | `src/server/shard-core.ts`、`src/server/shard-cluster.ts`、`src/server/sequencer.ts` |
| P1-2 慢客户端背压与上限 | 单连接发送缓冲无限堆积会拖住权威广播循环；WS 超大消息/高频突发命令可打爆内存或饿死 tick；TCP 写缓冲与回复缓冲缺上限 | `SequencerOptions` 增 `maxPayloadBytes`（默认 256KiB，传给 `WebSocketServer`）、`maxClientBufferedBytes`（默认 4MiB）、`maxPendingCmdsPerClient`（默认 64）；抽 `sendToClient` 检查 `ws.bufferedAmount` 超限移除并 `close(1008,'slow client')`（超 2 倍 `terminate()`）、`ws.send` 包 try/catch；step/restore/resetShard/sendSnapshot/reply 全走它；`onClientMessage` 用 `WeakMap` 记每连接在途排队命令数，超限直接回 `ack:false '命令队列过载'`；`shard-server.writeReply` 检查 `socket.writableLength`（默认 64MB，可配 `maxWriteBytes`）超限 destroy；`RpcShardClient` 回复缓冲上限可配（`maxReplyBufChars`） | `src/server/sequencer.ts`、`src/server/shard-server.ts`、`src/server/remote-cluster.ts` |
| P1-3 WS + Shard TCP 共享 Token 鉴权 + 跨机 fail-closed | WS 与 shard TCP 无鉴权；非回环地址无 Token 明文监听/连接会裸奔 | `SequencerOptions` 增 `authToken?`/`host?`/`allowInsecureRemote?`；握手校验 `Authorization: Bearer` 优先、回退 `?token=`（`timingSafeEqualStr`），失败 `close(1008,'unauthorized')` 不发快照；`SequencerClientOptions` 增 `token?` 放请求头；`Sequencer.start` 非回环无 Token 且未显式 `allowInsecureRemote` 直接拒绝；`shard-server` 读 `SHARD_AUTH_TOKEN` 环境变量（不走 argv JSON），启用后首条消息必须 `auth` 且 `timingSafeEqualStr` 通过，未鉴权 op 拒绝，非回环无 Token 启动拒绝；`RpcShardClient` 建连后先完成 `auth` 往返才 resolve，断线重连自动重鉴权；`RemoteClusterOptions`/`spawnShardProcess(es)` 增 `authToken`（经 env 传子进程）与 `allowInsecureRemote`；`Sequencer(remoteShards)` 透传同一 Token | `src/server/sequencer.ts`、`src/server/shard-server.ts`、`src/server/remote-cluster.ts`、`src/server/shard-process.ts` |
| P1-4 WorkerCluster RPC 超时 + abb25ef 遗留两行 | worker 线程内任务卡死不返回时 `call()` 永久挂起；`handoff()/restore()` 的 `stateEpoch` 在首个 await 前未递增，并发 snapshot 可拍到撕裂态 | `ShardWorker` 每个 rid 挂 `timeoutMs` timer：超时置 `dead`、reject ready 与全部 waiters、`terminate()`；settle/close/exit 清 timer；`WorkerClusterOptions` 增 `timeoutMs?`（默认 10000）；`ShardedCluster.handoff()`/`restore()` 在参数/完整性校验通过后、首个 await 前各补一次 `stateEpoch++`（结束后仍递增） | `src/server/cluster-worker.ts`、`src/server/shard-cluster.ts` |

**新增测试**：`src/__tests__/engine-hardening.test.ts` 16 例：
1. `WorkerCluster.resetShard` 世代 +1 / pending 作废计数 / 指纹与进程内 `Cluster` 逐位一致 / 新消息盖 `toEpoch=1` 章；
2. `ShardedCluster.tick` 投递时过期 `toEpoch` 消息丢弃并计入 `droppedStaleCount`；
3. `Sequencer.resetShard` 经串行队列执行、向在线客户端重推快照、副本继续逐帧对账；
4. 同 tick 并发 `handoff` 使进行中的 `snapshot()` 作废；
5. 同 tick 并发 `restore` 使进行中的 `snapshot()` 作废；
6. `SequencerClient.close()` 立即拒绝在途 `send` ack（不等超时）；
7. `ws.send` 同步抛错立刻 reject 并清空 `acks`，后续命令仍可用；
8. 慢客户端（发送缓冲超上限）被 `close(1008,'slow client')` + `terminate()` 踢掉，其他客户端照常收帧对账；
9. WS 单条消息超过 `maxPayloadBytes` 连接被拒，服务器仍健康；
10. 单连接高频突发命令超过 `maxPendingCmdsPerClient`：超出部分返回 `ack:false '命令队列过载'`（2 接受 / 4 拒绝）；
11. `shard-server.writeReply` 写缓冲超限 destroy + `RpcShardClient` 回复缓冲小阈值丢弃连接；
12. `Sequencer` Token：无/错 token 1008 拒且无快照；Bearer 与 `?token=` 正确通过；
13. `Sequencer(remoteShards)` + `shard-server` 共享 Token：未鉴权/错 token 被拒；杀进程重启同端口后 `restore` 自动重连重鉴权并恢复，客户端快照追平继续对账；
14. 非回环地址无 Token fail-closed：`Sequencer` / `RemoteCluster` / `shard-server` 启动都拒绝；
15. `WorkerCluster` RPC 超时快速拒绝并隔离；
16. `Sequencer.restore` 覆盖 `workerShards` 后端：故障恢复后重推快照、副本继续对账。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **82 files / 770 passed**（纯引擎分支 `rewrite/v4-core`，基线 81/754 + 本批新增 16 例）。

### 6.19 Gemini 第六轮复审 + P1 并发鉴权竞态修复（2026-12-27 追加）

**第六轮结论**：Gemini 基于导入的 `rewrite/v4-core`（含 `e2eb511`）逐文件复核：P1-1~P1-4 与 `abb25ef` 遗留两行均实质闭环，**P0 = 0**，可作独立旁路底座合入（不替换 main）；新抓 **1 个 P1**（`RpcShardClient.ensureSocket()` 在 auth 往返完成前置 `connected = true`，并发 `ensureSocket()/call()` 会提前放行并发出未鉴权请求，仅在启用 authToken 的 TCP 建连/重连窗口触发）与 8 个非阻断 P2。

| 项 | 修法 | 落点 |
|---|---|---|
| P1 `RpcShardClient` auth 竞态 | `connected = true` 移入 `finishConnect()`（仅在 auth 成功后置位）；auth 在途时并发 `ensureSocket()` 走 `this.connecting` 等待同一 Promise，不会绕过 | `src/server/remote-cluster.ts` |
| P2 子进程隐式继承 `SHARD_AUTH_TOKEN` | `spawnShardProcess` 未传 `authToken` 时显式 `delete env.SHARD_AUTH_TOKEN`，避免父进程环境变量导致服务端开鉴权而客户端未带 | `src/server/shard-process.ts` |
| P2 `SequencerClient.connect` 丢 close code / 超时泄漏 socket | 记录对端 WS close code/reason（暴露 `closeCode`），1008 拒绝时报「连接被拒绝（1008：…）」；等快照超时/错误主动 `ws.terminate()` 关闭底层连接 | `src/server/sequencer.ts` |
| P2 断连后排队命令仍提交 | `onClientMessage` 的 enqueue 任务开头检查 `ws.readyState !== WebSocket.OPEN` 直接返回（不会把幽灵命令写进权威状态） | `src/server/sequencer.ts` |
| P2 `shard-core` 第二道围栏丢弃数未回传 | `step` 返回 `droppedStale`；`ShardedCluster` 汇总进 `droppedStaleCount`；协议文档同步 | `src/server/shard-core.ts`、`src/server/shard-cluster.ts` |

**新增补测**（`engine-hardening.test.ts` 16 → 20 例）：① auth 往返期间并发 `call()/ensureSocket()` 必须等待鉴权完成；② `RemoteCluster + shard-server resetShard` 端到端；③ `shard-core step` 过期 `toEpoch` 直测 + `droppedStale` 回传；④ `SequencerClient.connect` 等快照超时主动清理连接（另将错 token 断言收紧为 1008 拒绝文案）。

**仍未处理（第二梯队，P2 非阻断）**：`WorkerCluster` 启动 ready 超时与 `SequencerOptions.timeoutMs` 透传、`shard-server` 鉴权失败不断开/未鉴权前 64MB 行缓冲、`isLoopbackHost` 三处复用统一、热路径 `stateHash`/JSON 深拷贝性能（structuredClone/脏标记）、`commandLog` 压缩/定期 checkpoint、TLS/mTLS。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **82 files / 774 passed**（纯引擎分支，新增 4 例）。

### 6.20 第二梯队 P2 收口：启动超时 / 鉴权断开与缓冲 / loopback 统一 / 流式哈希（2026-12-27 追加）

| 项 | 修法 | 落点 |
|---|---|---|
| `WorkerCluster` 启动 ready 超时 | 新增独立 `readyTimeoutMs`（缺省 10000，与 RPC `timeoutMs` 分开，避免 RPC 设很短时误杀正常启动）；超时置 dead、reject ready/全部等待者并 terminate worker。`SequencerOptions.timeoutMs` 透传给 Worker/Remote 作为 RPC 超时，`SequencerOptions.readyTimeoutMs` 透传给 WorkerCluster 作为启动超时 | `src/server/cluster-worker.ts`、`src/server/sequencer.ts` |
| `spawnShardProcess` 启动无超时 | 等子进程 stdout `ready` 增加 `timeoutMs`（缺省 10000）；超时 reject 并 SIGKILL 子进程；`spawnShardProcesses` 透传同一 `timeoutMs` 给子进程与 RemoteCluster | `src/server/shard-process.ts` |
| `shard-server` 鉴权失败不断开 | 错 Token / 未鉴权请求回 `{ok:false,error}` 后 `socket.end()` 主动断开，匿名连接不能继续试探 | `src/server/shard-server.ts` |
| 未鉴权前 64MB 行缓冲上限 | 导出 `MAX_UNAUTH_INPUT_CHARS = 64 KiB`；鉴权完成前无换行输入超过 64KiB 直接 `destroy`，鉴权通过后才放宽到 64MiB | `src/server/shard-server.ts` |
| `isLoopbackHost` 三处不统一 | 统一移到 `auth.ts` 导出（trim + 小写 + 兼容 `[::1]`）；`shard-server` 再导出保持旧 import 兼容，`sequencer.ts` / `remote-cluster.ts` 全部复用同一实现 | `src/server/auth.ts`、`shard-server.ts`、`remote-cluster.ts`、`sequencer.ts` |
| 热路径 `stateHash` 分配开销 | `engine/hash.ts` 新增流式 `CanonicalHasher`：遍历对象时直接逐字符喂双路 FNV，不再先拼整棵规范 JSON 大字符串；字符串加无转义快速路径；指纹与旧 `stableStringify → hash` 实现**逐位一致**（`engine-hash-equiv.test.ts` 用旧实现参照组对拍，含转义/emoji/稀疏数组/undefined 字段/特殊数值/真实 Kernel 状态）。`Sequencer.step()` 复用一次 `hashes()` 结果算 `hashValue(hashes)`，不再额外调 `authority.stateHash()` 把进程内 Cluster 的全部 shard 再哈希一遍 | `src/engine/hash.ts`、`src/server/sequencer.ts` |
| JSON 深拷贝是否换 `structuredClone` | 实测本机 Node 22 对完整 state：`JSON.parse(JSON.stringify(state))` ≈ 1.0ms/次，`structuredClone(state)` ≈ 1.1–1.9ms/次（更慢）；且 snapshot 的 JSON 往返本身用于验证 state 纯 JSON。结论：**保留 JSON 往返，不换 structuredClone**，此条按实测结案 | — |

**新增补测**：`engine-hardening.test.ts` 20 → 24 例（WorkerCluster 启动超时 + Sequencer readyTimeoutMs 透传；`spawnShardProcess` 启动超时 + 子进程被杀；shard-server 错 Token/未鉴权断开 + 未鉴权 64KiB 大包断开；`isLoopbackHost` 统一入口）；新增 `engine-hash-equiv.test.ts` 2 例（流式哈希 vs 旧实现逐位等价）；新增测试辅助 `helpers/hang-modules.ts`（顶层挂起模拟启动卡死）。

**仍未处理（第二梯队剩余）**：`commandLog` 压缩/定期 checkpoint、TLS/mTLS（WS + Shard TCP，公网部署前必须）、可观测性收口（指标/日志）。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **83 files / 780 passed**（纯引擎分支）。

### 6.21 Gemini 第七轮复审 + 5 个 P2 收口（2026-12-27 追加）

**第七轮结论**：Gemini 对 `18f928c` 逐项复核，7 项改动（ready 超时分离、子进程启动超时、shard-server 鉴权断开/64KiB 未鉴权缓冲、loopback 统一、流式哈希逐位等价、`Sequencer.step` 复用 hashes、保留 JSON 往返）全部实质闭环，并用独立 Node 脚本对 `CanonicalHasher` 26 组边界用例逐位对拍 26/26 一致；**P0 = 0、P1 = 0，18f928c 仍可作独立旁路底座合入**。新抓 5 个非阻断 P2，本轮顺手全部收口：

| P2 | 修法 | 落点 |
|---|---|---|
| `spawnShardProcesses` 把同一个 `timeoutMs` 用于子进程启动与 RPC 超时 | `SpawnShardProcessesOptions` 新增 `readyTimeoutMs`（缺省 10000）专管子进程报 ready，`timeoutMs` 只给 `RemoteCluster` RPC；`SpawnShardProcessOptions` 新增 `readyTimeoutMs`（`timeoutMs` 保留为旧调用回退别名） | `src/server/shard-process.ts` |
| `shard-server` 未鉴权时非法 JSON 静默忽略 | JSON 解析失败且 `authToken && !authed.has(socket)` → 回 `{ok:false,error:'非法请求'}` 并断开；已鉴权/无 Token 仍保持静默忽略 | `src/server/shard-server.ts` |
| 未鉴权连接空闲超时 & 拒绝后强关兜底 | `ShardServerConfig.authTimeoutMs`（缺省 5000，可配、可经 `spawnShardProcess(es)` 透传）：连上未通过鉴权到点 `destroy()`；`rejectAndClose` 在 `socket.end()` 后挂 1s 兜底定时器强制销毁（定时器均 `unref`，不拖进程退出） | `src/server/shard-server.ts`、`shard-process.ts` |
| `isLoopbackHost` 剥括号正则过宽（`[127.0.0.1` / `::1]` 也放行） | 改为仅当首尾成对 `[` `]` 时剥一次，单边括号按非回环处理 | `src/server/auth.ts` |
| 自定义 `SequencerAuthority.stateHash()` 契约未写明 | 接口注释明确 `stateHash()` 必须等价于 `hashValue(hashes())`，`Sequencer.step` 复用 `hashes()` 不再单独调用 | `src/server/sequencer.ts` |

**新增补测**：`engine-hardening.test.ts` 24 → 25 例（新增 `spawnShardProcesses` readyTimeoutMs 独立于 RPC timeoutMs 断言并入启动超时用例；shard-server 未鉴权非法 JSON 断开；未鉴权空闲 `authTimeoutMs` 断开；单边括号 loopback 判否）。

**仍未处理（剩余项，按 Gemini 优先级）**：① `commandLog` 压缩 / 定期 checkpoint（长会话线性膨胀，P1 优先级）；② 可观测性 `stats()`（单 tick 耗时、各 shard RTT、droppedStaleCount、commandLog.length、在途 pending、慢客户端踢出计数、最近 fault/lastError）；③ TLS/mTLS（shard-server / remote-cluster 可选 `tls` 包装，WS 侧建议反向代理终结）。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **83 files / 781 passed**（纯引擎分支）。

### 6.22 Gemini 第八轮复验 + 修其抓出的 shard-server 非对象 JSON P1 与 3 个 P2（2026-12-27 追加）

**第八轮结论**：Gemini 对 `4b2c995` 复核 5 项 P2 全部闭环，未新引入 P0/P1，确认 `4b2c995` 仍可作为独立旁路底座合入；但顺手抓出 1 个邻近存量 P1 与 3 个 P2，本轮全部收口：

| 项 | 问题 | 修法 | 落点 |
|---|---|---|---|
| **P1** `handleLine` 对非对象 JSON 二次抛错 | 客户端发 `null\n`：`JSON.parse` 不抛错，随后 `msg.op` 抛 TypeError，进外层 catch 读 `msg.rid` 又抛 TypeError；调用方是 `void handleLine(...)` → unhandledRejection，Node 默认策略可打崩整个 shard 进程 | 解析后立刻校验 `!parsed \|\| typeof parsed !== 'object' \|\| Array.isArray(parsed)`：未鉴权走 `rejectAndClose`，已鉴权/无 Token 回 `{ok:false,error:'非法请求'}` 后返回；`msg` 收敛为已校验对象 | `src/server/shard-server.ts` |
| P2 同一 TCP 包多行在拒绝后仍继续分发 | 首行非法触发 `socket.end()` 后 while 仍同步处理后面的行（可能继续执行 auth） | 新增 `rejectedSockets` WeakSet：`rejectAndClose` 同步标记；`data` 入口与 while 条件检查，拒绝后清空 buf 不再分发后续行 | `src/server/shard-server.ts` |
| P2 定时器短连接高频探测堆积 | 未鉴权空闲定时器与拒绝后 1s 强关定时器只在触发后消失，连接提前关闭时未清理 | `authTimers` WeakMap：鉴权成功或 `close` 时 `clearTimeout`；`rejectAndClose` 的强关 timer 挂 `socket.once('close', clearTimeout)` | `src/server/shard-server.ts` |
| P2 `readyTimeoutMs` 未校验正数 | 传 0 / 负数会立刻超时杀子进程（与 `authTimeoutMs` 归一化策略不一致）；`maxWriteBytes`/`authTimeoutMs` 也未防 `Infinity` | `spawnShardProcess` 用 `Number.isFinite(x) && x > 0 ? x : 10000`；shard-server 的 `maxWriteBytes`/`authTimeoutMs` 同样加 `Number.isFinite` 校验 | `src/server/shard-process.ts`、`shard-server.ts` |

**新增补测**：`engine-hardening.test.ts` 25 例（原用例追加 `null` 非对象 JSON 断开、同包多行拒后不再处理 auth、拒绝后正常 Token 客户端仍能连上调 `info` 证明进程未被崩掉）。

**Gemini 第九轮复验**：因附件压缩包只返文件清单，改贴 `5a32e2a` 完整 diff 复核（会话 `https://gemini.google.com/app/d2e288f5b65152c5`）：5 项（P1 非对象 JSON、同包多行拒后不分发、定时器清理、超时/上限正数有限校验、新增断言）**全部闭环**，新引入 P0/P1=0，**5a32e2a 仍可作独立旁路底座合入**。仅提 1 个极低概率 P2：`rejectAndClose` 若被重复调用会重复挂强关 timer/close 监听，建议开头幂等返回。已在 `rejectAndClose` 首行加 `if (rejectedSockets.has(socket)) return;` 防卫（未再复审，属提前返回一行）。

**仍未处理（剩余项）**：`commandLog` 压缩 / 定期 checkpoint；可观测性 `stats()`；TLS/mTLS。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **83 files / 781 passed**（纯引擎分支）。

### 6.23 commandLog 压缩 / 定期 checkpoint（2026-12-27 追加，Gemini 剩余 P1 项）

**问题**：Sequencer / Cluster / ShardedCluster 的 `commandLog` 原先 append-only，长会话线性膨胀；每次重连快照都带整份历史命令，内存与网络都随运行时长无限增长。快照本身已含各 shard 完整 `KernelState`，旧命令对续跑并非必需。

**实现**：
- `ClusterSnapshot` 新增可选字段 `baseTick`（`commandLog` 只保留 `tick >= baseTick`，缺省 0 未压缩）与 `nextHandoffSeq`（日志截断后 handoff 保留 seq 仍单调，不因重扫日志回退）。
- `Cluster` 与 `ShardedCluster`（WorkerCluster / RemoteCluster 共用）新增 `compactCommandLog(keepLastTicks)`：只保留 `tick >= currentTick - keepLastTicks` 的命令（`keepLastTicks=0` 仅留当前 tick 的 tail，例如尚未广播的 handoff），返回 `{ removed, baseTick }`；`stateHash`/`hashes` 不含日志，压缩前后指纹不变；`fromSnapshot` / `restore` 读回 `baseTick` / `nextHandoffSeq`，截断后继续 handoff 序号接续。
- `SequencerOptions.commandLogKeepTicks`（非负整数，缺省不启用）：每个 `step()` 广播完本帧 commands 后自动压缩；`Sequencer.compactCommandLog(keepLastTicks?)` 支持手动压缩；截断后同步 `broadcastCursor -= removed`，下一帧不重发旧命令、不漏发新命令。
- `Sequencer.snapshot()` 返回带 `nextSeq` 的 `SequencerSnapshot`（在线快照消息也携带）；`Sequencer.restore(snap)` 优先用快照 `nextSeq` 保持命令 seq 单调（即使日志已被压空），旧快照无 `nextSeq` 时仍维持原有「按日志最大 seq + 1 回退」语义。
- 导出 `HANDOFF_SEQ_BASE` 供 Cluster 与 ShardedCluster 共用，避免两处魔数漂移。

**注意**：压缩前 `appliedCommands()` 是从 seed 起可重放的完整历史；压缩后只能从快照续跑（`snapshot.baseTick` 标明日志起点），快照内 state/pending 仍完整。默认不自动压缩，保持既有完整历史语义；需要长会话控内存时配 `commandLogKeepTicks`。

**新增补测**：`engine-commandlog-compact.test.ts` 4 例（Cluster 截断/baseTick/hash 不变/handoff 序号与快照往返；WorkerCluster 与 Cluster 压缩后快照逐字段一致、restore 后 handoff 序号一致；Sequencer 自动压缩 keep=0 下广播游标、迟到客户端对账、checkpoint restore 保 nextSeq；手动压缩与非法参数报错）。

**剩余（Gemini 建议项）**：可观测性 `stats()`；TLS/mTLS。

**验证**：`npx tsc --noEmit` 0 错；`npx vitest run` → **84 files / 785 passed**（纯引擎分支）。

**Gemini 第十轮复核**：贴 `56e76eb` 完整 diff 审阅（会话 `https://gemini.google.com/app/d2e288f5b65152c5`）：5 个关注点全部成立，**未引入 P0/P1，仍可作为独立旁路底座合入**；提 2 个低风险 P2，已顺手收口：
1) `ShardedCluster.compactCommandLog` 在发生移除或 `baseTick` 前进时递增 `stateEpoch++`，使并发中的 `snapshot()` 触发既有的作废语义（避免旧 shards 配新截断日志）。
2) 补第 5 例测试：Sequencer `commandLogKeepTicks=0` 下，当前 tick 未广播的 `$handoff` tail 在 `compactCommandLog(0)` 后仍保留，下一帧照常广播且客户端逐位对账一致，广播后才被自动压缩掉。

**验证（第十轮后）**：`npx tsc --noEmit` 0 错；`npx vitest run` → **84 files / 786 passed**。
