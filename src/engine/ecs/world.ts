/**
 * engine/ecs/world.ts —— 真 ECS 内核原型（列式组件存储 + 系统管线 + 二进制快照）。
 *
 * 和旧 Kernel 的区别：
 *  - 旧 Kernel：实体 = 一个 JS 对象（字段全塞一起），快照 = JSON。
 *  - EcsWorld：实体只是 uint32 编号；组件按类型建表，字段按列存 typed array（SoA / sparse set）；
 *    查询按组件签名缓存，热循环直接拿列数组；快照/指纹直接写二进制列字节段，不经过 JSON。
 *
 * 插件开放面：
 *  - defineComponent / defineResource 声明 schema；
 *  - addSystem 注册逻辑（按 after 拓扑排序，每 tick 执行）；
 *  - onCommand 接收输入（命令日志进快照，可回放）；
 *  - table(def) 拿列数组 / query(...defs) 拿实体编号（引擎外面不要直接碰内部数组之外的私有表）。
 *
 * 快照格式（全部小端）：
 *   4B 魔数 "IECS" | u16 版本 | u32 种子 | u32 tick | f64 time | u32 nextEntityId | u32 nextCommandSeq
 *   u32 存活实体数 + 编号列表
 *   u32 组件表数：[名称, 字段 schema, 行数, 实体编号列, 各字段原始列字节/字符串...] ...
 *   u32 资源表数：[名称, 字段 schema, 单行值...] ...
 *   u32 命令日志条数：[tick, seq, 类型, 二进制值参数] ...
 *   u32 fnv1a32(前面全部字节)
 */
import { randStream, statelessRand, type RandKey, type RandStream } from '../rand';
import {
  ByteReader,
  ByteWriter,
  decodeValue,
  encodeValue,
  fnv1a32,
  hashBytes,
  isLittleEndianHost,
} from './codec';

export type FieldType = 'f64' | 'i32' | 'u32' | 'u16' | 'u8' | 'bool' | 'string';

const FIELD_TYPES: readonly FieldType[] = ['f64', 'i32', 'u32', 'u16', 'u8', 'bool', 'string'];
const FIELD_TYPE_SET = new Set<string>(FIELD_TYPES);

function fieldTypeCode(t: FieldType): number {
  const i = FIELD_TYPES.indexOf(t);
  if (i < 0) throw new Error(`未知字段类型：${String(t)}`);
  return i;
}

function fieldTypeFromCode(code: number): FieldType {
  const t = FIELD_TYPES[code];
  if (!t) throw new Error(`未知字段类型编码：${code}`);
  return t;
}

export interface ComponentDef {
  readonly id: number;
  readonly name: string;
  readonly fields: Readonly<Record<string, FieldType>>;
  readonly fieldNames: readonly string[];
}

export type ResourceDef = ComponentDef;

export type ColumnStorage = Float64Array | Int32Array | Uint32Array | Uint16Array | Uint8Array | string[];

function allocStorage(type: FieldType, capacity: number): ColumnStorage {
  switch (type) {
    case 'f64':
      return new Float64Array(capacity);
    case 'i32':
      return new Int32Array(capacity);
    case 'u32':
      return new Uint32Array(capacity);
    case 'u16':
      return new Uint16Array(capacity);
    case 'u8':
    case 'bool':
      return new Uint8Array(capacity);
    case 'string':
      return new Array<string>(capacity).fill('');
  }
}

function bytesPerElement(type: FieldType): number {
  switch (type) {
    case 'f64':
      return 8;
    case 'i32':
    case 'u32':
      return 4;
    case 'u16':
      return 2;
    case 'u8':
    case 'bool':
      return 1;
    case 'string':
      return 0;
  }
}

/** 单列存储：按 FieldType 选 typed array（或字符串数组），支持扩容/行拷贝/二进制读写 */
export class FieldColumn {
  arr: ColumnStorage;
  capacity: number;

  constructor(
    readonly name: string,
    readonly type: FieldType,
    capacity = 8,
  ) {
    this.capacity = Math.max(1, capacity);
    this.arr = allocStorage(type, this.capacity);
  }

  grow(newCapacity: number): void {
    if (newCapacity <= this.capacity) return;
    let cap = this.capacity;
    while (cap < newCapacity) cap *= 2;
    const next = allocStorage(this.type, cap);
    if (next instanceof Float64Array) {
      next.set(this.arr as Float64Array);
    } else if (next instanceof Int32Array) {
      next.set(this.arr as Int32Array);
    } else if (next instanceof Uint32Array) {
      next.set(this.arr as Uint32Array);
    } else if (next instanceof Uint16Array) {
      next.set(this.arr as Uint16Array);
    } else if (next instanceof Uint8Array) {
      next.set(this.arr as Uint8Array);
    } else {
      const src = this.arr as string[];
      for (let i = 0; i < src.length; i++) next[i] = src[i];
    }
    this.arr = next;
    this.capacity = cap;
  }

