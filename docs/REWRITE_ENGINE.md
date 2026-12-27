# 重构 · 统一逻辑引擎 v4（branch `rewrite/v4-core`）

> 2026-12-27 · 新增 `src/engine/**` + `src/gameplays/card-draw/**` + 2 个测试文件 + 本 doc；旧 `src/sim` / `src/mods` / `src/client` 一个字节没动。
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
| `src/engine/state.ts` | 82 | 纯数据 state 类型 + `createKernelState`（含 seed/tick/inbox/outbox/outSeq） |
| `src/engine/kernel.ts` | 406 | `Kernel`（state/entities/systems/commands/rng/rand/messages/modules/api/slices）+ `statelessRand` |
| `src/engine/cluster.ts` | 206 | `Cluster`（多 shard harness：消息路由 / 命令定序 / 快照）+ `deriveShardSeed` |
| `src/engine/index.ts` | 18 | 公开面 |
| `src/gameplays/card-draw/index.ts` | 328 | 抽卡玩法（只做抽卡） |
| `src/__tests__/engine-core.test.ts` | 178 | 9 用例：模块拓扑 / 系统 after / 命令 / 实体 / slice / 确定性+快照 / 边界 |
| `src/__tests__/card-draw.test.ts` | 271 | 12 用例：权重公式 / 承诺到期 / 熟练度衰减 / `_stun` / 轮盘分布 / 确定性 / action dt / beforeCommit 预留 / 抽卡闸 / forceCard+unenroll / 多 Kernel 隔离 |
| `src/__tests__/engine-cluster.test.ts` | 300 | 11 用例：无状态 rand（顺序无关/流/分布/快照）/ 消息 T+1 投递与 (from,seq) 排序 / 无 handler 忽略 / 重复与未知目标抛错 / shard 顺序无关 / 命令全序+广播+日志 / 快照续跑 |

验证（2026-12-27 追加分布式改造后重跑）：

- `npx vitest run src/__tests__/engine-cluster.test.ts src/__tests__/engine-core.test.ts src/__tests__/card-draw.test.ts` → 3 files / 32 passed
- `npx tsc --noEmit` → 0 错
- `npx vitest run` → 70 files / 688 passed（旧 656 + 新 32，旧用例零改动）

## 5. 下一步（建议顺序）

1. ✅ 本 branch：Kernel + card-draw 只做抽卡；✅ 分布式 + 多核协同底座（§6：无状态 rand + 跨 shard 消息 + Cluster harness）
2. 迁移第一批：pawn 模块（实体 + 移动/寻路/冷却 system，接走旧 `stepPawn` 的杂项）→ needs → gathering → building → cooking → …
3. RimWorld 外挂层逐模块定去留（anatomy-health / genetics-skills / triad-specialization / culinary-dishes / power-fog-engine / rooms-power-fog / mmo-* / npc-bases / multiplayer-raid / rimworld-work / rimworld-ecology-butcher / corpse-youtube-play / social-trade-weathering / hpa-infinite / architect-defs）：留下的按 `GameplayModule` 写，不许再回头改 Kernel。
4. 行为验收：旧 `golden.test.ts` 的指纹 + `survival-loop.test.ts` 当黑盒基线，新引擎在同样 seed 上跑等价 transcript 后再换血。
5. 客户端最后接（读 `k.state`；操作走 `k.command`）。
6. 最后删旧 `src/sim` / `src/mods`。

## 6. 分布式 + 多核协同（2026-12-27 追加）

> 用户：「逻辑引擎怎么做，要满足分布式+多核协同的。」
> 已落地：无状态随机 `k.rand` / `k.randStream` / `statelessRand`、跨 shard 消息 `k.send` / `k.onMessage`、`state.seed/tick/inbox/outbox/outSeq`、`src/engine/cluster.ts` 的 `Cluster`（进程内多 shard harness）+ `engine-cluster.test.ts` 11 用例。旧 `src/sim` 仍然零改动。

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

### 6.3 真正上多核 / 上多机的落点（未实现，接口已就位）

