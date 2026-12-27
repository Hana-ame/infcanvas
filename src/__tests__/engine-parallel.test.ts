/**
 * engine-parallel.test.ts —— shard 内「按实体并行」：SystemDef.parallel/access 并发批次 + k.parallelForEach + NodeParallelExecutor。
 *
 * 钉住：
 *  - resolveBatches：相邻 parallel 系统读写不相交 → 同批并发；冲突 / 普通系统 → 另起批；parallel 缺 access 响亮抛错
 *  - 同批系统真的并发（Promise.all：一个 await 挂起时另一个已开跑）；同步 tick 遇到异步/并行系统抛错，提示 tickAsync
 *  - parallelForEach 内联：只读快照 + 每实体无状态随机流 entityRndStream(seed, tick, domain, eid) + 按 eid 升序合并 patch；
 *    $remove 删实体、改 id/kind 抛错、未注册任务抛错；同 seed 两次跑快照全等
 *  - NodeParallelExecutor（worker_threads 线程池）：与内联串行结果逐位一致（快照全等）
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  entityRndStream,
  Kernel,
  PATCH_REMOVE,
  type GameplayModule,
} from '../engine';
import { NodeParallelExecutor } from '../server/parallel-node';
import { createNeedsModules } from './helpers/needs-modules';

describe('SystemDef.parallel + access —— 声明式并发批次', () => {
  it('相邻 parallel 且读写不相交 → 同批；读对方写集 / 写冲突 / 普通系统 → 另起批；parallel 缺 access 抛错', () => {
    const k = Kernel.create({ seed: 1 });
    k.addSystem({ id: 's1', parallel: true, access: { writes: ['a'] }, update() {} });
    k.addSystem({ id: 's2', parallel: true, access: { reads: ['a'], writes: ['b'] }, update() {} }); // 读 s1 写的 a → 冲突
    k.addSystem({ id: 's3', parallel: true, access: { writes: ['c'] }, update() {} }); // 与 s2 不相交 → 同批
    k.addSystem({ id: 's4', update() {} }); // 普通系统 → 单独成批，并切断并发链
    k.addSystem({ id: 's5', parallel: true, access: { reads: ['c'] }, update() {} }); // s4 之后 → 新批
    expect(k.systemBatchIds()).toEqual([['s1'], ['s2', 's3'], ['s4'], ['s5']]);

    const k2 = Kernel.create({});
    k2.addSystem({ id: 'bad', parallel: true, update() {} });
    expect(() => k2.systemBatchIds()).toThrow(/access/);

    // 写冲突（都写同一资源）不能同批
    const k3 = Kernel.create({});
    k3.addSystem({ id: 'w1', parallel: true, access: { writes: ['x'] }, update() {} });
    k3.addSystem({ id: 'w2', parallel: true, access: { writes: ['x'] }, update() {} });
    expect(k3.systemBatchIds()).toEqual([['w1'], ['w2']]);
  });

  it('同批系统真的并发跑（Promise.all）；批内全部完成才轮到下一批', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let gateFired = false;
    const k = Kernel.create({ seed: 1 });
    k.addSystem({
      id: 'p1',
      parallel: true,
      access: { writes: ['a'] },
      async update() {
        order.push('p1.start');
        await gate;
        gateFired = true;
        order.push('p1.end');
      },
    });
    k.addSystem({
      id: 'p2',
      parallel: true,
      access: { writes: ['b'] },
      async update() {
        order.push('p2.start');
        releaseFirst();
        order.push('p2.end');
      },
    });
    k.addSystem({
      id: 'after',
      after: ['p1', 'p2'],
      update() {
        order.push('after');
      },
    });
    await k.tickAsync(1);
    // p1 挂起时 p2 已经开跑并放行 p1 → 并发成立；after 在两者都结束后才跑
    expect(order).toEqual(['p1.start', 'p2.start', 'p2.end', 'p1.end', 'after']);
    expect(gateFired).toBe(true);
  });

  it('同步 tick 遇到异步 / parallel 系统 → 响亮抛错并提示 tickAsync', () => {
    const k = Kernel.create({});
    k.addSystem({ id: 'async.sys', async update() {} });
    expect(() => k.tick(1)).toThrow(/tickAsync/);

    const k2 = Kernel.create({});
    k2.addSystem({
      id: 'par.sys',
      parallel: true,
      access: { writes: ['a'] },
      async update() {
        await Promise.resolve();
      },
    });
    expect(() => k2.tick(1)).toThrow(/tickAsync/);
  });
});

describe('Kernel.parallelForEach —— 按实体并行（内联串行 = worker 并行的语义基线）', () => {
  it('只读快照 + 每实体无状态随机流 + 按 eid 升序合并 patch；同 seed 两次跑快照全等', async () => {
    const run = async () => {
      const k = Kernel.create({ seed: 7, modules: createNeedsModules() });
      k.command('spawnPawn', { n: 5 });
      await k.tickAsync(1);
      return k;
    };
    const k = await run();
    const pawns = k.entities('pawn');
    expect(pawns).toHaveLength(5);
    for (const e of pawns) {
      const r1 = entityRndStream(7, 1, 'needs.demo', e.id).next();
      const j1 = Math.floor(r1 * 1000) / 1000;
      expect(e.lastJitter).toBe(j1);
      expect(e.hunger as number).toBeCloseTo(100 - (0.5 + j1), 6);
    }
    await k.tickAsync(1); // tick=2：换新域（seed, tick）
    for (const e of pawns) {
      const r1 = entityRndStream(7, 1, 'needs.demo', e.id).next();
      const j1 = Math.floor(r1 * 1000) / 1000;
      const r2 = entityRndStream(7, 2, 'needs.demo', e.id).next();
      const j2 = Math.floor(r2 * 1000) / 1000;
      expect(e.lastJitter).toBe(j2);
      // hunger：两 tick 各减 rate × (0.5 + jitter)
      expect(e.hunger as number).toBeCloseTo(100 - (0.5 + j1) - (0.5 + j2), 6);
      // stamina：两 tick 各加 add(1) + rnd（needs.stamina 任务；同 domain 同 eid 的流与 decay 的 rnd 同值）
      expect(e.stamina as number).toBeCloseTo((1 + r1) + (1 + r2), 8);
    }

    const k2 = await run();
    await k2.tickAsync(1);
    expect(k2.snapshot()).toEqual(k.snapshot());
    expect(k2.stateHash()).toBe(k.stateHash());

    // 两个并行系统都声明写 'entity:pawn' → 写冲突 → 串行成两批（声明式并发的纪律）
    expect(k.systemBatchIds()).toEqual([['needs.decay.sys'], ['needs.stamina.sys']]);
  });

  it('$remove 删实体；patch 改 id/kind 抛错；未注册任务抛错；空集合返回 0', async () => {
    const harmful: GameplayModule = {
      id: 'harmful',
      parallelTasks: {
        killWeak: (e) => (Number(e.hp) <= 1 ? { [PATCH_REMOVE]: true } : { hp: Number(e.hp) - 1 }),
        bad: () => ({ id: 999 }),
      },
      setup(k: Kernel) {
        k.addSystem({
          id: 'harmful.sys',
          async update(kk) {
            await kk.parallelForEach('dummy', 'killWeak');
          },
        });
      },
    };
    const k = Kernel.create({ seed: 1, modules: [harmful] });
    const a = k.spawn('pawn', { hp: 2 });
    const b = k.spawn('pawn', { hp: 1 });
    const c = k.spawn('pawn', { hp: 5 });
    expect(await k.parallelForEach('pawn', 'killWeak')).toBe(3);
    expect(k.entity(b.id)).toBeUndefined(); // hp 1 → $remove
    expect(k.entity(a.id)!.hp).toBe(1);
    expect(k.entity(c.id)!.hp).toBe(4);
    expect(k.entities('pawn').map((e) => e.id)).toEqual([a.id, c.id]);

    await expect(k.parallelForEach('pawn', 'bad')).rejects.toThrow(/不能改实体字段：id/);
    await expect(k.parallelForEach('pawn', 'nope')).rejects.toThrow(/未注册/);
    expect(await k.parallelForEach('tree', 'killWeak')).toBe(0);
  });
});

describe('NodeParallelExecutor —— worker_threads 线程池按实体并行', () => {
  const needsEntry = fileURLToPath(new URL('./helpers/needs-modules.ts', import.meta.url));

  it('多 worker 并行跑与内联串行逐位一致（快照全等）；worker 侧任务错误会传回主线程', async () => {
    const inlineK = Kernel.create({ seed: 33, modules: createNeedsModules() });
    const executor = await NodeParallelExecutor.create({ size: 2, modulesEntry: needsEntry });
    try {
      const workerK = Kernel.create({ seed: 33, modules: createNeedsModules(), executor });
      for (const k of [inlineK, workerK]) k.command('spawnPawn', { n: 9 });
      for (let i = 0; i < 4; i++) {
        await inlineK.tickAsync(0.5);
        await workerK.tickAsync(0.5);
      }
      expect(workerK.stateHash()).toBe(inlineK.stateHash());
      expect(workerK.snapshot()).toEqual(inlineK.snapshot());
      expect(workerK.entities('pawn').map((e) => e.id)).toEqual(inlineK.entities('pawn').map((e) => e.id));
      // 每个 pawn 的数值确实被 worker 算过（不是空跑）
      expect(workerK.entities('pawn').every((e) => typeof e.lastJitter === 'number')).toBe(true);

      await expect(
        executor.run({ taskId: 'nope', seed: 1, tick: 1, domain: 'x', entities: [{ id: 1, kind: 'pawn' }], params: null }),
      ).rejects.toThrow(/未注册/);
      await expect(executor.run({ taskId: 'needs.decay', seed: 1, tick: 1, domain: 'x', entities: [], params: null })).resolves.toEqual([]);
    } finally {
      await executor.terminate();
    }
  });

  it('terminate 之后 run 响亮抛错', async () => {
    const executor = await NodeParallelExecutor.create({ size: 1, modulesEntry: needsEntry });
    await executor.terminate();
    await expect(
      executor.run({ taskId: 'needs.decay', seed: 1, tick: 1, domain: 'x', entities: [{ id: 1, kind: 'pawn', hunger: 1 }], params: {} }),
    ).rejects.toThrow(/已关闭/);
  });
});