/**
 * engine/index.ts —— 统一逻辑引擎的公开面。
 *
 * 玩法模块（src/gameplays/**）只允许从 '../../engine' import，不许摸 '../sim' / '../mods'。
 */
export { Kernel, HANDOFF_KIND, statelessRand } from './kernel';
export type {
  SystemDef,
  SystemAccess,
  GameplayModule,
  CommandHandler,
  KernelOptions,
  MessageHandler,
  HandoffPacket,
  RandKey,
  RandStream,
} from './kernel';
export { randStream } from './rand';
export { stableStringify, hashValue } from './hash';
export { PATCH_REMOVE, entityRndStream } from './parallel';
export type {
  EntityView,
  EntityPatch,
  EntityTaskFn,
  ParallelRunRequest,
  ParallelExecutor,
} from './parallel';
export { createKernelState, ID_STRIDE } from './state';
export type { Entity, KernelState, LogEvent, InMessage, OutMessage } from './state';
export { Cluster, HANDOFF_COMMAND, HANDOFF_SEQ_BASE, deriveShardSeed, compareHashes } from './cluster';
export type {
  ShardSpec,
  ClusterOptions,
  TickCommand,
  ClusterSnapshot,
  ClusterHashes,
  ClusterReconcile,
} from './cluster';