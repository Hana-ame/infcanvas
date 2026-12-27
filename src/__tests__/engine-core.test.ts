/**
 * engine-core.test.ts —— 统一逻辑引擎（src/engine）的契约测试。
 *
 * 钉住的是「统一」本身：
 *  - 模块 requires 拓扑装配、系统 after 拓扑执行序（稳定）
 *  - 命令 / 时钟 / 日志 / 实体
 *  - 确定性 + JSON 快照往返续跑（state 里不许有不可序列化的东西）
 *  - 边界：engine 不 import 任何玩法或旧 sim；card-draw 只 import 引擎（「只做抽卡」的静态证据）
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Kernel, type GameplayModule } from '../engine';

const SRC = fileURLToPath(new URL('..', import.meta.url));

describe('engine/kernel —— 统一逻辑引擎', () => {
  it('模块 requires 拓扑：依赖先 setup，同层保持输入顺序', () => {
    const mounted: string[] = [];
    const mk = (id: string, requires?: string[]): GameplayModule => ({
      id,
      requires,
      setup() {
        mounted.push(id);
      },
    });
    Kernel.create({ seed: 1, modules: [mk('c', ['a']), mk('b', ['a']), mk('a')] });
    expect(mounted).toEqual(['a', 'c', 'b']);
  });

  it('模块装配的响亮失败：缺依赖 / 重复 id / 成环', () => {
    expect(() => Kernel.create({ modules: [{ id: 'x', requires: ['nope'], setup() {} }] })).toThrow(/nope/);
    expect(() => Kernel.create({ modules: [{ id: 'x', setup() {} }, { id: 'x', setup() {} }] })).toThrow(/重复/);
    expect(() =>
      Kernel.create({
        modules: [
          { id: 'a', requires: ['b'], setup() {} },
          { id: 'b', requires: ['a'], setup() {} },
        ],
      }),
    ).toThrow(/成环/);
  });

  it('系统按 after 拓扑排序；同层按注册序；首个 tick 才解析（可跨模块按 id 引用）', () => {
    const seen: string[] = [];
    const k = Kernel.create({ seed: 1 });
    k.addSystem({
      id: 'a',
      after: ['b'],
      update: () => {
        seen.push('a');
      },
    });
    k.addSystem({
      id: 'b',
      update: () => {
        seen.push('b');
      },
    });
    k.addSystem({
      id: 'c',
      update: () => {
        seen.push('c');
      },
    });
    k.tick(1);
    expect(seen).toEqual(['b', 'a', 'c']);
    k.tick(1);
    expect(seen).toEqual(['b', 'a', 'c', 'b', 'a', 'c']);
  });

  it('系统 after 引用不存在 / 成环 / 自引用 → 首个 tick 抛错', () => {
    const k = Kernel.create({});
    k.addSystem({ id: 'x', after: ['ghost'], update: () => {} });
    expect(() => k.tick(1)).toThrow(/ghost/);

    const k2 = Kernel.create({});
    k2.addSystem({ id: 'x', after: ['y'], update: () => {} });
    k2.addSystem({ id: 'y', after: ['x'], update: () => {} });
    expect(() => k2.tick(1)).toThrow(/成环/);

    const k3 = Kernel.create({});
    k3.addSystem({ id: 'x', after: ['x'], update: () => {} });
    expect(() => k3.tick(1)).toThrow(/自己/);
  });

  it('tick 推进 time；command 派发；log 带时间戳；未知/重复命令响亮抛错', () => {
    const k = Kernel.create({ seed: 7 });
    k.onCommand('say', (kk, args) => kk.log(String(args.text)));
    expect(() => k.command('nope')).toThrow(/未知命令/);
    expect(() => k.onCommand('say', () => {})).toThrow(/已存在/);
    k.tick(2);
    k.command('say', { text: 'hi' });
    expect(k.state.time).toBe(2);
    expect(k.state.log).toEqual([{ time: 2, text: 'hi' }]);
  });

  it('实体：id 单调不复用、kind 过滤保序、despawn 后查不到、引擎字段不被 fields 覆盖', () => {
    const k = Kernel.create({ seed: 1 });
    const a = k.spawn('pawn', { name: '鼠1' });
    const b = k.spawn('pawn', { name: '鼠2' });
    const c = k.spawn('tree', { hp: 5 });
    expect([a.id, b.id, c.id]).toEqual([1, 2, 3]);
    expect(k.entities('pawn').map((e) => e.name)).toEqual(['鼠1', '鼠2']);
    expect(k.entities().length).toBe(3);
    expect(k.despawn(b.id)).toBe(true);
    expect(k.despawn(b.id)).toBe(false);
    expect(k.entity(b.id)).toBeUndefined();
    expect(k.entities('pawn').map((e) => e.name)).toEqual(['鼠1']);
    expect(k.spawn('pawn').id).toBe(4);
    const sneaky = k.spawn('pawn', { id: 999, kind: 'fake' });
    expect(sneaky.id).toBe(5);
    expect(sneaky.kind).toBe('pawn');
  });

  it('模块持久状态岛 slice：init 只跑一次，跟着 snapshot 走', () => {
    const k = Kernel.create({ seed: 1 });
    let inits = 0;
    const a = k.slice<{ n: number }>('s', () => {
      inits++;
      return { n: 0 };
    });
    a.n = 42;
    const b = k.slice<{ n: number }>('s', () => {
      inits++;
      return { n: 0 };
    });
    expect(inits).toBe(1);
    expect(b.n).toBe(42);
    const restored = Kernel.fromSnapshot(k.snapshot(), []);
    expect(restored.slice<{ n: number }>('s', () => ({ n: 0 })).n).toBe(42);
  });

  it('确定性：同 seed 同历史；JSON 快照往返后与不间断运行逐字相同', () => {
    const mk = (): GameplayModule => ({
      id: 'roll',
      setup(k) {
        k.addSystem({
          id: 'roll.sys',
          update(kk) {
            kk.log(`t=${kk.state.time} r=${kk.rng().toFixed(9)}`);
          },
        });
      },
    });
    const a = Kernel.create({ seed: 123, modules: [mk()] });
    a.run(5, 1);
    const b = Kernel.create({ seed: 123, modules: [mk()] });
    b.run(5, 1);
    expect(b.state.log).toEqual(a.state.log);

    const c = Kernel.create({ seed: 123, modules: [mk()] });
    c.run(3, 1);
    const snap = JSON.parse(JSON.stringify(c.snapshot()));
    const d = Kernel.fromSnapshot(snap, [mk()]);
    d.run(2, 1);
    expect(d.state.log).toEqual(a.state.log);
    expect(d.state.time).toBe(a.state.time);
    expect(d.snapshot()).toEqual(a.snapshot());
  });

  it('边界：engine 只 import 自己目录；抽卡玩法只 import 引擎/公共契约（不摸旧 sim / mods / 别的玩法）', () => {
    const engineDir = join(SRC, 'engine');
    for (const f of readdirSync(engineDir).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(join(engineDir, f), 'utf8');
      const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
      for (const imp of imports) {
        expect(imp.startsWith('./')).toBe(true);
      }
    }
    const cdSrc = readFileSync(join(SRC, 'gameplays', 'card-draw', 'index.ts'), 'utf8');
    const cdImports = [...cdSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(cdImports.length).toBeGreaterThan(0);
    for (const imp of cdImports) {
      expect(imp === '../../engine' || imp === '../contracts' || imp.startsWith('./')).toBe(true);
    }
  });
});