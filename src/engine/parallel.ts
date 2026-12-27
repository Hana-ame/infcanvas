/**
 * engine/parallel.ts —— shard 内「按实体并行」的类型与随机流约定。
 *
 * 语义（与 docs/REWRITE_ENGINE.md §6.4 一一对应）：
 *  - 只读快照：并行任务只拿到实体字段的**只读拷贝**（EntityView），拿不到 Kernel.state；
 *  - 无状态随机：每个实体的随机流 = randStream(seed, tick, domain, [eid])（`entityRndStream`）；
 *  - 按 eid 升序合并 patch：任务返回 patch（浅合并进实体字段）或 null（不改），或 { $remove: true }（删实体）。
 *
 * 这些任务函数（GameplayModule.parallelTasks）必须是纯函数：同一 (entity, seed, tick, domain, eid, counter)
 * 无论在本线程内联跑、在 worker_threads 里跑、分几块跑，结果必须逐位相同。
 */
import { randStream, type RandStream } from './rand';

/** 只读实体视图：实体字段的 JSON 拷贝（含 id / kind） */
export type EntityView = Readonly<Record<string, unknown>>;

/** 补丁：要浅合并进实体的字段；特殊键 $remove: true = 删除该实体 */
export type EntityPatch = Record<string, unknown>;

/** patch 里的保留键：{ $remove: true } → 合并阶段 despawn 该实体 */
export const PATCH_REMOVE = '$remove';

/** 按实体并行任务：只读视图 + 该实体的无状态随机流 + 参数 → patch（null = 不改） */
export type EntityTaskFn = (entity: EntityView, rnd: RandStream, params: unknown) => EntityPatch | null;

/** 一次并行调用的输入（可 JSON 序列化 → 可跨线程/进程传递） */
export interface ParallelRunRequest {
  taskId: string;
  seed: number;
  tick: number;
  /** 随机域（缺省 = taskId） */
  domain: string;
  entities: EntityView[];
  params: unknown;
}

/**
 * 并行执行器：把这批实体分块并行算 patch，返回数组必须与 entities 等长且一一对应
 * （顺序 = 输入顺序；合并永远由 Kernel 在主线程按 eid 升序做）。
 * 未配置执行器时 Kernel 在本线程内联跑同一任务（语义逐位一致）。
 */
export interface ParallelExecutor {
  run(req: ParallelRunRequest): Promise<(EntityPatch | null)[]>;
}

/** 单个实体的无状态随机流：randStream(seed, tick, domain, [eid]) */
export function entityRndStream(seed: number, tick: number, domain: string, eid: number): RandStream {
  return randStream(seed, tick, domain, [eid]);
}