| 步骤 | 做法 | 为什么现在的口子够用 |
|---|---|---|
| **shard runner = worker** | 每个 shard 的 `Kernel` 搬进一个 `worker_threads.Worker`（或浏览器 `Web Worker`）；主线程/协调者只做「收集命令 → 广播 → 收 outbox → 路由 → 发回各 worker」 | `Kernel` 的全部持久态 = JSON `KernelState`；shard 之间只有消息，没有共享引用。只要把 `Cluster.tick` 的第 3 步「同步循环」换成「postMessage + `Promise.all` 等全部 shard 回报」，语义与进程内版本逐位一致 |
| **真分布式（多机）** | 一个 **Sequencer**（服务端/leader）负责定序：收客户端命令赋予 `(tick, seq)` 写进命令日志并广播；负责消息路由（或让 shard 点对点发，Sequencer 只定序）；每 N tick 对一次 `stateHash` | 命令日志是唯一权威输入；同 seed + 同日志 ⇒ 同终态。`Cluster.tick` 的 1/2/4 步本来就是「纯定序 + 纯路由」，不碰玩法 |
| **shard 搬家（负载均衡）** | 停 shard → `snapshot` → 另一台机器 `Kernel.create({state, modules})` → 带 **epoch**（旧 epoch 的消息/命令一律丢弃）→ 继续 | snapshot 自带 `inbox/outbox/outSeq`；`(from, seq)` 序列号可做去重幂等 |
| **副本 / 容灾** | 跟随者跑同一串命令日志，比对 `stateHash`（每 N tick）；落后了用 `snapshot + replay` 追 | 确定性三件套（无状态 rand、tick 时钟、命令日志）保证副本能逐位复现 |
| **实体跨 shard 迁移** | 导出实体 + 它的 slice 切片，打包成 `handoff` 消息发目标 shard；期间源 shard 把该实体标 `frozen` | 实体 id 全局由 `nextId` 分配会有冲突 → 迁移时 id 改为 `spawn` 时带 shard 前缀的字段，或由 Sequencer 发号（待做） |

### 6.4 shard 内的多核：按实体并行（热区在同一个 shard 时）

「殖民地全员都挤在一个 chunk 里」是最常见的热点——shard 分片切不开它。这一层设计定下来，但**本轮未实现**（`parallelFor` 还没写）：

1. **只读快照**：本 tick 的读集是上一 tick 结束的 state；各 worker 拿到同一份只读拷贝（或由 `SystemDef.access: { reads, writes }` 声明后引擎只拷需要的切片）。
2. **随机只走 `k.rand(domain, eid, …)`**：按实体身份取数 → 实体在哪个核算、按什么顺序算都不改值。
3. **按实体 id 排序合并 patch**：worker 只产出 patch（`{eid, fields, events}`），主线程按 eid 升序逐条应用；写冲突由 `SystemDef` 的写声明在装配期就暴露（两个并行系统抢写同一实体 → 报错，退回串行）。
4. 适合这层的是纯 per-entity 系统（needs 衰减、冷却递减、外观/特质计算）；有跨实体交互的（寻路、战斗选目标）留串行或下一阶段再做。

### 6.5 反模式（写玩法模块时别踩）

- 并行系统里调 `k.rng()`（有游标，依赖调用顺序）→ 用 `k.rand(domain, key)` / `k.randStream`。
- 并行系统里写别的实体 / 读全局可变表（`pawnMap`、`cards.ts` 那种模块级 scratch）→ 只读快照 + 输出 patch。
- 用 `Date.now()` / `Math.random()` / `performance.now()` → 时间只用 `k.state.time`、`k.state.tick`。
- 用跨 shard 消息做「同 tick 内请求-响应」（等到下一 tick 才回）→ 回合同步要写成两阶段：T 发请求、T+1 收请求回响应、T+2 收响应；或把两个 shard 合成一个。
- 依赖 shard 在数组里的下标做种子 → 用 `deriveShardSeed(seed, id)`。

### 6.6 待做清单（按顺序）

1. `worker_threads` / Web Worker 版的 shard runner（把 `Cluster.tick` 第 3 步并行化，加 `Promise.all` barrier；in-process 版保留为单测基线，两者结果须逐位一致）。
2. `stateHash`（对 `KernelState` 规范化 JSON 做 64 位 hash）+ 第 N tick 对账脚本。
3. 网络 Sequencer 原型（WebSocket）：命令广播、`(tick, seq)` 分配、掉线玩家用 `snapshot + replay` 重连。
4. 实体 `handoff` 消息 + epoch 围栏（配合 chunk 聚合的分片策略）。
5. `parallelFor` + `SystemDef.access` 声明式并行调度（值先只给 `needs` 这类纯 per-entity 系统）。