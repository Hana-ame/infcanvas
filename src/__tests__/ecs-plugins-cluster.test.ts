/**
 * ecs-plugins-cluster.test.ts —— ECS 玩法插件化（mount/API/信号/跨分区消息）+ 多分区集群 + 战棋组件式迁移。
 */
import { describe, expect, it } from 'vitest';
import {
  EcsCluster,
  EcsWorld,
  Kernel,
  compareEcsHashes,
  type EcsModule,
  type EcsWorld as EcsWorldType,
} from '../engine';
import { createTurnTacticsEcsModule, getTurnTacticsEcs, type TurnTacticsEcsUnit } from '../gameplays/turn-tactics/ecs';
import { createTurnTacticsModule, getTurnTactics, type TurnTacticsOptions } from '../gameplays/turn-tactics';

interface CounterRes {
  ticks: number;
  received: number;
  sum: number;
  value: number;
}

function counterModule(opts: { role?: 'sender' | 'receiver'; sendAtTick?: number; target?: string; amount?: number } = {}): EcsModule {
  return {
    id: 'counter',
    requires: [],
    setup(world: EcsWorld) {
      const RES = world.defineResource('counter', { ticks: 'u32', received: 'u32', sum: 'i32', value: 'i32' });
      world.onCommand('add', (w, args) => {
        const r = w.readResource(RES);
        w.writeResource(RES, { value: Number(r.value) + Number(args.n ?? 0) });
      });
      world.onMessage('inc', (w, msg) => {
        const r = w.readResource(RES);
        const data = (msg.data ?? {}) as { amount?: number };
        w.writeResource(RES, {
          received: Number(r.received) + 1,
          sum: Number(r.sum) + Number(data.amount ?? 0),
        });
      });
      world.addSystem({
        id: 'counter.tick',
        update(w: EcsWorldType) {
          const r = w.readResource(RES);
          const ticks = Number(r.ticks) + 1;
          w.writeResource(RES, { ticks });
          if (opts.role === 'sender' && ticks === (opts.sendAtTick ?? 1)) {
            w.send(opts.target ?? 'B', 'inc', { amount: opts.amount ?? 5 });
          }
        },
      });
      world.provide('counter', {
        get: () => world.readResource(RES) as unknown as CounterRes,
      });
    },
  };
}

function counterOf(cluster: EcsCluster, shard: string): CounterRes {
  return (cluster.world(shard).api<{ get: () => CounterRes }>('counter')).get();
}

function makeCounterShards() {
  return [
    { id: 'A', modules: [counterModule({ role: 'sender', sendAtTick: 1, target: 'B', amount: 5 })] },
    { id: 'B', modules: [counterModule({ role: 'receiver' })] },
  ];
}

function normalizeEcsUnits(units: readonly TurnTacticsEcsUnit[]) {
  return units
    .map((u) => ({
      id: u.id,
      team: u.team,
      x: u.x,
      y: u.y,
      hp: u.hp,
      maxHp: u.maxHp,
      atk: u.atk,
      move: u.move,
      range: u.range,
    }))
    .sort((a, b) => a.id - b.id);
}

function normalizeOldUnits(units: readonly Record<string, unknown>[]) {
  return units
    .map((u) => ({
      id: Number(u.id),
      team: String(u.team),
      x: Number(u.x),
      y: Number(u.y),
      hp: Number(u.hp),
      maxHp: Number(u.maxHp),
      atk: Number(u.atk),
      move: Number(u.move),
      range: Number(u.range),
    }))
    .sort((a, b) => a.id - b.id);
}