  setDefault(row: number): void {
    if (this.type === 'string') (this.arr as string[])[row] = '';
    else (this.arr as Exclude<ColumnStorage, string[]>)[row] = 0;
  }

  setValue(row: number, raw: unknown): void {
    switch (this.type) {
      case 'f64':
        (this.arr as Float64Array)[row] = Number(raw);
        return;
      case 'i32':
        (this.arr as Int32Array)[row] = Number(raw) | 0;
        return;
      case 'u32':
        (this.arr as Uint32Array)[row] = Number(raw) >>> 0;
        return;
      case 'u16':
        (this.arr as Uint16Array)[row] = Number(raw) & 0xffff;
        return;
      case 'u8':
        (this.arr as Uint8Array)[row] = Number(raw) & 0xff;
        return;
      case 'bool':
        (this.arr as Uint8Array)[row] = raw ? 1 : 0;
        return;
      case 'string':
        (this.arr as string[])[row] = raw === undefined || raw === null ? '' : String(raw);
        return;
    }
  }

  getValue(row: number): unknown {
    if (this.type === 'bool') return (this.arr as Uint8Array)[row] !== 0;
    if (this.type === 'string') return (this.arr as string[])[row];
    return (this.arr as Exclude<ColumnStorage, string[]>)[row];
  }

  copyRow(srcRow: number, dstRow: number): void {
    if (this.type === 'string') {
      (this.arr as string[])[dstRow] = (this.arr as string[])[srcRow];
    } else {
      (this.arr as Exclude<ColumnStorage, string[]>)[dstRow] = (this.arr as Exclude<ColumnStorage, string[]>)[srcRow];
    }
  }

  /** 写前 count 行的原始列字节（小端）或长度前缀字符串，直接进快照 */
  writeRaw(w: ByteWriter, count: number): void {
    if (this.type === 'string') {
      const arr = this.arr as string[];
      for (let i = 0; i < count; i++) w.string(arr[i]);
      return;
    }
    const bytes = new Uint8Array((this.arr as Exclude<ColumnStorage, string[]>).buffer, (this.arr as Exclude<ColumnStorage, string[]>).byteOffset, count * bytesPerElement(this.type));
    if (!isLittleEndianHost()) {
      // 只在非小端宿主走慢路径：逐元素转小端
      const dv = new DataView(new ArrayBuffer(bytesPerElement(this.type)));
      for (let i = 0; i < count; i++) {
        const v = this.getValue(i) as number;
        const bpe = bytesPerElement(this.type);
        if (this.type === 'f64') dv.setFloat64(0, v, true);
        else if (this.type === 'i32') dv.setInt32(0, v, true);
        else if (this.type === 'u32') dv.setUint32(0, v, true);
        else if (this.type === 'u16') dv.setUint16(0, v, true);
        else dv.setUint8(0, v);
        w.raw(new Uint8Array(dv.buffer, 0, bpe));
      }
      return;
    }
    w.raw(bytes);
  }

  /** 从快照读 count 行原始列数据，重建本列（容量至少 count） */
  readRaw(r: ByteReader, count: number): void {
    this.capacity = Math.max(1, count);
    this.arr = allocStorage(this.type, this.capacity);
    if (this.type === 'string') {
      const arr = this.arr as string[];
      for (let i = 0; i < count; i++) arr[i] = r.string();
      return;
    }
    const bpe = bytesPerElement(this.type);
    const bytes = r.raw(count * bpe);
    if (isLittleEndianHost()) {
      const typed = this.arr as Exclude<ColumnStorage, string[]>;
      new Uint8Array(typed.buffer, typed.byteOffset, count * bpe).set(bytes);
      return;
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < count; i++) {
      const off = i * bpe;
      if (this.type === 'f64') (this.arr as Float64Array)[i] = dv.getFloat64(off, true);
      else if (this.type === 'i32') (this.arr as Int32Array)[i] = dv.getInt32(off, true);
      else if (this.type === 'u32') (this.arr as Uint32Array)[i] = dv.getUint32(off, true);
      else if (this.type === 'u16') (this.arr as Uint16Array)[i] = dv.getUint16(off, true);
      else (this.arr as Uint8Array)[i] = dv.getUint8(off);
    }
  }
}

/** 一张组件表：dense = 行号到实体编号；rowOf = 实体编号到行号+1（0 表示没有该组件） */
export class ComponentTable {
  readonly columns: readonly FieldColumn[];
  dense: Uint32Array;
  rowOf: Int32Array;
  rowCount = 0;
  capacity = 0;

  constructor(readonly def: ComponentDef) {
    this.columns = def.fieldNames.map((n) => new FieldColumn(n, def.fields[n], 8));
    this.dense = new Uint32Array(0);
    this.rowOf = new Int32Array(16);
  }

  private ensureEntityIndex(eid: number): void {
    if (eid < this.rowOf.length) return;
    let len = this.rowOf.length;
    while (len <= eid) len *= 2;
    const next = new Int32Array(len);
    next.set(this.rowOf);
    this.rowOf = next;
  }

