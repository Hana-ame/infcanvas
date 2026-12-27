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
export { EcsWorld, ComponentTable, FieldColumn } from './ecs/world';
export { EcsCluster, compareEcsHashes } from './ecs/cluster';
export type { EcsClusterHashes, EcsShardSpec } from './ecs/cluster';
export type {
  ColumnStorage,
  CommandRecord,
  ComponentDef,
  EcsCommandHandler,
  EcsInMessage,
  EcsMessageHandler,
  EcsModule,
  EcsOutMessage,
  EcsSystemDef,
  FieldType,
  ResourceDef,
} from './ecs/world';
export {
  ByteReader,
  ByteWriter,
  FrameDecoder,
  decodeValue,
  encodeFrame,
  encodeValue,
  encodeValueFrame,
  hashBytes,
} from './ecs/codec';
export type { BinaryFrame } from './ecs/codec';
export { Cluster, HANDOFF_COMMAND, deriveShardSeed, compareHashes } from './cluster';
export type {
  ShardSpec,
  ClusterOptions,
  TickCommand,
  ClusterSnapshot,
  ClusterHashes,
  ClusterReconcile,
} from './cluster';