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

export interface KernelState {
  /** 模拟时钟（秒）：只由 Kernel.tick 推进（先推进时间，再跑系统） */
  time: number;
  /** mulberry32 的 32 位内部状态：引擎唯一随机源，随档（取代旧「rngImpl 闭包 + getState/setState」） */
  rng: number;
  /** 下一个实体 id（单调递增，删除后不复用 → id 也是确定性的） */
  nextId: number;
  /** 实体表：数组保序（迭代顺序 = 生成顺序 = 确定性） */
  entities: Entity[];
  /** 叙事日志 */
  log: LogEvent[];
  /** 各玩法模块的持久状态岛：键 = 模块自命名空间；值必须可 JSON 序列化 */
  slices: Record<string, unknown>;
}

/** 新世界的初始状态（seed 即 rng 初态） */
export function createKernelState(seed = 1): KernelState {
  return {
    time: 0,
    rng: seed >>> 0,
    nextId: 1,
    entities: [],
    log: [],
    slices: {},
  };
}