  private ensureRows(need: number): void {
    if (need <= this.capacity) return;
    let cap = Math.max(8, this.capacity);
    while (cap < need) cap *= 2;
    const nextDense = new Uint32Array(cap);
    nextDense.set(this.dense.subarray(0, this.rowCount));
    this.dense = nextDense;
    for (const col of this.columns) col.grow(cap);
    this.capacity = cap;
  }

  has(eid: number): boolean {
    this.ensureEntityIndex(eid);
    return this.rowOf[eid] !== 0;
  }

  row(eid: number): number {
    if (eid >= this.rowOf.length) return -1;
    const r = this.rowOf[eid];
    return r === 0 ? -1 : r - 1;
  }

  entityAt(row: number): number {
    return this.dense[row];
  }

  add(eid: number, values?: Record<string, unknown>): void {
    this.ensureEntityIndex(eid);
    if (this.rowOf[eid] !== 0) throw new Error(`实体 ${eid} 已有组件 ${this.def.name}`);
    this.ensureRows(this.rowCount + 1);
    const row = this.rowCount++;
    this.dense[row] = eid;
    this.rowOf[eid] = row + 1;
    for (const col of this.columns) col.setDefault(row);
    if (values) this.writeValues(row, values);
  }

  remove(eid: number): boolean {
    if (eid >= this.rowOf.length) return false;
    const slot = this.rowOf[eid];
    if (slot === 0) return false;
    const row = slot - 1;
    const last = this.rowCount - 1;
    if (row !== last) {
      const movedEid = this.dense[last];
      this.dense[row] = movedEid;
      this.rowOf[movedEid] = row + 1;
      for (const col of this.columns) col.copyRow(last, row);
    }
    this.rowOf[eid] = 0;
    this.rowCount--;
    return true;
  }

  private writeValues(row: number, values: Record<string, unknown>): void {
    for (const key of Object.keys(values)) {
      const ci = this.def.fieldNames.indexOf(key);
      if (ci < 0) throw new Error(`组件 ${this.def.name} 没有字段：${key}`);
      this.columns[ci].setValue(row, values[key]);
    }
  }

  set(eid: number, values: Record<string, unknown>): void {
    const row = this.row(eid);
    if (row < 0) throw new Error(`实体 ${eid} 没有组件 ${this.def.name}`);
    this.writeValues(row, values);
  }

  get(eid: number): Record<string, unknown> | undefined {
    const row = this.row(eid);
    if (row < 0) return undefined;
    const out: Record<string, unknown> = {};
    for (let i = 0; i < this.columns.length; i++) out[this.columns[i].name] = this.columns[i].getValue(row);
    return out;
  }

  getField(eid: number, field: string): unknown {
    const row = this.row(eid);
    if (row < 0) throw new Error(`实体 ${eid} 没有组件 ${this.def.name}`);
    const ci = this.def.fieldNames.indexOf(field);
    if (ci < 0) throw new Error(`组件 ${this.def.name} 没有字段：${field}`);
    return this.columns[ci].getValue(row);
  }

  setField(eid: number, field: string, value: unknown): void {
    const row = this.row(eid);
    if (row < 0) throw new Error(`实体 ${eid} 没有组件 ${this.def.name}`);
    const ci = this.def.fieldNames.indexOf(field);
    if (ci < 0) throw new Error(`组件 ${this.def.name} 没有字段：${field}`);
    this.columns[ci].setValue(row, value);
  }

  /** 快照恢复：直接摆好实体编号与行号，再让调用方逐列 readRaw */
  restoreIds(ids: readonly number[]): void {
    this.ensureRows(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const eid = ids[i];
      this.ensureEntityIndex(eid);
      this.dense[i] = eid;
      this.rowOf[eid] = i + 1;
    }
    this.rowCount = ids.length;
  }
}

/** 单行资源表（全局状态，比如回合/金币/波次）；字段同样列式存储，快照直接写原始值 */
class ResourceTable {
  readonly def: ResourceDef;
  readonly columns: FieldColumn[];

  constructor(def: ResourceDef) {
    this.def = def;
    this.columns = def.fieldNames.map((n) => new FieldColumn(n, def.fields[n], 1));
    for (const col of this.columns) col.setDefault(0);
  }

  read(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const col of this.columns) out[col.name] = col.getValue(0);
    return out;
  }

  write(values: Record<string, unknown>): void {
    for (const key of Object.keys(values)) {
      const ci = this.def.fieldNames.indexOf(key);
      if (ci < 0) throw new Error(`资源 ${this.def.name} 没有字段：${key}`);
      this.columns[ci].setValue(0, values[key]);
    }
  }
}

export interface EcsSystemDef {
  id: string;
  after?: readonly string[];
  update?: (world: EcsWorld, dt: number) => void | Promise<void>;
}

