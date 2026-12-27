import { describe, expect, it } from 'vitest';
import { Cluster, Kernel, statelessRand, type GameplayModule } from '../engine';

// ============ k.rand：无状态计数器式随机 ============

describe('Kernel.rand —— 无状态计数器式随机（并行安全）', () => {
  it('同 (seed, tick, domain, keys) 必同值，与调用顺序无关；不共享游标', () => {
    const a = Kernel.create({ seed: 42 });
    const b = Kernel.create({ seed: 42 });
    const x1 = a.rand('card-draw', 7);
    const y1 = a.rand('card-draw', 8);
    // 反向顺序调用：值不变
    const y2 = b.rand('card-draw', 8);
    const x2 = b.rand('card-draw', 7);
    expect(x2).toBe(x1);
    expect(y2).toBe(y1);
    expect(x1).not.toBe(y1);
    // 只调一次 y：不受「之前有没有调过 x」影响
    const c = Kernel.create({ seed: 42 });
    expect(c.rand('card-draw', 8)).toBe(y1);
    // 不同 domain / seed / tick 都是不同流
    expect(a.rand('other', 7)).not.toBe(x1);
    expect(Kernel.create({ seed: 43 }).rand('card-draw', 7)).not.toBe(x1);
    expect(a.state.tick).toBe(0);
    a.tick(1);
    expect(a.state.tick).toBe(1);
    expect(a.rand('card-draw', 7)).not.toBe(x1);
  });

  it('不推进 state.rng（与单流 rng() 互不干扰）；statelessRand 是同一函数的直调口', () => {
    const k = Kernel.create({ seed: 5 });
    const rng0 = k.state.rng;
    const v = k.rand('x', 1);
    k.randStream('x', 1).next();
    expect(k.state.rng).toBe(rng0);
    expect(statelessRand(5, 0, 'x', [1])).toBe(v);
  });

  it('randStream：同参数新流逐值一致，counter 依次递增', () => {
    const k = Kernel.create({ seed: 7 });
    const s1 = k.randStream('loot', 'pawn', 3);
    const s2 = k.randStream('loot', 'pawn', 3);
    const v = [s1.next(), s1.next(), s1.next()];
    expect([s2.next(), s2.next(), s2.next()]).toEqual(v);
    expect(v[0]).toBe(statelessRand(7, 0, 'loot', ['pawn', 3], 0));
    expect(v[1]).toBe(statelessRand(7, 0, 'loot', ['pawn', 3], 1));
    expect(new Set(v).size).toBe(3);
    // 流被 tick 冻结：tick 推进后老流还取旧 tick 的域，新流换域
    k.tick(1);
    expect(s1.next()).toBe(statelessRand(7, 0, 'loot', ['pawn', 3], 3));
    expect(k.randStream('loot', 'pawn', 3).next()).not.toBe(v[0]);
  });

  it('分布：10 桶 × 2000 抽样，各桶落在 120–280（期望 200）', () => {
    const k = Kernel.create({ seed: 9 });
    const buckets = new Array<number>(10).fill(0);
    for (let i = 0; i < 2000; i++) buckets[Math.floor(k.rand('dist', i) * 10)]++;
    for (const n of buckets) {
      expect(n).toBeGreaterThan(120);
      expect(n).toBeLessThan(280);
    }
  });

  it('对快照稳定：fromSnapshot 后同 tick 同参数取到同值', () => {
    const k = Kernel.create({ seed: 11 });
    k.tick(1);
    k.tick(1);
    const v = k.rand('world', 'chunk', 3, 4);
    const restored = Kernel.fromSnapshot(k.snapshot(), []);
    expect(restored.state.tick).toBe(2);
    expect(restored.state.seed).toBe(11);
    expect(restored.rand('world', 'chunk', 3, 4)).toBe(v);
  });
});

// ============ Cluster：跨 shard 消息 / 命令 / 快照 ============

/** 两个 shard 互发：A 每 tick 发 ping(n=当 tick)；B 收到即回 pong(n)；A 记 pong 日志 */
function pingPongModules(): { a: GameplayModule; b: GameplayModule } {
  const a: GameplayModule = {
    id: 'ping.a',
    setup(k) {
      k.onMessage('pong', (kk, m) => kk.log(`A<-pong n=${(m.data as { n: number }).n} tick=${kk.state.tick}`));
      k.addSystem({
        id: 'ping.a.sys',
        update(kk) {
          kk.send('B', 'ping', { n: kk.state.tick });
        },
      });
    },
  };
  const b: GameplayModule = {
    id: 'ping.b',
    setup(k) {
      k.onMessage('ping', (kk, m) => {
        const n = (m.data as { n: number }).n;
        kk.log(`B<-ping n=${n} tick=${kk.state.tick}`);
        kk.send('A', 'pong', { n });
      });
      k.addSystem({ id: 'ping.b.sys', update() {} });
    },
  };
  return { a, b };
}

