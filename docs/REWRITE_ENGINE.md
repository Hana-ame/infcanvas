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
| state | `k.state` / `k.snapshot()` / `Kernel.fromSnapshot(snap, modules)` | 纯 JSON：`time / rng / nextId / entities / log / slices`；snapshot 就是存档，JSON 往返顺带证明无可序列化问题 |
| entities | `k.spawn(kind, fields)` / `k.despawn(id)` / `k.entity(id)` / `k.entities(kind?)` | 引擎只认 `id / kind`（fields 不能覆盖）；数组保序 = 生成序；id 单调不复用 |
| systems | `k.addSystem({ id, after?, update })` | **唯一执行面**：`tick(dt)` = `time += dt` → 按 after 拓扑序（Kahn，注册序破同层 → 稳定）跑全部 `update`。首次 tick 才解析（可跨模块按 id 引用）；引用不存在 / 自引用 / 成环 → 响亮抛错 |
| commands | `k.onCommand(type, h)` / `k.command(type, args)` | 玩家 / 系统输入唯一入口；未知命令抛错 |
| rng | `k.rng()` | mulberry32，内态直接读写 `state.rng`（不再闭包 + 手写 getState/setState） |
| modules | `GameplayModule { id, requires?, setup(k) }` | Kahn 拓扑装配（缺依赖 / 重复 / 成环抛错）；同层保持输入顺序 |
| api | `k.provide(id, api)` / `k.api<T>(id)` | 模块间唯一共享面 |
| slices | `k.slice<T>(key, init)` | 模块自己的持久状态岛（住在 `state.slices`，随 snapshot 走） |

「统一」三条硬纪律（`src/__tests__/engine-core.test.ts` 钉住）：

1. **tick 里没有硬编码玩法**——旧 `Sim.step` 的 `tickPawnBookkeeping` / `tickWorldHooks` 在新引擎里没有位置，必须各自是 system。
2. **引擎不 import 玩法**：`src/engine/**` 只许 `./`；玩法只许 `../../engine`（测试扫源码钉边界）。
3. **同 state + 同 (tick dt / command) ⇒ 同历史**：随机只许走 `k.rng()`；时间只许走 `k.state.time`。有「同 seed 同历史」与「JSON 快照往返 ≡ 不间断运行」两条测试。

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
| `src/engine/state.ts` | 51 | 纯数据 state 类型 + `createKernelState` |
| `src/engine/kernel.ts` | 290 | `Kernel`（state/entities/systems/commands/rng/modules/api/slices） |
| `src/engine/index.ts` | 8 | 公开面 |
| `src/gameplays/card-draw/index.ts` | 328 | 抽卡玩法（只做抽卡） |
| `src/__tests__/engine-core.test.ts` | 178 | 9 用例：模块拓扑 / 系统 after / 命令 / 实体 / slice / 确定性+快照 / 边界 |
| `src/__tests__/card-draw.test.ts` | 271 | 12 用例：权重公式 / 承诺到期 / 熟练度衰减 / `_stun` / 轮盘分布 / 确定性 / action dt / beforeCommit 预留 / 抽卡闸 / forceCard+unenroll / 多 Kernel 隔离 |

验证：

- `npx vitest run src/__tests__/engine-core.test.ts src/__tests__/card-draw.test.ts` → 2 files / 21 passed
- `npx tsc --noEmit` → 0 错
- `npx vitest run` → 69 files / 677 passed（旧 656 + 新 21，旧用例零改动）

## 5. 下一步（建议顺序）

1. ✅ 本 branch：Kernel + card-draw 只做抽卡
2. 迁移第一批：pawn 模块（实体 + 移动/寻路/冷却 system，接走旧 `stepPawn` 的杂项）→ needs → gathering → building → cooking → …
3. RimWorld 外挂层逐模块定去留（anatomy-health / genetics-skills / triad-specialization / culinary-dishes / power-fog-engine / rooms-power-fog / mmo-* / npc-bases / multiplayer-raid / rimworld-work / rimworld-ecology-butcher / corpse-youtube-play / social-trade-weathering / hpa-infinite / architect-defs）：留下的按 `GameplayModule` 写，不许再回头改 Kernel。
4. 行为验收：旧 `golden.test.ts` 的指纹 + `survival-loop.test.ts` 当黑盒基线，新引擎在同样 seed 上跑等价 transcript 后再换血。
5. 客户端最后接（读 `k.state`；操作走 `k.command`）。
6. 最后删旧 `src/sim` / `src/mods`。