/** ECS 玩法插件：只通过 EcsWorld 的公开面注册组件/资源/系统/命令/API/信号/消息 */
export interface EcsModule {
  id: string;
  requires?: readonly string[];
  setup(world: EcsWorld): void;
}

export type EcsMessageHandler = (world: EcsWorld, msg: EcsInMessage) => void;

export interface EcsOutMessage {
  to: string;
  kind: string;
  data: unknown;
  seq: number;
}

export interface EcsInMessage extends EcsOutMessage {
  from: string;
}

export type EcsCommandHandler = (world: EcsWorld, args: Record<string, unknown>) => void;

export interface CommandRecord {
  tick: number;
  seq: number;
  type: string;
  args: Record<string, unknown>;
}

export const ECS_SNAPSHOT_MAGIC = new TextEncoder().encode('IECS');
export const ECS_SNAPSHOT_VERSION = 2;

function cloneArgs(args: Record<string, unknown>): Record<string, unknown> {
  return decodeValue(encodeValue(args)) as Record<string, unknown>;
}

function cloneValue(v: unknown): unknown {
  return decodeValue(encodeValue(v));
}

/** 模块装配：requires 拓扑（缺依赖/重复/成环响亮报错；同层保持输入序） */
function sortEcsModules(modules: readonly EcsModule[]): EcsModule[] {
  const byId = new Map<string, EcsModule>();
  for (const m of modules) {
    if (byId.has(m.id)) throw new Error(`模块重复：${m.id}`);
    byId.set(m.id, m);
  }
  const indeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const m of modules) {
    const reqs = [...new Set(m.requires ?? [])];
    for (const r of reqs) {
      if (!byId.has(r)) throw new Error(`模块 ${m.id} 依赖的 ${r} 不在模块清单中`);
      const arr = dependents.get(r);
      if (arr) arr.push(m.id);
      else dependents.set(r, [m.id]);
    }
    indeg.set(m.id, reqs.length);
  }
  const done = new Set<string>();
  const out: EcsModule[] = [];
  while (out.length < modules.length) {
    let pick: EcsModule | undefined;
    for (const m of modules) {
      if (!done.has(m.id) && (indeg.get(m.id) ?? 0) === 0) {
        pick = m;
        break;
      }
    }
    if (!pick) {
      const cyclic = modules
        .filter((m) => !done.has(m.id))
        .map((m) => m.id)
        .join(', ');
      throw new Error(`模块依赖成环：${cyclic}`);
    }
    done.add(pick.id);
    out.push(pick);
    for (const d of dependents.get(pick.id) ?? []) {
      indeg.set(d, (indeg.get(d) ?? 0) - 1);
    }
  }
  return out;
}

export class EcsWorld {
  readonly seed: number;
  tickCount = 0;
  time = 0;
  nextEntityId = 1;
  nextCommandSeq = 0;
  nextMessageSeq = 0;

  private readonly components = new Map<string, ComponentDef>();
  private readonly componentTables: ComponentTable[] = [];
  private readonly resources = new Map<string, ResourceDef>();
  private readonly resourceTables: ResourceTable[] = [];
  private readonly systems: EcsSystemDef[] = [];
  private systemOrder: EcsSystemDef[] | null = null;
  private readonly commandHandlers = new Map<string, EcsCommandHandler>();
  private readonly _commandLog: CommandRecord[] = [];
  private readonly queryCache = new Map<string, { version: number; ids: readonly number[] }>();
  private readonly mounted: string[] = [];
  private readonly apis = new Map<string, unknown>();
  private readonly signalHandlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
  private readonly extensionBuckets = new Map<string, unknown[]>();
  private readonly messageHandlers = new Map<string, EcsMessageHandler>();
  private readonly _inbox: EcsInMessage[] = [];
  private readonly _outbox: EcsOutMessage[] = [];
  private structureVersion = 1;
  private alive: Uint8Array = new Uint8Array(16);

  private constructor(seed: number) {
    this.seed = seed >>> 0;
  }

  static create(opts: { seed?: number; modules?: readonly EcsModule[]; setup?: (world: EcsWorld) => void } = {}): EcsWorld {
    const w = new EcsWorld(opts.seed ?? 1);
    if (opts.modules) w.mountAll(opts.modules);
    opts.setup?.(w);
    return w;
  }

  // ================= 插件装配 / API / 钩子 =================

  mountAll(modules: readonly EcsModule[]): void {
    for (const mod of sortEcsModules(modules)) this.mount(mod);
  }

  mount(mod: EcsModule): void {
    if (this.mounted.includes(mod.id)) throw new Error(`模块已挂载：${mod.id}`);
    mod.setup(this);
    this.mounted.push(mod.id);
  }

  moduleIds(): readonly string[] {
    return this.mounted;
  }

  hasModule(id: string): boolean {
    return this.mounted.includes(id);
  }

  provide<T>(id: string, api: T): void {
    if (this.apis.has(id)) throw new Error(`api 重复提供：${id}`);
    this.apis.set(id, api);
  }