function makePingPong(order: 'ab' | 'ba' = 'ab', seed = 1): Cluster {
  const { a, b } = pingPongModules();
  const shards = order === 'ab'
    ? [{ id: 'A', modules: [a] }, { id: 'B', modules: [b] }]
    : [{ id: 'B', modules: [b] }, { id: 'A', modules: [a] }];
  return Cluster.create({ seed, shards });
}

describe('Cluster —— 跨 shard 消息', () => {
  it('消息下一 tick 投递（dueTick = T+1），并在该 tick 开头消费', () => {
    const c = makePingPong();
    for (let i = 0; i < 4; i++) c.tick(1);
    const a = c.kernel('A');
    const b = c.kernel('B');
    expect(b.state.log.map((e) => e.text)).toEqual([
      'B<-ping n=1 tick=2',
      'B<-ping n=2 tick=3',
      'B<-ping n=3 tick=4',
    ]);
    expect(a.state.log.map((e) => e.text)).toEqual([
      'A<-pong n=1 tick=3',
      'A<-pong n=2 tick=4',
    ]);
    // 日志的 time 也按 shard 自己的时钟走（time = tick * dt）
    expect(b.state.log[0].time).toBe(2);
    // tick 结束 outbox 已路由清空；在途消息挂在 pending 里等下个 tick
    expect(a.state.outbox).toEqual([]);
    expect(b.state.outbox).toEqual([]);
    expect(a.state.inbox).toEqual([]);
    expect(b.state.inbox).toEqual([]);
    const snap = c.snapshot();
    expect(snap.tick).toBe(4);
    expect(snap.pending.B).toEqual([{ from: 'A', fromEpoch: 0, toEpoch: 0, kind: 'ping', data: { n: 4 }, seq: 3 }]);
    expect(snap.pending.A).toEqual([{ from: 'B', fromEpoch: 0, toEpoch: 0, kind: 'pong', data: { n: 3 }, seq: 2 }]);
  });

  it('同一目标 inbox 按 (from, seq) 排序，与 shard 注册/执行顺序无关', () => {
    const mkSender = (label: string): GameplayModule => ({
      id: `sender.${label}`,
      setup(k) {
        k.addSystem({
          id: `sender.${label}.sys`,
          update(kk) {
            kk.send('T', 'tick', { label });
          },
        });
      },
    });
    const target: GameplayModule = {
      id: 'target',
      setup(k) {
        k.onMessage('tick', (kk, m) => kk.log(`${m.from}:${(m.data as { label: string }).label}#${m.seq}`));
      },
    };
    const c = Cluster.create({
      seed: 3,
      shards: [
        { id: 'Z', modules: [mkSender('z')] },
        { id: 'T', modules: [target] },
        { id: 'M', modules: [mkSender('m')] },
      ],
    });
    c.tick(1);
    c.tick(1);
    expect(c.shardIds).toEqual(['M', 'T', 'Z']);
    expect(c.kernel('T').state.log.map((e) => e.text)).toEqual(['M:m#0', 'Z:z#0']);
  });

  it('无 handler 的 kind 静默忽略（inbox 仍清空）；onMessage 重复注册抛错；发给未知 shard 抛错', () => {
    const ignore = Cluster.create({
      seed: 1,
      shards: [
        {
          id: 'A',
          modules: [{
            id: 'a',
            setup(k) {
              k.addSystem({ id: 'a.sys', update(kk) { kk.send('B', 'mystery', 1); } });
            },
          }],
        },
        {
          id: 'B',
          modules: [{
            id: 'b',
            setup(k) {
              k.addSystem({ id: 'b.sys', update() {} });
            },
          }],
        },
      ],
    });
    ignore.tick(1);
    ignore.tick(1);
    expect(ignore.kernel('B').state.log).toEqual([]);
    expect(ignore.kernel('B').state.inbox).toEqual([]);

    const dup = Kernel.create({ seed: 1 });
    dup.onMessage('x', () => {});
    expect(() => dup.onMessage('x', () => {})).toThrow(/消息处理已存在/);

    const bad = Cluster.create({
      seed: 1,
      shards: [{
        id: 'A',
        modules: [{
          id: 'a',
          setup(k) {
            k.addSystem({ id: 'a.sys', update(kk) { kk.send('missing', 'x', 1); } });
          },
        }],
      }],
    });
    expect(() => bad.tick(1)).toThrow(/未知 shard/);
  });
});

