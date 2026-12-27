/**
 * engine/ecs/index.ts —— ECS 内核公开面（浏览器/线程通用部分；Node 文件存储见 ./storage）。
 */
export {
  ByteReader,
  ByteWriter,
  FrameDecoder,
  decodeValue,
  encodeFrame,
  encodeValue,
  encodeValueFrame,
  fnv1a32,
  hashBytes,
  isLittleEndian,
  isLittleEndianHost,
} from './codec';
export type { BinaryFrame } from './codec';
export {
  ComponentTable,
  ECS_SNAPSHOT_MAGIC,
  ECS_SNAPSHOT_VERSION,
  EcsWorld,
  FieldColumn,
} from './world';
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
} from './world';
export { EcsCluster, compareEcsHashes } from './cluster';
export type { EcsClusterHashes, EcsShardSpec } from './cluster';