  api<T>(id: string): T {
    const api = this.apis.get(id);
    if (api === undefined) throw new Error(`api 未提供：${id}`);
    return api as T;
  }

  tryApi<T>(id: string): T | undefined {
    return this.apis.get(id) as T | undefined;
  }

  onSignal(name: string, fn: (...args: unknown[]) => unknown): void {
    const arr = this.signalHandlers.get(name);
    if (arr) arr.push(fn);
    else this.signalHandlers.set(name, [fn]);
  }

  signal(name: string, ...args: unknown[]): unknown[] {
    const arr = this.signalHandlers.get(name) ?? [];
    return arr.map((fn) => fn(...args));
  }

  extend(point: string, item: unknown): void {
    const arr = this.extensionBuckets.get(point);
    if (arr) arr.push(item);
    else this.extensionBuckets.set(point, [item]);
  }

  extensions<T = unknown>(point: string): readonly T[] {
    return (this.extensionBuckets.get(point) ?? []) as T[];
  }

  // ================= 组件 / 资源 schema =================

  defineComponent(name: string, fields: Record<string, FieldType>): ComponentDef {
    return this.defineSchema(this.components, this.componentTables, name, fields, true) as ComponentDef;
  }

  defineResource(name: string, fields: Record<string, FieldType>): ResourceDef {
    return this.defineSchema(this.resources, this.resourceTables as unknown as unknown[], name, fields, false) as ResourceDef;
  }

  private defineSchema(
    map: Map<string, ComponentDef>,
    _tables: unknown[],
    name: string,
    fields: Record<string, FieldType>,
    isComponent: boolean,
  ): ComponentDef {
    if (!name) throw new Error('组件/资源名不能为空');
    const names = Object.keys(fields);
    if (names.length === 0) throw new Error(`组件/资源 ${name} 至少要有一个字段`);
    for (const k of names) {
      if (!FIELD_TYPE_SET.has(fields[k])) throw new Error(`字段 ${name}.${k} 类型不支持：${String(fields[k])}`);
    }
    const existing = map.get(name);
    if (existing) {
      const same =
        existing.fieldNames.length === names.length && names.every((k) => existing.fields[k] === fields[k]);
      if (!same) throw new Error(`组件/资源 ${name} 的 schema 与已定义的不一致`);
      return existing;
    }
    const frozen: Record<string, FieldType> = {};
    for (const k of names) frozen[k] = fields[k];
    const def: ComponentDef = {
      id: isComponent ? this.componentTables.length : this.resourceTables.length,
      name,
      fields: Object.freeze(frozen),
      fieldNames: Object.freeze(names),
    };
    map.set(name, def);
    if (isComponent) this.componentTables.push(new ComponentTable(def));
    else this.resourceTables.push(new ResourceTable(def));
    return def;
  }

  private requireTable(def: ComponentDef): ComponentTable {
    const t = this.componentTables[def.id];
    if (!t || t.def.name !== def.name) {
      throw new Error(`组件 ${def.name} 不属于当前 ECS 世界`);
    }
    return t;
  }

  private requireResource(def: ResourceDef): ResourceTable {
    const t = this.resourceTables[def.id];
    if (!t || t.def.name !== def.name) {
      throw new Error(`资源 ${def.name} 不属于当前 ECS 世界`);
    }
    return t;
  }

  /** 给插件/系统拿列数组：返回底层 typed array（或 string[]），行号用 table(def).row(eid) */
  column(def: ComponentDef, field: string): ColumnStorage {
    const table = this.requireTable(def);
    const ci = def.fieldNames.indexOf(field);
    if (ci < 0) throw new Error(`组件 ${def.name} 没有字段：${field}`);
    return table.columns[ci].arr;
  }

  table(def: ComponentDef): ComponentTable {
    return this.requireTable(def);
  }

  readResource(def: ResourceDef): Record<string, unknown> {
    return this.requireResource(def).read();
  }

  writeResource(def: ResourceDef, values: Record<string, unknown>): void {
    this.requireResource(def).write(values);
  }

  // ================= 实体生命周期 =================

  private ensureAlive(eid: number): void {
    if (eid < this.alive.length) return;
    let len = this.alive.length;
    while (len <= eid) len *= 2;
    const next = new Uint8Array(len);
    next.set(this.alive);
    this.alive = next;
  }

  spawn(initial?: ReadonlyArray<readonly [ComponentDef, Record<string, unknown>]>): number {
    const eid = this.nextEntityId++;
    this.ensureAlive(eid);
    this.alive[eid] = 1;
    if (initial) {
      for (const [def, values] of initial) this.addComponent(eid, def, values);
    }
    this.structureVersion++;
    return eid;
  }

  despawn(eid: number): boolean {
    if (eid <= 0 || eid >= this.alive.length || this.alive[eid] === 0) return false;
    for (const table of this.componentTables) {
      if (table.has(eid)) table.remove(eid);
    }
    this.alive[eid] = 0;
    this.structureVersion++;
    return true;
  }