describe('Cluster —— 顺序无关、确定性与命令日志', () => {
  it('shard 传入顺序无关：[A,B] 与 [B,A] 同 seed 同 tick 数 → 终态逐字段一致；子种子由 id 派生', () => {
    const endState = (c: Cluster) => ({
      tick: c.currentTick,
      A: c.kernel('A').snapshot(),
      B: c.kernel('B').snapshot(),
      pending: c.snapshot().pending,
    });
    const run = (order: 'ab' | 'ba') => {
      const c = makePingPong(order, 5);
      for (let i = 0; i < 6; i++) c.tick(0.5);
      return endState(c);
    };
    expect(run('ba')).toEqual(run('ab'));
    expect(run('ab')).toEqual(run('ab'));
    // 子种子与顺序无关，且各 shard 不同
    const ab = makePingPong('ab', 5);
    const ba = makePingPong('ba', 5);
    expect(ba.kernel('A').state.seed).toBe(ab.kernel('A').state.seed);
    expect(ba.kernel('B').state.seed).toBe(ab.kernel('B').state.seed);
    expect(ab.kernel('A').state.seed).not.toBe(ab.kernel('B').state.seed);
  });

  it('命令：按 (tick, seq) 全序应用；target=* 广播；日志 append-only；过期/未知目标抛错', () => {
    const noteMod = (): GameplayModule => ({
      id: 'cmd.note',
      setup(k) {
        k.onCommand('note', (kk, args) => kk.log(`note:${String(args.v)}`));
      },
    });
    const c = Cluster.create({
      seed: 1,
      shards: [
        { id: 'A', modules: [noteMod()] },
        { id: 'B', modules: [noteMod()] },
      ],
    });
    // 乱序提交：同 tick 同 shard 先交 seq 2 再交 seq 1，再加一条广播和一条下 tick 的
    c.submit({ tick: 0, seq: 2, target: 'A', type: 'note', args: { v: 'two' } });
    c.submit({ tick: 0, seq: 1, target: 'A', type: 'note', args: { v: 'one' } });
    c.submit({ tick: 0, seq: 3, target: '*', type: 'note', args: { v: 'all' } });
    c.submit({ tick: 1, seq: 0, target: 'B', type: 'note', args: { v: 'next-tick' } });
    c.tick(1);
    expect(c.kernel('A').state.log.map((e) => e.text)).toEqual(['note:one', 'note:two', 'note:all']);
    expect(c.kernel('B').state.log.map((e) => e.text)).toEqual(['note:all']);
    c.tick(1);
    expect(c.kernel('B').state.log.map((e) => e.text)).toEqual(['note:all', 'note:next-tick']);
    expect(c.snapshot().commandLog.map((x) => `${x.tick}:${x.seq}:${x.target}:${String(x.args?.v)}`)).toEqual([
      '0:1:A:one',
      '0:2:A:two',
      '0:3:*:all',
      '1:0:B:next-tick',
    ]);
    // 早于当前 tick 的命令不能提交
    expect(() => c.submit({ tick: 0, seq: 9, target: 'A', type: 'note' })).toThrow(/tick/);
    // 未知目标 → tick 时响亮抛错
    c.submit({ tick: 2, seq: 0, target: 'NOPE', type: 'note' });
    expect(() => c.tick(1)).toThrow(/未知 shard/);
  });

  it('快照续跑：在途消息（pending）进快照，fromSnapshot 后与不中断的跑法完全一致', () => {
    const straight = makePingPong('ab', 12);
    for (let i = 0; i < 3; i++) straight.tick(1);
    const snap = straight.snapshot();
    for (let i = 0; i < 3; i++) straight.tick(1);

    const { a, b } = pingPongModules();
    const restored = Cluster.fromSnapshot(snap, [
      { id: 'A', modules: [a] },
      { id: 'B', modules: [b] },
    ]);
    expect(restored.currentTick).toBe(3);
    for (let i = 0; i < 3; i++) restored.tick(1);

    expect(restored.currentTick).toBe(6);
    expect(restored.kernel('A').snapshot()).toEqual(straight.kernel('A').snapshot());
    expect(restored.kernel('B').snapshot()).toEqual(straight.kernel('B').snapshot());
  });
});