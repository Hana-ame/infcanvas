/**
 * ecs-core.test.ts —— 真 ECS 内核原型（列式组件存储 + 系统管线 + 二进制快照/WAL/进程帧）契约测试。
 *
 * 钉住：
 *  - 实体只是编号；组件按字段列存 typed array；query 按组件签名缓存、despawn/remove 稀疏集 swap-remove；
 *  - 系统 after 拓扑 + 同步/异步 tick 纪律；命令进命令日志；资源表按字段类型存；
 *  - 无状态随机同 seed 同 tick 一致；
 *  - 二进制快照 IECS：魔数/校验和/损坏检测、往返字节逐位相等、读档续跑与直跑逐位一致（不经过 JSON）；
 *  - 二进制 WAL：命令+时钟条目追加、快照+WAL 恢复、崩溃截断尾部安全忽略；
 *  - 跨进程二进制帧：分片/粘包/值往返。
 */
import { describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EcsWorld,
  FrameDecoder,
  decodeValue,
  encodeFrame,
  encodeValue,
  encodeValueFrame,
  type ComponentDef,
  type ResourceDef,
} from '../engine';
import { EcsBinaryStore } from '../engine/ecs/storage';

interface SimDefs {
  Pos: ComponentDef;
  Vel: ComponentDef;
  Unit: ComponentDef;
  Stats: ResourceDef;
}

function registerSim(w: EcsWorld): SimDefs {
  const Pos = w.defineComponent('Pos', { x: 'f64', y: 'f64' });
  const Vel = w.defineComponent('Vel', { vx: 'f64', vy: 'f64' });
  const Unit = w.defineComponent('Unit', { hp: 'i32', team: 'string', alive: 'bool', level: 'u16' });
  const Stats = w.defineResource('Stats', { steps: 'u32', label: 'string', ratio: 'f64' });
  w.writeResource(Stats, { steps: 0, label: 'start', ratio: 1.5 });

  w.addSystem({
    id: 'move',
    update(ww, dt) {
      const pos = ww.table(Pos);
      const vel = ww.table(Vel);
      for (const eid of ww.query(Pos, Vel)) {
        const rp = pos.row(eid);
        const rv = vel.row(eid);
        pos.columns[0].setValue(rp, (pos.columns[0].getValue(rp) as number) + (vel.columns[0].getValue(rv) as number) * dt);
        pos.columns[1].setValue(rp, (pos.columns[1].getValue(rp) as number) + (vel.columns[1].getValue(rv) as number) * dt);
      }
      const st = ww.readResource(Stats);
      ww.writeResource(Stats, { steps: (st.steps as number) + 1 });
    },
  });
  w.addSystem({
    id: 'regen',
    after: ['move'],
    update(ww) {
      for (const eid of ww.query(Unit)) {
        const hp = (ww.table(Unit).getField(eid, 'hp') as number) + 1;
        ww.table(Unit).setField(eid, 'hp', hp);
      }
    },
  });
  w.onCommand('boost', (ww, args) => {
    const eid = Number(args.eid);
    if (!ww.hasComponent(eid, Vel)) return;
    const vel = ww.table(Vel);
    const old = vel.getField(eid, 'vx') as number;
    vel.setField(eid, 'vx', old + Number(args.dx ?? 1));
  });
  w.onCommand('hit', (ww, args) => {
    const eid = Number(args.eid);
    if (!ww.hasComponent(eid, Unit)) return;
    const unit = ww.table(Unit);
    const hp = (unit.getField(eid, 'hp') as number) - Number(args.dmg ?? 1);
    if (hp <= 0) ww.despawn(eid);
    else unit.setField(eid, 'hp', hp);
  });
  return { Pos, Vel, Unit, Stats };
}

function createSim(seed = 9) {
  const w = EcsWorld.create({ seed });
  const defs = registerSim(w);
  const a = w.spawn([
    [defs.Pos, { x: 0, y: 0 }],
    [defs.Vel, { vx: 2, vy: 1 }],
    [defs.Unit, { hp: 10, team: 'red', alive: true, level: 3 }],
  ] as Array<[ComponentDef, Record<string, unknown>]>);
  const b = w.spawn([
    [defs.Pos, { x: 5, y: 5 }],
    [defs.Vel, { vx: -1, vy: 0 }],
    [defs.Unit, { hp: 4, team: 'blue', alive: true, level: 1 }],
  ] as Array<[ComponentDef, Record<string, unknown>]>);
  return { w, defs, a, b };
}

