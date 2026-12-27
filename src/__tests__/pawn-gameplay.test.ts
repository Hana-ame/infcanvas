/**
 * pawn-gameplay.test.ts —— 棋子生命周期基座（src/gameplays/pawn）契约测试。
 *
 * 钉住：
 *  - spawnPawn：k.spawn('pawn') → enroll 进抽卡 → 按注册序跑 addSpawnHook（钩子里已能拿到账本）
 *  - 命令 spawnPawn（服务器 / Sequencer 白名单）走同一个 spawnPawn
 *  - despawnPawn / k.despawn：card-draw 的 onDespawn 钩子清账本（不留僵尸数据）
 *  - 模块 requires：pawn 依赖 card-draw；needs 依赖 card-draw + pawn
 */
import { describe, expect, it } from 'vitest';
import { Kernel } from '../engine';
import { createCardDrawModule, getCardDraw } from '../gameplays/card-draw';
import { createPawnModule, getPawn } from '../gameplays/pawn';

function make() {
  const k = Kernel.create({ seed: 4, modules: [createCardDrawModule(), createPawnModule()] });
  return { k, cd: getCardDraw(k), pawn: getPawn(k) };
}

describe('gameplays/pawn —— 棋子生命周期基座', () => {
  it('spawnPawn：默认叫「鼠」、字段可覆盖、自动 enroll 进抽卡；addSpawnHook 按注册序在 enroll 之后跑', () => {
    const { k, cd, pawn } = make();
    const order: string[] = [];
    pawn.addSpawnHook((actor) => {
      order.push('h1');
      actor.tag = 't1';
    });
    pawn.addSpawnHook((actor) => {
      order.push('h2');
      expect(cd.actor(actor.id)).toBeDefined(); // 钩子跑的时候抽卡账本已经建好
    });

    const e = pawn.spawnPawn();
    expect(e.kind).toBe('pawn');
    expect(e.name).toBe('鼠');
    expect(e.tag).toBe('t1');
    expect(order).toEqual(['h1', 'h2']);
    expect(cd.actor(e.id)).toBeDefined();

    const e2 = pawn.spawnPawn({ name: '阿灰', color: 'gray' });
    expect(e2.name).toBe('阿灰');
    expect(e2.color).toBe('gray');
    expect(pawn.pawns().map((p) => p.id)).toEqual([e.id, e2.id]);
  });

  it('命令 spawnPawn：args 直接当字段（服务器 / Sequencer 白名单命令）', () => {
    const { k, pawn } = make();
    k.command('spawnPawn', { name: '命令鼠', needs: { food: 66 } });
    const list = pawn.pawns();
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('命令鼠');
    expect(list[0].needs).toEqual({ food: 66 });
  });

  it('despawnPawn：销毁棋子并清掉抽卡账本；不存在的 id 返回 false', () => {
    const { k, cd, pawn } = make();
    const e = pawn.spawnPawn({ name: '短命' });
    expect(cd.actor(e.id)).toBeDefined();
    expect(pawn.despawnPawn(e.id)).toBe(true);
    expect(k.entity(e.id)).toBeUndefined();
    expect(cd.actor(e.id)).toBeUndefined();
    expect(pawn.pawns()).toEqual([]);
    expect(pawn.despawnPawn(e.id)).toBe(false);
  });

  it('插件独立：pawn 不 requires 别的玩法；倒序挂 card-draw 也能自动 enroll（引擎信号）', () => {
    const mod = createPawnModule();
    expect(mod.requires ?? []).toEqual([]);
    const k = Kernel.create({ seed: 1, modules: [mod, createCardDrawModule()] }); // 故意倒序给
    expect(k.moduleIds()).toContain('pawn');
    expect(getPawn(k).pawns()).toEqual([]);
    const e = getPawn(k).spawnPawn();
    expect(getCardDraw(k).actor(e.id)).toBeDefined(); // card-draw 订阅 SIGNAL.pawnSpawned → enroll
  });
});