  isAlive(eid: number): boolean {
    return eid > 0 && eid < this.alive.length && this.alive[eid] !== 0;
  }

  /** 全部存活实体编号（升序，含没有组件的空实体） */
  aliveEntities(): readonly number[] {
    const out: number[] = [];
    for (let eid = 1; eid < this.nextEntityId; eid++) {
      if (eid < this.alive.length && this.alive[eid] !== 0) out.push(eid);
    }
    return out;
  }

  addComponent(eid: number, def: ComponentDef, values?: Record<string, unknown>): void {
    if (!this.isAlive(eid)) throw new Error(`实体 ${eid} 不存在或已删除`);
    this.requireTable(def).add(eid, values);
    this.structureVersion++;
  }

  removeComponent(eid: number, def: ComponentDef): boolean {
    const removed = this.requireTable(def).remove(eid);
    if (removed) this.structureVersion++;
    return removed;
  }

  hasComponent(eid: number, def: ComponentDef): boolean {
    return this.requireTable(def).has(eid);
  }

  getComponent(eid: number, def: ComponentDef): Record<string, unknown> | undefined {
    return this.requireTable(def).get(eid);
  }

  setComponent(eid: number, def: ComponentDef, values: Record<string, unknown>): void {
    this.requireTable(def).set(eid, values);
  }

  /** 按组件签名查实体编号（升序；结构变更时缓存失效） */
  query(...defs: ComponentDef[]): readonly number[] {
    if (defs.length === 0) return this.aliveEntities();
    const tables: ComponentTable[] = [];
    for (const def of defs) {
      const t = this.requireTable(def);
      if (!tables.includes(t)) tables.push(t);
    }
    const key = tables
      .map((t) => t.def.id)
      .sort((a, b) => a - b)
      .join(',');
    const hit = this.queryCache.get(key);
    if (hit && hit.version === this.structureVersion) return hit.ids;
    let smallest = tables[0];
    for (const t of tables) if (t.rowCount < smallest.rowCount) smallest = t;
    const ids: number[] = [];
    for (let row = 0; row < smallest.rowCount; row++) {
      const eid = smallest.dense[row];
      let ok = true;
      for (let i = 1; i < tables.length; i++) {
        if (!tables[i].has(eid)) {
          ok = false;
          break;
        }
      }
      if (ok) ids.push(eid);
    }
    ids.sort((a, b) => a - b);
    const frozen = Object.freeze(ids);
    this.queryCache.set(key, { version: this.structureVersion, ids: frozen });
    return frozen;
  }

  // ================= 系统 / tick =================

  addSystem(def: EcsSystemDef): void {
    if (this.systems.some((s) => s.id === def.id)) throw new Error(`系统已存在：${def.id}`);
    this.systems.push(def);
    this.systemOrder = null;
  }

  systemIds(): readonly string[] {
    return this.systems.map((s) => s.id);
  }

  private resolveSystems(): EcsSystemDef[] {
    if (this.systemOrder) return this.systemOrder;
    const n = this.systems.length;
    const index = new Map<string, number>();
    for (let i = 0; i < n; i++) index.set(this.systems[i].id, i);
    const indeg = new Array<number>(n).fill(0);
    const dependents: number[][] = Array.from({ length: n }, () => []);
    for (let i = 0; i < n; i++) {
      const after = new Set(this.systems[i].after ?? []);
      for (const dep of after) {
        const j = index.get(dep);
        if (j === undefined) throw new Error(`系统 ${this.systems[i].id} 的 after 引用了不存在的系统：${dep}`);
        if (j === i) throw new Error(`系统 ${this.systems[i].id} 的 after 引用了自己`);
        indeg[i]++;
        dependents[j].push(i);
      }
    }
    const done = new Array<boolean>(n).fill(false);
    const out: EcsSystemDef[] = [];
    for (let step = 0; step < n; step++) {
      let pick = -1;
      for (let i = 0; i < n; i++) {
        if (!done[i] && indeg[i] === 0) {
          pick = i;
          break;
        }
      }
      if (pick === -1) {
        const cyclic = this.systems
          .filter((_, i) => !done[i])
          .map((s) => s.id)
          .join(', ');
        throw new Error(`系统依赖成环：${cyclic}`);
      }
      done[pick] = true;
      out.push(this.systems[pick]);
      for (const d of dependents[pick]) indeg[d]--;
    }
    this.systemOrder = out;
    return out;
  }

  tick(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    this.time += dt;
    this.tickCount += 1;
    this.flushInbox();
    for (const sys of this.resolveSystems()) {
      const r = sys.update?.(this, dt);
      if (r && typeof (r as Promise<void>).then === 'function') {
        throw new Error(`系统 ${sys.id} 是异步的：请用 tickAsync(dt)`);
      }
    }
  }

  async tickAsync(dt: number): Promise<void> {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error(`tick dt 必须是正的有限数：${dt}`);
    this.time += dt;
    this.tickCount += 1;
    this.flushInbox();
    for (const sys of this.resolveSystems()) await sys.update?.(this, dt);
  }

