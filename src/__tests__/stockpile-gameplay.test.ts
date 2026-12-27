/**
 * stockpile-gameplay.test.ts —— 共享库存（src/gameplays/stockpile）契约测试。
 *
 * 钉住：
 *  - add / count / take（不够不扣）；非有限数 / 空 key 忽略
 *  - initial 选项只在 slice 首次创建时生效（快照续跑 / 副本重建不重复加）
 *  - 命令 addFood / addStock（服务器 / Sequencer 白名单命令）
 *  - needs 的食物账已委托给它（needs.food() / addFood ≡ stockpile.count('food') / add('food')）
 */
import { describe, expect, it } from 'vitest';
import { Kernel } from '../engine';
import { createCardDrawModule } from '../gameplays/card-draw';
import { createNeedsModule, getNeeds } from '../gameplays/needs';
import { createPawnModule } from '../gameplays/pawn';
import {
  STOCK_FOOD,
  STOCK_WOOD,
  createStockpileModule,
  getStockpile,
  type StockpileOptions,
} from '../gameplays/stockpile';

function make(opts?: StockpileOptions) {
  const k = Kernel.create({ seed: 2, modules: [createStockpileModule(opts)] });
  return { k, stock: getStockpile(k) };
}

describe('gameplays/stockpile —— 共享库存', () => {
  it('add / count / take：够才扣、不够不动；非有限数与空 key 忽略；没有的键 = 0', () => {
    const { stock } = make();
    expect(stock.count(STOCK_FOOD)).toBe(0);
    stock.add(STOCK_FOOD, 5);
    expect(stock.count(STOCK_FOOD)).toBe(5);
    stock.add(STOCK_FOOD, 0);
    stock.add(STOCK_FOOD, Number.NaN);
    stock.add('', 3);
    expect(stock.count(STOCK_FOOD)).toBe(5);
    expect(stock.take(STOCK_FOOD, 3)).toBe(true);
    expect(stock.count(STOCK_FOOD)).toBe(2);
    expect(stock.take(STOCK_FOOD, 3)).toBe(false);
    expect(stock.count(STOCK_FOOD)).toBe(2);
    stock.add(STOCK_FOOD, -2);
    expect(stock.count(STOCK_FOOD)).toBe(0);
  });

  it('initial 选项只在库存第一次创建时生效：读档（fromSnapshot）不重复加', () => {
    const mod = () => createStockpileModule({ initial: { [STOCK_FOOD]: 8, [STOCK_WOOD]: 3 } });
    const a = Kernel.create({ seed: 4, modules: [mod()] });
    expect(getStockpile(a).count(STOCK_FOOD)).toBe(8);
    expect(getStockpile(a).count(STOCK_WOOD)).toBe(3);
    const b = Kernel.fromSnapshot(a.snapshot(), [mod()]);
    expect(getStockpile(b).count(STOCK_FOOD)).toBe(8);
    expect(getStockpile(b).count(STOCK_WOOD)).toBe(3);
    expect(b.snapshot()).toEqual(a.snapshot());
  });

  it('命令 addFood / addStock：服务器 / Sequencer 的白名单命令', () => {
    const { k, stock } = make();
    k.command('addFood', { n: 7 });
    expect(stock.count(STOCK_FOOD)).toBe(7);
    k.command('addStock', { key: 'wood', n: 3 });
    expect(stock.count(STOCK_WOOD)).toBe(3);
    k.command('addFood', { n: 'bad' });
    k.command('addStock', { key: 123, n: 9 });
    expect(stock.count(STOCK_FOOD)).toBe(7);
    expect(stock.count(STOCK_WOOD)).toBe(3);
  });

  it('needs 的食物账委托给 stockpile：needs.food() / addFood 与 stockpile 共享同一本账', () => {
    const k = Kernel.create({
      seed: 5,
      modules: [createCardDrawModule(), createPawnModule(), createStockpileModule({ initial: { food: 2 } }), createNeedsModule()],
    });
    const stock = getStockpile(k);
    const needs = getNeeds(k);
    expect(needs.food()).toBe(2);
    stock.add(STOCK_FOOD, 3);
    expect(needs.food()).toBe(5);
    needs.addFood(1);
    expect(stock.count(STOCK_FOOD)).toBe(6);
  });
});