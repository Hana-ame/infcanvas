/**
 * engine/ecs/cluster.ts —— ECS 多分区集群（进程内 harness；跨进程时把 step/snapshot 换成二进制帧传输）。
 *
 * 语义和旧 Cluster 同款：每个分区一个独立 EcsWorld、零共享内存；跨分区只能 send/onMessage；
 * 消息在 tick 边界路由，下一 tick 开头投递；全局 tick 用 barrier 对齐（所有分区跑完才进下一 tick）；
 * 快照是二进制（IECL：分区世界字节块 + 在途消息 + 待执行命令 + 校验和），不经过 JSON。
 */
import { hashStr } from '../rand';
import {
  ByteReader,
  ByteWriter,
  decodeValue,
  encodeValue,
  fnv1a32,
  hashBytes,
} from './codec';
import { EcsWorld, type EcsInMessage, type EcsModule } from './world';

export interface EcsShardSpec {
  id: string;
  seed?: number;
  modules?: readonly EcsModule[];
  setup?: (world: EcsWorld) => void;
}

interface QueuedCommand {
  target: string;
  type: string;
  args: Record<string, unknown>;
}

export interface EcsClusterHashes {
  tick: number;
  shards: Record<string, string>;
  pending: string;
}

const CLUSTER_MAGIC = new TextEncoder().encode('IECL');
const CLUSTER_VERSION = 1;

function deriveEcsShardSeed(seed: number, shardId: string): number {
  let h = (seed >>> 0) ^ hashStr(shardId);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return (h ^ (h >>> 16)) >>> 0;
}

function sortInbox(msgs: EcsInMessage[]): void {
  msgs.sort((a, b) => {
    if (a.from !== b.from) return a.from < b.from ? -1 : 1;
    return a.seq - b.seq;
  });
}

function cloneArgs(args: Record<string, unknown>): Record<string, unknown> {
  return decodeValue(encodeValue(args)) as Record<string, unknown>;
}

export class EcsCluster {
  readonly seed: number;
  tickCount = 0;
  readonly shardIds: string[] = [];
  private readonly worlds = new Map<string, EcsWorld>();
  private pending = new Map<string, EcsInMessage[]>();
  private queued: QueuedCommand[] = [];

  private constructor(seed: number) {
    this.seed = seed >>> 0;
  }

  static create(opts: { seed: number; shards: readonly EcsShardSpec[] }): EcsCluster {
    const cluster = new EcsCluster(opts.seed);
    const seen = new Set<string>();
    for (const spec of opts.shards) {
      if (seen.has(spec.id)) throw new Error(`分区重复：${spec.id}`);
      seen.add(spec.id);
    }
    const ids = [...seen].sort();
    cluster.shardIds.push(...ids);
    for (const id of ids) {
      const spec = opts.shards.find((s) => s.id === id)!;
      const seed = spec.seed ?? deriveEcsShardSeed(cluster.seed, id);
      const w = EcsWorld.create({ seed, modules: spec.modules, setup: spec.setup });
      cluster.worlds.set(id, w);
      cluster.pending.set(id, []);
    }
    return cluster;
  }

  world(id: string): EcsWorld {
    const w = this.worlds.get(id);
    if (!w) throw new Error(`未知分区：${id}`);
    return w;
  }

  /** 提交命令：在下一 tick 开头（收完 inbox 后、系统执行前）按提交顺序应用；target='*' 广播 */
  submit(target: string, type: string, args: Record<string, unknown> = {}): void {
    if (target !== '*' && !this.worlds.has(target)) throw new Error(`未知分区：${target}`);
    this.queued.push({ target, type, args: cloneArgs(args) });
  }

  tick(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);

    // 1) 灌 inbox（上一 tick 路由好的 pending）
    const due = this.pending;
    this.pending = new Map(this.shardIds.map((id) => [id, []]));
    for (const id of this.shardIds) {
      const msgs = due.get(id);
      if (msgs && msgs.length > 0) this.world(id).deliverMany(msgs);
    }

    // 2) 应用命令（按提交顺序；广播按分区 id 升序）
    const cmds = this.queued;
    this.queued = [];
    for (const cmd of cmds) {
      const targets = cmd.target === '*' ? this.shardIds : [cmd.target];
      for (const id of targets) this.world(id).command(cmd.type, cmd.args);
    }

    // 3) 各分区独立 tick
    for (const id of this.shardIds) this.world(id).tick(dt);

    // 4) 收 outbox → 路由到目标 pending（下一 tick 投递），按 (from, seq) 排序
    for (const id of this.shardIds) {
      const out = this.world(id).takeOutbox();
      for (const msg of out) {
        const box = this.pending.get(msg.to);
        if (!box) throw new Error(`跨分区消息目标不存在：${msg.to}（来自 ${id}）`);
        box.push({ from: id, to: msg.to, kind: msg.kind, data: msg.data, seq: msg.seq });
      }
    }
    for (const id of this.shardIds) sortInbox(this.pending.get(id)!);