  run(seconds: number, dt = 1): void {
    const steps = Math.floor(seconds / dt + 1e-9);
    for (let i = 0; i < steps; i++) this.tick(dt);
  }

  // ================= 随机（无状态，顺序无关） =================

  rand(domain: string, ...keys: RandKey[]): number {
    return statelessRand(this.seed, this.tickCount, domain, keys);
  }

  randStream(domain: string, ...keys: RandKey[]): RandStream {
    return randStream(this.seed, this.tickCount, domain, keys);
  }

  // ================= 命令（记录进二进制命令日志） =================

  onCommand(type: string, handler: EcsCommandHandler): void {
    if (this.commandHandlers.has(type)) throw new Error(`命令已存在：${type}`);
    this.commandHandlers.set(type, handler);
  }

  command(type: string, args: Record<string, unknown> = {}): CommandRecord {
    const handler = this.commandHandlers.get(type);
    if (!handler) throw new Error(`未知命令：${type}`);
    const rec: CommandRecord = {
      tick: this.tickCount,
      seq: this.nextCommandSeq++,
      type,
      args: cloneArgs(args),
    };
    this._commandLog.push(rec);
    handler(this, rec.args);
    return rec;
  }

  /** 回放日志里的命令（不重新分配 seq；按原 seq 接续命令日志） */
  replayCommand(rec: CommandRecord): void {
    const handler = this.commandHandlers.get(rec.type);
    if (!handler) throw new Error(`未知命令：${rec.type}`);
    const copy: CommandRecord = { tick: rec.tick, seq: rec.seq, type: rec.type, args: cloneArgs(rec.args) };
    this._commandLog.push(copy);
    this.nextCommandSeq = Math.max(this.nextCommandSeq, rec.seq + 1);
    handler(this, copy.args);
  }

  commandLog(): readonly CommandRecord[] {
    return this._commandLog;
  }

  // ================= 跨分区消息（开放给插件的逻辑通信入口） =================

  onMessage(kind: string, handler: EcsMessageHandler): void {
    if (this.messageHandlers.has(kind)) throw new Error(`消息处理已存在：${kind}`);
    this.messageHandlers.set(kind, handler);
  }

  /** 发一条跨分区消息：写 outbox，由宿主/Cluster 在回合边界路由，下一回合开头投递给目标分区 */
  send(to: string, kind: string, data: unknown = null): void {
    this._outbox.push({ to, kind, data: cloneValue(data), seq: this.nextMessageSeq++ });
  }

  /** 宿主把路由好的消息投进 inbox；下一次 tick 开头按 inbox 顺序派发 */
  deliver(msg: EcsInMessage): void {
    this._inbox.push(msg);
  }

  deliverMany(msgs: readonly EcsInMessage[]): void {
    for (const m of msgs) this._inbox.push(m);
  }

  takeOutbox(): EcsOutMessage[] {
    return this._outbox.splice(0, this._outbox.length);
  }

  private flushInbox(): void {
    if (this._inbox.length === 0) return;
    const inbox = this._inbox.splice(0, this._inbox.length);
    for (const msg of inbox) {
      const h = this.messageHandlers.get(msg.kind);
      if (h) h(this, msg);
    }
  }

  // ================= 二进制快照 / 恢复 / 指纹 =================

  snapshotBinary(): Uint8Array {
    if (!isLittleEndianHost()) throw new Error('当前宿主不是小端字节序，ECS 二进制快照拒绝写入');
    const w = new ByteWriter(512);
    w.raw(ECS_SNAPSHOT_MAGIC);
    w.u16(ECS_SNAPSHOT_VERSION);
    w.u32(this.seed);
    w.u32(this.tickCount);
    w.f64(this.time);
    w.u32(this.nextEntityId);
    w.u32(this.nextCommandSeq);
    w.u32(this.nextMessageSeq);

    const live = this.aliveEntities();
    w.u32(live.length);
    for (const eid of live) w.u32(eid);

    w.u32(this.componentTables.length);
    for (const table of this.componentTables) {
      w.string(table.def.name);
      w.u16(table.def.fieldNames.length);
      for (const fn of table.def.fieldNames) {
        w.string(fn);
        w.u8(fieldTypeCode(table.def.fields[fn]));
      }
      w.u32(table.rowCount);
      for (let row = 0; row < table.rowCount; row++) w.u32(table.dense[row]);
      for (const col of table.columns) col.writeRaw(w, table.rowCount);
    }

    w.u32(this.resourceTables.length);
    for (const res of this.resourceTables) {
      w.string(res.def.name);
      w.u16(res.def.fieldNames.length);
      for (const fn of res.def.fieldNames) {
        w.string(fn);
        w.u8(fieldTypeCode(res.def.fields[fn]));
      }
      for (const col of res.columns) writeScalar(w, col.type, col.getValue(0));
    }

    w.u32(this._commandLog.length);
    for (const rec of this._commandLog) {
      w.u32(rec.tick);
      w.u32(rec.seq);
      w.string(rec.type);
      w.bytes(encodeValue(rec.args));
    }

    const checksum = fnv1a32(w.currentBytes());
    w.u32(checksum);
    return w.finish();
  }

