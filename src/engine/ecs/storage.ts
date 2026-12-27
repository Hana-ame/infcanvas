/**
 * engine/ecs/storage.ts —— ECS 的磁盘持久化：二进制快照 + 追加式输入日志（WAL）。
 *
 * 热数据永远在 EcsWorld 的列存内存里；这里只负责落盘：
 *  - snapshot.bin：EcsWorld.snapshotBinary() 的原始字节（原子替换，写到一半崩溃不会留半截档）；
 *  - wal.bin：二进制追加日志，只追加不重写；记两类条目——命令（cmd）和时钟推进（tick dt）。
 *    恢复 = 读最近快照 + 按原顺序重放 WAL：命令走 replayCommand，tick 条目走 world.tick(dt)；
 *  - compact(world)：把当前状态写成新快照并清空 WAL。
 *
 * 没有 JSON、没有每 tick 写数据库；要接 SQLite/LMDB/RocksDB 时也只存这两类字节块。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ByteReader, ByteWriter, decodeValue, encodeValue } from './codec';
import { EcsWorld, type CommandRecord } from './world';

export type WalEntry =
  | ({ kind: 'cmd' } & CommandRecord)
  | { kind: 'tick'; dt: number };

const ENTRY_CMD = 0;
const ENTRY_TICK = 1;

export function encodeWalEntry(entry: WalEntry): Uint8Array {
  const body = new ByteWriter();
  body.u8(entry.kind === 'cmd' ? ENTRY_CMD : ENTRY_TICK);
  if (entry.kind === 'cmd') {
    body.u32(entry.tick);
    body.u32(entry.seq);
    body.string(entry.type);
    body.bytes(encodeValue(entry.args));
  } else {
    body.f64(entry.dt);
  }
  const payload = body.finish();
  const w = new ByteWriter(payload.length + 4);
  w.u32(payload.length);
  w.raw(payload);
  return w.finish();
}

/** 解析二进制 WAL 字节流；末尾未写完的半条记录忽略（模拟崩溃截断），返回可重放条目集合 */
export function decodeWalEntries(bytes: Uint8Array): WalEntry[] {
  const out: WalEntry[] = [];
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (bytes.length - offset >= 4) {
    const len = view.getUint32(offset, true);
    if (bytes.length - offset < 4 + len) break;
    const r = new ByteReader(bytes.subarray(offset + 4, offset + 4 + len));
    const kind = r.u8();
    if (kind === ENTRY_CMD) {
      const tick = r.u32();
      const seq = r.u32();
      const type = r.string();
      const args = decodeValue(r.bytes()) as Record<string, unknown>;
      r.expectEnd();
      out.push({ kind: 'cmd', tick, seq, type, args });
    } else if (kind === ENTRY_TICK) {
      const dt = r.f64();
      r.expectEnd();
      out.push({ kind: 'tick', dt });
    } else {
      throw new Error(`未知 WAL 条目类型：${kind}`);
    }
    offset += 4 + len;
  }
  return out;
}

export class BinaryWal {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  append(entry: WalEntry): void {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, encodeWalEntry(entry));
  }

  appendCommand(rec: CommandRecord): void {
    this.append({ kind: 'cmd', ...rec });
  }

  appendTick(dt: number): void {
    this.append({ kind: 'tick', dt });
  }

  readAll(): WalEntry[] {
    if (!existsSync(this.file)) return [];
    return decodeWalEntries(new Uint8Array(readFileSync(this.file)));
  }

  reset(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, new Uint8Array(0));
  }

  bytes(): number {
    return existsSync(this.file) ? readFileSync(this.file).byteLength : 0;
  }
}

/** 一个目录里的 ECS 二进制存档：snapshot.bin + wal.bin */
export class EcsBinaryStore {
  readonly snapshotFile: string;
  readonly wal: BinaryWal;

  constructor(readonly dir: string) {
    this.snapshotFile = join(dir, 'snapshot.bin');
    this.wal = new BinaryWal(join(dir, 'wal.bin'));
  }

  saveSnapshot(world: EcsWorld): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = this.snapshotFile + '.tmp';
    writeFileSync(tmp, world.snapshotBinary());
    renameSync(tmp, this.snapshotFile);
  }

  appendCommand(rec: CommandRecord): void {
    this.wal.appendCommand(rec);
  }

  appendTick(dt: number): void {
    this.wal.appendTick(dt);
  }

  /** 有快照 = 快照恢复后按顺序重放 WAL；没快照 = 新建世界（先 setup 注册 schema/系统/命令）再重放 WAL */
  loadOrCreate(opts: { seed?: number; setup?: (world: EcsWorld) => void } = {}): { world: EcsWorld; fromSnapshot: boolean } {
    let world: EcsWorld;
    let fromSnapshot = false;
    if (existsSync(this.snapshotFile)) {
      const bytes = new Uint8Array(readFileSync(this.snapshotFile));
      world = EcsWorld.fromBinary(bytes, opts.setup);
      fromSnapshot = true;
    } else {
      world = EcsWorld.create({ seed: opts.seed ?? 1 });
      opts.setup?.(world);
    }
    for (const entry of this.wal.readAll()) {
      if (entry.kind === 'tick') world.tick(entry.dt);
      else world.replayCommand(entry);
    }
    return { world, fromSnapshot };
  }

  /** 压实：当前状态写全量快照，清空 WAL */
  compact(world: EcsWorld): void {
    this.saveSnapshot(world);
    this.wal.reset();
  }
}