    // 5) barrier：所有分区都推进完才进下一 tick
    this.tickCount += 1;
  }

  hashes(): EcsClusterHashes {
    const shards: Record<string, string> = {};
    for (const id of this.shardIds) shards[id] = this.world(id).stateHash();
    const pendingFlat: Array<{ to: string; from: string; kind: string; data: unknown; seq: number }> = [];
    for (const id of this.shardIds) {
      for (const m of this.pending.get(id) ?? []) pendingFlat.push({ to: id, from: m.from, kind: m.kind, data: m.data, seq: m.seq });
    }
    return { tick: this.tickCount, shards, pending: hashBytes(encodeValue(pendingFlat)) };
  }

  snapshotBinary(): Uint8Array {
    const w = new ByteWriter(512);
    w.raw(CLUSTER_MAGIC);
    w.u16(CLUSTER_VERSION);
    w.u32(this.seed);
    w.u32(this.tickCount);
    w.u32(this.shardIds.length);
    for (const id of this.shardIds) {
      w.string(id);
      w.bytes(this.world(id).snapshotBinary());
    }
    const pendingList: Array<{ to: string; msg: EcsInMessage }> = [];
    for (const id of this.shardIds) for (const m of this.pending.get(id) ?? []) pendingList.push({ to: id, msg: m });
    w.u32(pendingList.length);
    for (const { to, msg } of pendingList) {
      w.string(msg.from);
      w.string(to);
      w.string(msg.kind);
      w.u32(msg.seq);
      w.bytes(encodeValue(msg.data));
    }
    w.u32(this.queued.length);
    for (const cmd of this.queued) {
      w.string(cmd.target);
      w.string(cmd.type);
      w.bytes(encodeValue(cmd.args));
    }
    w.u32(fnv1a32(w.currentBytes()));
    return w.finish();
  }

  static fromBinary(bytes: Uint8Array, shards: readonly EcsShardSpec[]): EcsCluster {
    if (bytes.length < 8) throw new Error('ECS 集群快照太短');
    const bodyLen = bytes.length - 4;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const expected = dv.getUint32(bodyLen, true);
    const body = bytes.subarray(0, bodyLen);
    if (fnv1a32(body) !== expected) throw new Error('ECS 集群快照校验和不匹配（损坏或被截断）');
    const r = new ByteReader(body);
    const magic = r.raw(4);
    for (let i = 0; i < 4; i++) if (magic[i] !== CLUSTER_MAGIC[i]) throw new Error('ECS 集群快照魔数不对');
    const version = r.u16();
    if (version !== CLUSTER_VERSION) throw new Error(`ECS 集群快照版本不支持：${version}`);
    const seed = r.u32();
    const tickCount = r.u32();
    const cluster = new EcsCluster(seed);
    cluster.tickCount = tickCount;

    const specById = new Map(shards.map((s) => [s.id, s]));
    const shardCount = r.u32();
    const ids: string[] = [];
    for (let i = 0; i < shardCount; i++) {
      const id = r.string();
      const spec = specById.get(id);
      if (!spec) throw new Error(`快照里有未知分区：${id}`);
      const worldBytes = r.bytes();
      const world = EcsWorld.fromBinary(worldBytes, spec.modules ?? spec.setup);
      cluster.worlds.set(id, world);
      cluster.pending.set(id, []);
      ids.push(id);
    }
    for (const spec of shards) {
      if (!cluster.worlds.has(spec.id)) throw new Error(`缺少分区快照：${spec.id}`);
    }
    cluster.shardIds.push(...ids);

    const pendingCount = r.u32();
    for (let i = 0; i < pendingCount; i++) {
      const from = r.string();
      const to = r.string();
      const kind = r.string();
      const seq = r.u32();
      const data = decodeValue(r.bytes());
      const box = cluster.pending.get(to);
      if (!box) throw new Error(`快照 pending 目标不存在：${to}`);
      box.push({ from, to, kind, data, seq });
    }
    for (const id of ids) sortInbox(cluster.pending.get(id)!);

    const queuedCount = r.u32();
    for (let i = 0; i < queuedCount; i++) {
      const target = r.string();
      const type = r.string();
      const args = decodeValue(r.bytes()) as Record<string, unknown>;
      cluster.queued.push({ target, type, args });
    }
    r.expectEnd();
    return cluster;
  }
}

export function compareEcsHashes(a: EcsClusterHashes, b: EcsClusterHashes): { ok: boolean; diffs: string[] } {
  const diffs: string[] = [];
  if (a.tick !== b.tick) diffs.push(`tick: ${a.tick} ≠ ${b.tick}`);
  const ids = [...new Set([...Object.keys(a.shards), ...Object.keys(b.shards)])].sort();
  for (const id of ids) {
    if (a.shards[id] !== b.shards[id]) diffs.push(`shard ${id}: ${a.shards[id] ?? '∅'} ≠ ${b.shards[id] ?? '∅'}`);
  }
  if (a.pending !== b.pending) diffs.push(`pending: ${a.pending} ≠ ${b.pending}`);
  return { ok: diffs.length === 0, diffs };
}