  stateHash(): string {
    return hashBytes(this.snapshotBinary());
  }

  static fromBinary(
    bytes: Uint8Array,
    setup?: ((world: EcsWorld) => void) | readonly EcsModule[],
  ): EcsWorld {
    if (bytes.length < 8) throw new Error('ECS 快照太短');
    const bodyLen = bytes.length - 4;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const expected = dv.getUint32(bodyLen, true);
    const body = bytes.subarray(0, bodyLen);
    const actual = fnv1a32(body);
    if (actual !== expected) throw new Error('ECS 快照校验和不匹配（文件损坏或被截断）');

    const r = new ByteReader(body);
    const magic = r.raw(4);
    for (let i = 0; i < 4; i++) {
      if (magic[i] !== ECS_SNAPSHOT_MAGIC[i]) throw new Error('ECS 快照魔数不对（不是 IECS 文件）');
    }
    const version = r.u16();
    if (version !== ECS_SNAPSHOT_VERSION) throw new Error(`ECS 快照版本不支持：${version}`);
    const seed = r.u32();
    const tickCount = r.u32();
    const time = r.f64();
    const nextEntityId = r.u32();
    const nextCommandSeq = r.u32();
    const nextMessageSeq = r.u32();

    const world = new EcsWorld(seed);
    world.tickCount = tickCount;
    world.time = time;
    world.nextEntityId = nextEntityId;
    world.nextCommandSeq = nextCommandSeq;
    world.nextMessageSeq = nextMessageSeq;
    world.ensureAlive(nextEntityId);

    const liveCount = r.u32();
    for (let i = 0; i < liveCount; i++) {
      const eid = r.u32();
      world.ensureAlive(eid);
      world.alive[eid] = 1;
    }

    const compCount = r.u32();
    for (let i = 0; i < compCount; i++) {
      const name = r.string();
      const fieldCount = r.u16();
      const fields: Record<string, FieldType> = {};
      for (let j = 0; j < fieldCount; j++) {
        const fn = r.string();
        fields[fn] = fieldTypeFromCode(r.u8());
      }
      const def = world.defineComponent(name, fields);
      const table = world.requireTable(def);
      const rowCount = r.u32();
      const ids: number[] = new Array(rowCount);
      for (let j = 0; j < rowCount; j++) ids[j] = r.u32();
      table.restoreIds(ids);
      for (const col of table.columns) col.readRaw(r, rowCount);
    }

    const resCount = r.u32();
    const resValues: Array<{ col: FieldColumn; value: unknown }> = [];
    for (let i = 0; i < resCount; i++) {
      const name = r.string();
      const fieldCount = r.u16();
      const fields: Record<string, FieldType> = {};
      for (let j = 0; j < fieldCount; j++) {
        const fn = r.string();
        fields[fn] = fieldTypeFromCode(r.u8());
      }
      const def = world.defineResource(name, fields);
      const res = world.requireResource(def);
      for (const col of res.columns) resValues.push({ col, value: readScalar(r, col.type) });
    }

    const cmdCount = r.u32();
    for (let i = 0; i < cmdCount; i++) {
      const ctick = r.u32();
      const seq = r.u32();
      const type = r.string();
      const args = decodeValue(r.bytes()) as Record<string, unknown>;
      world._commandLog.push({ tick: ctick, seq, type, args });
    }
    r.expectEnd();
    world.structureVersion++;

    // setup 只应注册系统/命令/重新声明 schema（不要生成实体）；资源初始值在 setup 后按快照值覆盖
    if (typeof setup === 'function') setup(world);
    else if (setup) world.mountAll(setup as readonly EcsModule[]);
    for (const { col, value } of resValues) col.setValue(0, value);
    return world;
  }
}

function writeScalar(w: ByteWriter, type: FieldType, v: unknown): void {
  switch (type) {
    case 'f64':
      w.f64(Number(v));
      return;
    case 'i32':
      w.i32(Number(v) | 0);
      return;
    case 'u32':
      w.u32(Number(v) >>> 0);
      return;
    case 'u16':
      w.u16(Number(v));
      return;
    case 'u8':
      w.u8(Number(v));
      return;
    case 'bool':
      w.u8(v ? 1 : 0);
      return;
    case 'string':
      w.string(v === undefined || v === null ? '' : String(v));
      return;
  }
}

function readScalar(r: ByteReader, type: FieldType): unknown {
  switch (type) {
    case 'f64':
      return r.f64();
    case 'i32':
      return r.i32();
    case 'u32':
      return r.u32();
    case 'u16':
      return r.u16();
    case 'u8':
      return r.u8();
    case 'bool':
      return r.u8() !== 0;
    case 'string':
      return r.string();
  }
}