describe('engine/ecs —— 真 ECS 内核原型', () => {
  it('组件列式存储 + 稀疏集 + 组件签名查询缓存', () => {
    const w = EcsWorld.create({ seed: 1 });
    const Pos = w.defineComponent('Pos', { x: 'f64', y: 'f64' });
    const Vel = w.defineComponent('Vel', { vx: 'f64', vy: 'f64' });
    const Unit = w.defineComponent('Unit', { hp: 'i32', team: 'string', alive: 'bool', level: 'u16' });
    const init = (pairs: Array<[ComponentDef, Record<string, unknown>]>) => w.spawn(pairs);

    const e1 = init([
      [Pos, { x: 1, y: 2 }],
      [Vel, { vx: 3, vy: 4 }],
      [Unit, { hp: 10, team: 'red', alive: true, level: 7 }],
    ]);
    const e2 = init([[Pos, { x: -5, y: 2.5 }]]);
    const e3 = w.spawn(); // 允许空实体（只有编号）

    expect([e1, e2, e3]).toEqual([1, 2, 3]);
    expect(w.isAlive(3)).toBe(true);
    expect(w.query(Pos)).toEqual([1, 2]);
    expect(w.query(Pos, Vel)).toEqual([1]);
    expect(w.query(Unit)).toEqual([1]);
    expect(w.aliveEntities()).toEqual([1, 2, 3]);

    // 列就是 typed array：热路径直接按行号读写，不用创建对象
    const posTable = w.table(Pos);
    const xs = w.column(Pos, 'x') as Float64Array;
    expect(xs).toBeInstanceOf(Float64Array);
    const row1 = posTable.row(e1);
    xs[row1] = 9.5;
    expect(posTable.getField(e1, 'x')).toBe(9.5);
    expect(posTable.get(e1)).toEqual({ x: 9.5, y: 2 });

    // 类型/默认值/字符串/bool 往返
    const unit = w.table(Unit);
    expect(unit.get(e1)).toEqual({ hp: 10, team: 'red', alive: true, level: 7 });
    unit.setField(e1, 'team', 'yellow');
    unit.setField(e1, 'alive', false);
    expect(unit.get(e1)).toEqual({ hp: 10, team: 'yellow', alive: false, level: 7 });
    expect(() => unit.set(e1, { nope: 1 })).toThrow(/没有字段/);

    // 查询缓存：结构没变返回同一个冻结数组；结构变了自动失效
    const q1 = w.query(Pos, Vel);
    expect(w.query(Pos, Vel)).toBe(q1);
    expect(Object.isFrozen(q1)).toBe(true);

    // 删组件 → 稀疏集 swap-remove：e2 还在 Pos，但不能有 Vel；再加回来
    w.addComponent(e2, Vel, { vx: 8, vy: 9 });
    expect(w.query(Pos, Vel)).toEqual([1, 2]);
    expect(w.removeComponent(e1, Vel)).toBe(true);
    expect(w.query(Pos, Vel)).toEqual([2]);
    expect(w.table(Vel).get(e2)).toEqual({ vx: 8, vy: 9 });

    // despawn 清掉全部组件；编号不复用
    expect(w.despawn(e2)).toBe(true);
    expect(w.despawn(e2)).toBe(false);
    expect(w.query(Pos)).toEqual([1]);
    expect(w.table(Vel).get(e2)).toBeUndefined();
    const e4 = w.spawn([[Pos, { x: 0, y: 0 }]]);
    expect(e4).toBe(4);
    expect(w.aliveEntities()).toEqual([1, 3, 4]);
    expect(() => w.addComponent(999, Pos, { x: 1, y: 1 })).toThrow(/不存在/);
  });

  it('系统 after 拓扑排序 / 重复与成环报错 / 异步系统要 tickAsync', async () => {
    const w = EcsWorld.create({ seed: 2 });
    const seen: string[] = [];
    w.addSystem({ id: 'c', update: () => void seen.push('c') });
    w.addSystem({ id: 'a', after: ['b'], update: () => void seen.push('a') });
    w.addSystem({ id: 'b', update: () => void seen.push('b') });
    w.tick(1);
    expect(seen).toEqual(['c', 'b', 'a']);
    w.tick(1);
    expect(seen).toEqual(['c', 'b', 'a', 'c', 'b', 'a']);
    expect(() => w.addSystem({ id: 'a' })).toThrow(/已存在/);

    const w2 = EcsWorld.create();
    w2.addSystem({ id: 'x', after: ['ghost'], update: () => {} });
    expect(() => w2.tick(1)).toThrow(/ghost/);
    const w3 = EcsWorld.create();
    w3.addSystem({ id: 'x', after: ['y'], update: () => {} });
    w3.addSystem({ id: 'y', after: ['x'], update: () => {} });
    expect(() => w3.tick(1)).toThrow(/成环/);

    const w4 = EcsWorld.create();
    let done = 0;
    w4.addSystem({
      id: 'async',
      update: async () => {
        await Promise.resolve();
        done++;
      },
    });
    expect(() => w4.tick(1)).toThrow(/异步/);
    const w5 = EcsWorld.create();
    let done5 = 0;
    w5.addSystem({
      id: 'async',
      update: async () => {
        await Promise.resolve();
        done5++;
      },
    });
    await w5.tickAsync(1);
    expect(done5).toBe(1);
    expect(w5.tickCount).toBe(1);
    void done;
  });

  it('命令日志 / 资源表 / 无状态随机确定性', () => {
    const { w, defs, a } = createSim(7);
    expect(w.readResource(defs.Stats)).toEqual({ steps: 0, label: 'start', ratio: 1.5 });
    expect(() => w.command('nope')).toThrow(/未知命令/);
    expect(() => w.onCommand('boost', () => {})).toThrow(/已存在/);

    const rec = w.command('boost', { eid: a, dx: 2.5 });
    expect(rec).toEqual({ tick: 0, seq: 0, type: 'boost', args: { eid: a, dx: 2.5 } });
    w.tick(1);
    expect(w.tickCount).toBe(1);
    expect(w.time).toBe(1);
    expect(w.readResource(defs.Stats)).toEqual({ steps: 1, label: 'start', ratio: 1.5 });
    expect(w.table(defs.Pos).get(a)).toEqual({ x: 4.5, y: 1 });
    expect(w.commandLog()).toHaveLength(1);
    expect(w.commandLog()[0]).toEqual(rec);

    // 同 seed / 同 tick / 同 domain+keys → 同随机值（与调用顺序无关）
    const s1 = createSim(123).w;
    const s2 = createSim(123).w;
    s1.tick(1);
    s2.tick(1);
    const seq1 = [s1.rand('spawn', 'wrath'), s1.rand('spawn', 'gluttony')];
    const seq2 = [s2.rand('spawn', 'wrath'), s2.rand('spawn', 'gluttony')];
    expect(seq1).toEqual(seq2);
    const streamA = s1.randStream('loot', 42);
    const streamB = s2.randStream('loot', 42);
    const first = [streamA.next(), streamA.next()];
    expect(first).toEqual([streamB.next(), streamB.next()]);
    expect(first[0]).toBe(s1.rand('loot', 42));
  });

  it('二进制快照：IECS 头、校验和、往返逐位相等、读档续跑 ≡ 直跑', () => {
    const { w: a0, defs } = createSim(33);
    const aId = 1;
    a0.command('boost', { eid: aId, dx: 1.5 });
    a0.tick(1);
    a0.command('hit', { eid: 2, dmg: 2 });
    a0.tick(1);

    const bytes = a0.snapshotBinary();
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe('IECS');
    expect(bytes.length).toBeGreaterThan(64);
    expect(a0.stateHash()).toMatch(/^[0-9a-f]{16}$/);

    // 读档：不跑 setup 也能拿到纯数据，但系统/命令要由 setup 重新注册
    const b0 = EcsWorld.fromBinary(bytes, registerSim);
    expect(b0.snapshotBinary()).toEqual(bytes);
    expect(b0.stateHash()).toBe(a0.stateHash());
    expect(b0.tickCount).toBe(2);
    expect(b0.time).toBe(2);
    expect(b0.query(defs.Pos, defs.Vel)).toEqual([1, 2]);
    expect(b0.readResource(defs.Stats)).toEqual({ steps: 2, label: 'start', ratio: 1.5 });
    expect(b0.commandLog()).toEqual(a0.commandLog());
    expect(b0.table(defs.Unit).get(1)).toEqual({ hp: 12, team: 'red', alive: true, level: 3 });

    // 继续跑：直跑 vs 读档续跑 逐位一致
    const advance = (w: EcsWorld) => {
      w.command('boost', { eid: 1, dx: -1 });
      w.command('hit', { eid: 2, dmg: 1 });
      w.tick(0.5);
      w.command('hit', { eid: 2, dmg: 99 }); // 第 2 只被打死 → despawn
      w.tick(0.5);
    };
    advance(a0);
    advance(b0);
    expect(b0.snapshotBinary()).toEqual(a0.snapshotBinary());
    expect(b0.stateHash()).toBe(a0.stateHash());
    expect(b0.commandLog().length).toBe(5);
    expect(b0.query(defs.Pos)).toEqual([1]);

    // 损坏检测：改一个 body 字节 / 截断末尾 → 校验和不匹配
    const bad = bytes.slice();
    bad[Math.floor(bad.length / 2)] ^= 0x5a;
    expect(() => EcsWorld.fromBinary(bad, registerSim)).toThrow(/校验和|损坏/);
    const cut = bytes.slice(0, bytes.length - 3);
    expect(() => EcsWorld.fromBinary(cut, registerSim)).toThrow(/校验和|损坏/);

    // schema 冲突 / 未知版本响亮失败
    const conflict = EcsWorld.fromBinary(bytes, () => {});
    expect(() => conflict.defineComponent('Pos', { x: 'i32', y: 'f64' })).toThrow(/schema/);
  });

  it('二进制 WAL：快照 + 追加日志恢复 ≡ 直跑；末尾半条记录安全忽略', () => {
    const dir = mkdtempSync(join(tmpdir(), 'infcanvas-ecs-'));
    try {
      const store = new EcsBinaryStore(dir);
      const sim = createSim(55);
      const live = sim.w;
      live.command('boost', { eid: 1, dx: 1 });
      live.tick(1);
      store.compact(live); // 基线快照；WAL 清空
      expect(store.wal.bytes()).toBe(0);

      const steps: Array<() => void> = [
        () => {
          store.appendCommand(live.command('boost', { eid: 1, dx: 0.5 }));
          live.tick(1);
          store.appendTick(1);
        },
        () => {
          store.appendCommand(live.command('hit', { eid: 2, dmg: 1 }));
          live.tick(0.25);
          store.appendTick(0.25);
        },
        () => {
          store.appendCommand(live.command('hit', { eid: 2, dmg: 50 }));
          live.tick(1);
          store.appendTick(1);
        },
        () => {
          store.appendCommand(live.command('boost', { eid: 1, dx: 4 }));
          live.tick(0.5);
          store.appendTick(0.5);
        },
      ];
      for (const step of steps) step();
      expect(store.wal.bytes()).toBeGreaterThan(20);

      const reloaded = store.loadOrCreate({ setup: registerSim });
      expect(reloaded.fromSnapshot).toBe(true);
      expect(reloaded.world.tickCount).toBe(live.tickCount);
      expect(reloaded.world.time).toBeCloseTo(live.time, 12);
      expect(reloaded.world.commandLog()).toEqual(live.commandLog());
      expect(reloaded.world.readResource(sim.defs.Stats)).toEqual(
        live.readResource(sim.defs.Stats),
      );
      expect(reloaded.world.stateHash()).toBe(live.stateHash());
      expect(reloaded.world.snapshotBinary()).toEqual(live.snapshotBinary());

      // 模拟崩溃：WAL 末尾追加半条未写完整记录 → 仍然按前面完整条目恢复成功
      appendFileSync(store.wal.file, new Uint8Array([0x40, 0, 0, 0, 0x01, 0x02]));
      const reloaded2 = store.loadOrCreate({ setup: registerSim });
      expect(reloaded2.world.stateHash()).toBe(live.stateHash());
      expect(reloaded2.world.commandLog()).toEqual(live.commandLog());

      // 压实后：WAL 归零，快照与当前状态一致，再读不重放旧命令
      store.compact(live);
      expect(store.wal.bytes()).toBe(0);
      const reloaded3 = store.loadOrCreate({ setup: registerSim });
      expect(reloaded3.world.snapshotBinary()).toEqual(live.snapshotBinary());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('跨进程二进制帧：值往返 / 粘包 / 任意分片 / 非法长度报错', () => {
    const value = { cmd: 'ttMove', unitId: 7, x: 2.5, ok: true, tags: ['a', undefined, null, -3] };
    const f1 = encodeValueFrame(3, 101, value);
    const f2 = encodeFrame(0, 102, new Uint8Array([1, 2, 3, 4]));

    // 一帧拆成 1 字节一片喂进去
    const dec1 = new FrameDecoder();
    const frames: ReturnType<FrameDecoder['push']> = [];
    for (let i = 0; i < f1.length; i++) frames.push(...dec1.push(f1.subarray(i, i + 1)));
    expect(frames).toHaveLength(1);
    expect(frames[0].channel).toBe(3);
    expect(frames[0].id).toBe(101);
    expect(decodeValue(frames[0].payload)).toEqual(value);
    expect(dec1.bufferedBytes).toBe(0);

    // 粘包：两帧拼在一起一次到，再混入半截第三帧
    const dec2 = new FrameDecoder();
    const merged = new Uint8Array(f1.length + f2.length);
    merged.set(f1, 0);
    merged.set(f2, f1.length);
    const got = dec2.push(merged);
    expect(got).toHaveLength(2);
    expect(got[1]).toEqual({ channel: 0, id: 102, payload: new Uint8Array([1, 2, 3, 4]) });
    expect(dec2.bufferedBytes).toBe(0);

    const partial = f2.subarray(0, 5);
    expect(dec2.push(partial)).toEqual([]);
    expect(dec2.bufferedBytes).toBe(5);
    expect(dec2.push(f2.subarray(5))).toHaveLength(1);

    // 非法长度（超上限）响亮报错
    const evil = new Uint8Array([0xff, 0xff, 0xff, 0x7f, 0, 0, 0, 0, 0]);
    expect(() => new FrameDecoder(1024).push(evil)).toThrow(/非法帧长度/);

    // 值编码纯二进制：不再能当 JSON 解析
    const bytes = encodeValue(value);
    expect(() => JSON.parse(new TextDecoder().decode(bytes))).toThrow();
    expect(decodeValue(bytes)).toEqual(value);
  });

  it('列存规模冒烟：2000 实体 60 tick 后二进制快照往返一致（热路径不建实体对象）', () => {
    const w = EcsWorld.create({ seed: 99 });
    const Pos = w.defineComponent('Pos', { x: 'f64', y: 'f64' });
    const Vel = w.defineComponent('Vel', { vx: 'f64', vy: 'f64' });
    const list: number[] = [];
    for (let i = 0; i < 2000; i++) {
      list.push(
        w.spawn([
          [Pos, { x: i, y: -i }],
          [Vel, { vx: 0.5, vy: 0.25 }],
        ] as Array<[ComponentDef, Record<string, unknown>]>),
      );
    }
    w.addSystem({
      id: 'move-all',
      update(ww, dt) {
        const pos = ww.table(Pos);
        const vel = ww.table(Vel);
        for (const eid of ww.query(Pos, Vel)) {
          const rp = pos.row(eid);
          const rv = vel.row(eid);
          pos.columns[0].setValue(rp, (pos.columns[0].getValue(rp) as number) + (vel.columns[0].getValue(rv) as number) * dt);
          pos.columns[1].setValue(rp, (pos.columns[1].getValue(rp) as number) + (vel.columns[1].getValue(rv) as number) * dt);
        }
      },
    });
    w.run(60, 1);
    expect(w.query(Pos, Vel)).toHaveLength(2000);
    const bytes = w.snapshotBinary();
    expect(bytes.length).toBeLessThan(2000 * 64); // 列式裸字节：2000 实体 × 4 个 f64 ≈ 64KB
    const copy = EcsWorld.fromBinary(bytes);
    expect(copy.snapshotBinary()).toEqual(bytes);
    expect(copy.table(Pos).get(1)).toEqual({ x: 0.5 * 60, y: 0.25 * 60 });
    expect(copy.table(Pos).get(2000)).toEqual({ x: 1999 + 0.5 * 60, y: -1999 + 0.25 * 60 });
  });
});