describe('ECS 插件装配：mount / requires 拓扑 / API / 信号 / 扩展点', () => {
  it('requires 拓扑排序、同层保持输入序；API/信号/扩展点开放给插件', () => {
    const events: string[] = [];
    const mk = (id: string, requires: string[] = []): EcsModule => ({
      id,
      requires,
      setup(w) {
        events.push('setup:' + id);
        w.provide(id, { id });
        w.onSignal('ping', () => id);
        w.extend('bars', { id });
      },
    });
    const world = EcsWorld.create({ seed: 3, modules: [mk('A', ['B']), mk('B' as string, []), mk('C')] });
    expect(events).toEqual(['setup:B', 'setup:A', 'setup:C']);
    expect(world.moduleIds()).toEqual(['B', 'A', 'C']);
    expect(world.hasModule('A')).toBe(true);
    expect(world.tryApi<{ id: string }>('A')?.id).toBe('A');
    expect(world.api<{ id: string }>('B').id).toBe('B');
    expect(world.signal('ping')).toEqual(['B', 'A', 'C']);
    expect(world.extensions<{ id: string }>('bars').map((x) => x.id)).toEqual(['B', 'A', 'C']);
    expect(() => world.provide('A', {})).toThrow(/api 重复提供/);
  });

  it('缺依赖 / 重复模块 / 依赖成环都响亮报错', () => {
    const mk = (id: string, requires: string[] = []): EcsModule => ({ id, requires, setup() {} });
    expect(() => EcsWorld.create({ modules: [mk('A', ['missing'])] })).toThrow(/不在模块清单/);
    expect(() => EcsWorld.create({ modules: [mk('A'), mk('A')] })).toThrow(/模块重复/);
    expect(() => EcsWorld.create({ modules: [mk('A', ['B']), mk('B', ['A'])] })).toThrow(/成环/);
  });

  it('快照恢复能按模块清单重新挂载（setup 重注册系统/命令/API）', () => {
    const world = EcsWorld.create({ seed: 9, modules: [counterModule({ role: 'receiver' })] });
    world.command('add', { n: 7 });
    const snap = world.snapshotBinary();
    const back = EcsWorld.fromBinary(snap, [counterModule({ role: 'receiver' })]);
    expect(back.snapshotBinary()).toEqual(snap);
    expect(back.moduleIds()).toEqual(['counter']);
    expect((back.api<{ get: () => CounterRes }>('counter')).get().value).toBe(7);
    back.command('add', { n: 3 });
    expect((back.api<{ get: () => CounterRes }>('counter')).get().value).toBe(10);
  });
});

describe('ECS 多分区集群（EcsCluster）：消息路由 / barrier / 二进制快照 / 命令', () => {
  it('跨分区消息在 tick 边界路由、下一 tick 开头投递；全局 tick barrier 对称', () => {
    const shards = makeCounterShards();
    const c = EcsCluster.create({ seed: 11, shards });
    expect(c.shardIds).toEqual(['A', 'B']);
    c.tick(1);
    expect(counterOf(c, 'A').ticks).toBe(1);
    expect(counterOf(c, 'B').ticks).toBe(1);
    expect(counterOf(c, 'B').sum).toBe(0); // 本 tick 才发出，下一 tick 才投递
    c.tick(1);
    expect(counterOf(c, 'B').sum).toBe(5);
    expect(counterOf(c, 'B').received).toBe(1);
    expect(c.tickCount).toBe(2);
  });

  it('二进制集群快照可从在途消息/待执行命令中间恢复并逐位续跑一致', () => {
    const shards = makeCounterShards();
    const direct = EcsCluster.create({ seed: 21, shards });
    direct.tick(1); // A 已发出消息 → pending 里挂着给 B 的消息
    const mid = direct.snapshotBinary();
    const resumed = EcsCluster.fromBinary(mid, shards);
    expect(compareEcsHashes(direct.hashes(), resumed.hashes())).toEqual({ ok: true, diffs: [] });

    // 两边都提交同样的命令（含广播），再各跑一 tick：既收跨分区消息，也应用命令
    direct.submit('B', 'add', { n: 2 });
    direct.submit('*', 'add', { n: 1 });
    resumed.submit('B', 'add', { n: 2 });
    resumed.submit('*', 'add', { n: 1 });
    direct.tick(1);
    resumed.tick(1);
    expect(counterOf(resumed, 'B').sum).toBe(5);
    expect(counterOf(resumed, 'B').received).toBe(1);
    expect(counterOf(resumed, 'B').value).toBe(3); // 2 + 广播 1
    expect(counterOf(resumed, 'A').value).toBe(1);
    expect(resumed.snapshotBinary()).toEqual(direct.snapshotBinary());
    expect(compareEcsHashes(resumed.hashes(), direct.hashes())).toEqual({ ok: true, diffs: [] });
  });

  it('两个同种子集群跑同样输入逐位一致；摘掉一个分区就会报缺分区', () => {
    const shards = makeCounterShards();
    const a = EcsCluster.create({ seed: 55, shards });
    const b = EcsCluster.create({ seed: 55, shards });
    for (const c of [a, b]) {
      c.tick(1);
      c.tick(1);
      c.submit('A', 'add', { n: 4 });
      c.tick(1);
    }
    expect(a.snapshotBinary()).toEqual(b.snapshotBinary());
    expect(() => EcsCluster.fromBinary(a.snapshotBinary(), [shards[0]])).toThrow(/未知分区/);
    const bad = a.snapshotBinary();
    bad[6] = bad[6] ^ 0xff;
    expect(() => EcsCluster.fromBinary(bad, shards)).toThrow(/校验和/);
  });
});

