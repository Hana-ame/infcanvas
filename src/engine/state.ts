/**
 * engine/state.ts —— 统一逻辑引擎的「状态」：可 JSON 序列化的纯数据。
 *
 * 纪律（由 kernel 的 snapshot/restore 往返测试与边界测试共同看住）：
 *  - state 里只放数据：没有函数、没有 Map/Set、没有类实例。
 *    所以「JSON.stringify(state)」就是存档；Kernel.fromSnapshot 就是读档续跑。
 *  - 每个玩法模块的持久状态放自己的 slice（k.slice<T>('模块名', init)），
 *    不许放在模块闭包里 —— 闭包里的运行态无法随档（旧代码 scratch/闭包混用的教训）。
 *  - 实体 = { id, kind, ...玩法字段 }：引擎只约定 id / kind，其余字段由玩法模块自己定义、
 *    自己解释。引擎不认识「鼠」「建筑」「敌人」。
 */

export interface Entity {
  /** 引擎分配的单调递增 id（删除后不复用） */
  id: number;
  /** 实体种类（'pawn' / 'tree' / 'building' …）；玩法模块自己约定词汇 */
  kind: string;
  /** 玩法字段：引擎不解释 */
  [field: string]: unknown;
}

export interface LogEvent {
  time: number;
  text: string;
}

/** 跨 shard 消息（inbox 条目）：from = 源 shard id；seq = 源 shard 的发送序号（Cluster 按 (from, seq) 排序投递） */
export interface InMessage {
  from: string;
  /** 发送方发这条消息时的状态世代（state.epoch） */
  fromEpoch: number;
  /** 目标 shard 的世代（路由时盖章）：目标被 reset（epoch 变了）后，带旧 toEpoch 的消息在投递时被丢弃（epoch 围栏） */
  toEpoch: number;
  kind: string;
  data: unknown;
  seq: number;
}

/** 跨 shard 消息（outbox 条目）：to = 目标 shard id；seq = 本 shard 的发送序号（state.outSeq 递增） */
export interface OutMessage {
  to: string;
  kind: string;
  data: unknown;
  seq: number;
}

/** 实体 id 段长：Cluster 里 shard 按 rank 分到 [1 + rank×ID_STRIDE, ...) 互不相交的 id 段 → 实体 id 全局唯一（handoff 不撞号） */
export const ID_STRIDE = 1_000_000;

export interface KernelState {
  /** 世界种子（只读输入）：k.rand 的无状态随机以它为盐，随档 */
  seed: number;
  /** 本 shard 的实体 id 段起点（单 Kernel 默认 1；Cluster 按 shard rank 分配 1 + rank×ID_STRIDE） */
  idBase: number;
  /** 状态世代（整数，从 0 起）：Cluster.resetShard 会 +1；epoch 围栏用它丢弃旧世代的消息 */
  epoch: number;
  /** 已完成的 tick 数（整数；Kernel.tick 里 +1，先于系统执行）。k.rand 用时取它做域分隔 */
  tick: number;
  /** 模拟时钟（秒）：只由 Kernel.tick 推进（先推进时间，再跑系统） */
  time: number;
  /** mulberry32 的 32 位内部状态：单 shard 串行时的随机源，随档（并行代码请用 k.rand，见 kernel.ts） */
  rng: number;
  /** 下一个实体 id（单调递增，删除后不复用 → id 也是确定性的） */
  nextId: number;
  /** 实体表：数组保序（迭代顺序 = 生成顺序 = 确定性） */
  entities: Entity[];
  /** 叙事日志 */
  log: LogEvent[];
  /** 各玩法模块的持久状态岛：键 = 模块自命名空间；值必须可 JSON 序列化 */
  slices: Record<string, unknown>;
  /** 待本 tick 开头消费的跨 shard 消息（Cluster 灌入，已按 (from, seq) 排好序；Kernel.tick 里清空） */
  inbox: InMessage[];
  /** 本 tick 发出的跨 shard 消息（Cluster 取走路由到目标 shard 的 pending，dueTick = 下一 tick） */
  outbox: OutMessage[];
  /** 本 shard 的发送序号游标（每条 send 取一个 seq，随档） */
  outSeq: number;
}

/** 新世界的初始状态（seed 同时是 rng 初态与 rand 的盐） */
export function createKernelState(seed = 1): KernelState {
  return {
    seed: seed >>> 0,
    idBase: 1,
    epoch: 0,
    tick: 0,
    time: 0,
    rng: seed >>> 0,
    nextId: 1,
    entities: [],
    log: [],
    slices: {},
    inbox: [],
    outbox: [],
    outSeq: 0,
  };
}