describe('gameplays/turn-tactics/ecs.ts —— 战棋插件的组件式（真 ECS）迁移', () => {
  function make(opts: TurnTacticsOptions = {}) {
    const world = EcsWorld.create({ seed: 31, modules: [createTurnTacticsEcsModule(opts)] });
    return { world, tt: getTurnTacticsEcs(world) };
  }

  function makeBoth(opts: TurnTacticsOptions = {}) {
    const k = Kernel.create({ seed: 31, modules: [createTurnTacticsModule(opts)] });
    const old = getTurnTactics(k);
    const world = EcsWorld.create({ seed: 31, modules: [createTurnTacticsEcsModule(opts)] });
    const tt = getTurnTacticsEcs(world);
    const assertSame = () => {
      expect(tt.state()).toEqual(old.state());
      expect(normalizeEcsUnits(tt.units())).toEqual(normalizeOldUnits(old.units() as unknown as readonly Record<string, unknown>[]));
    };
    return { k, old, world, tt, assertSame };
  }

  it('插件独立：requires 为空；初始 1 勇者 2 敌人；可走格按曼哈顿距离且不重叠', () => {
    expect(createTurnTacticsEcsModule().requires ?? []).toEqual([]);
    const { world, tt } = make();
    expect(world.moduleIds()).toEqual(['turn-tactics']);
    expect(tt.state()).toEqual({ round: 1, turn: 'player', winner: null });
    const hero = tt.hero()!;
    expect(hero.team).toBe('player');
    expect([hero.x, hero.y]).toEqual([0, 0]);
    expect(tt.units()).toHaveLength(3);
    expect(tt.units().filter((u) => u.team === 'enemy')).toHaveLength(2);
    const reach = tt.reachable(hero.id);
    expect(reach).toContainEqual({ x: 2, y: 0 });
    expect(reach).toContainEqual({ x: 0, y: 2 });
    expect(reach).toContainEqual({ x: 1, y: 1 });
    expect(reach).not.toContainEqual({ x: 0, y: 0 });
    expect(reach).not.toContainEqual({ x: 3, y: 0 });
    expect(reach).not.toContainEqual({ x: 5, y: 0 });
    expect(world.readResource(world.defineResource('ttRound', { round: 'u32', turn: 'string', winner: 'string' }))).toMatchObject({
      round: 1,
      turn: 'player',
      winner: '',
    });
  });

  it('与旧对象式战棋插件逐动作对拍：移动/敌方系统/攻击/胜负/重置/命令全部一致', () => {
    const { k, old, world, tt, assertSame } = makeBoth({ size: 4, playerHp: 20, playerAtk: 3, playerRange: 2, enemyHp: 3, enemyAtk: 0, enemyMove: 0, enemyRange: 1 });
    assertSame();
    const hero = tt.hero()!;
    const oldHero = old.hero()!;
    expect(hero.id).toBe(oldHero.id);

    expect(tt.move(hero.id, 9, 0)).toBe(old.move(oldHero.id, 9, 0));
    expect(tt.move(hero.id, 3, 0)).toBe(old.move(oldHero.id, 3, 0));
    assertSame();

    expect(tt.move(hero.id, 1, 0)).toBe(old.move(oldHero.id, 1, 0));
    expect(tt.state()).toMatchObject({ turn: 'enemy', round: 1 });
    expect(tt.move(hero.id, 1, 1)).toBe(false);
    assertSame();

    world.tick(1);
    k.tick(1);
    expect(tt.state()).toMatchObject({ turn: 'player', round: 2 });
    assertSame();

    world.command('ttMove', { unitId: hero.id, x: 2, y: 0 });
    k.command('ttMove', { unitId: oldHero.id, x: 2, y: 0 });
    assertSame();
    world.tick(1);
    k.tick(1);
    assertSame();

    const target = tt.units().find((u) => u.team === 'enemy' && u.x === 1 && u.y === 1) ?? tt.units().find((u) => u.team === 'enemy')!;
    const oldTarget = old.units().find((u) => u.id === target.id)!;
    expect(tt.attack(hero.id, target.id)).toBe(old.attack(oldHero.id, oldTarget.id as number));
    assertSame();

    world.command('ttReset', {});
    k.command('ttReset', {});
    assertSame();
    expect(tt.units()).toHaveLength(3);
  });

  it('击杀清场直接胜利、战后拒绝操作；被敌方打死判负；ttReset 恢复初始摆位', () => {
    const { world, tt } = make({ size: 3, playerHp: 20, playerAtk: 3, playerRange: 2, enemyHp: 3, enemyAtk: 0, enemyMove: 0, enemyRange: 1 });
    const hero = tt.hero()!;
    const enemies = tt.units().filter((u) => u.team === 'enemy');
    const near = enemies.find((e) => e.x === 2 && e.y === 0)!;
    const far = enemies.find((e) => e.x === 2 && e.y === 2)!;
    expect(tt.attack(hero.id, far.id)).toBe(false);
    expect(tt.attack(hero.id, near.id)).toBe(true);
    expect(tt.units().some((u) => u.id === near.id)).toBe(false);
    expect(tt.state()).toMatchObject({ turn: 'enemy', winner: null });
    world.tick(1);
    expect(tt.state()).toMatchObject({ turn: 'player', round: 2 });
    expect(tt.move(hero.id, 1, 1)).toBe(true);
    world.tick(1);
    expect(tt.attack(hero.id, far.id)).toBe(true);
    expect(tt.state()).toMatchObject({ turn: 'over', winner: 'player' });
    expect(tt.move(hero.id, 0, 1)).toBe(false);
    expect(tt.endTurn()).toBe(false);
    expect(tt.attack(hero.id, 123)).toBe(false);

    const lose = make({ size: 3, playerHp: 2, enemyAtk: 2, enemyMove: 2, enemyRange: 1, enemyHp: 5 });
    lose.world.command('ttEndTurn', {});
    expect(lose.tt.state().turn).toBe('enemy');
    lose.world.tick(1);
    expect(lose.tt.hero()).toBeUndefined();
    expect(lose.tt.state()).toMatchObject({ turn: 'over', winner: 'enemy' });
    lose.world.command('ttReset', {});
    expect(lose.tt.state()).toEqual({ round: 1, turn: 'player', winner: null });
    expect(lose.tt.units()).toHaveLength(3);
    expect([lose.tt.hero()!.x, lose.tt.hero()!.y]).toEqual([0, 0]);
  });

  it('确定性 + 二进制快照续跑逐位一致（setup 按模块清单重挂）', () => {
    const mk = () => [createTurnTacticsEcsModule({ size: 5, playerHp: 9, enemyAtk: 1 })];
    const step1 = (world: EcsWorldType) => {
      const tt = getTurnTacticsEcs(world);
      tt.move(tt.hero()!.id, 1, 0);
      world.tick(1);
    };
    const step2 = (world: EcsWorldType) => {
      const tt = getTurnTacticsEcs(world);
      tt.move(tt.hero()!.id, 2, 0);
      world.tick(1);
      tt.endTurn();
      world.tick(1);
    };
    const a = EcsWorld.create({ seed: 77, modules: mk() });
    step1(a);
    step2(a);
    const b = EcsWorld.create({ seed: 77, modules: mk() });
    step1(b);
    step2(b);
    expect(b.stateHash()).toBe(a.stateHash());
    expect(b.snapshotBinary()).toEqual(a.snapshotBinary());

    const c = EcsWorld.create({ seed: 77, modules: mk() });
    step1(c);
    const mid = c.snapshotBinary();
    const resumed = EcsWorld.fromBinary(mid, mk());
    expect(resumed.moduleIds()).toEqual(['turn-tactics']);
    step2(resumed);
    expect(resumed.stateHash()).toBe(a.stateHash());
    expect(resumed.snapshotBinary()).toEqual(a.snapshotBinary());
    expect(getTurnTacticsEcs(resumed).state()).toEqual(getTurnTacticsEcs(a).state());
  });
});