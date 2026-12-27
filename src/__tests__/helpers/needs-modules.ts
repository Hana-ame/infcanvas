/**
 * 测试用「按实体并行」演示模块（内联执行与 NodeParallelExecutor 共用同一份纯函数）：
 *   needs.demo —— parallelTasks['needs.decay']：hunger 递减（rate × (0.5 + rnd)）+ 写 lastJitter；hunger ≤ removeAt → { $remove: true }
 *                 系统 needs.decay.sys：async + parallel + access 声明，await k.parallelForEach('pawn', 'needs.decay', { rate: dt })
 *   audit.demo —— 只读系统（parallel，access reads=['entity:pawn']），用于 access 批次测试
 * worker 侧：NodeParallelExecutor 的 modulesEntry 指向本文件（default 导出）。
 */
import { PATCH_REMOVE, type EntityTaskFn, type GameplayModule, type Kernel } from '../../engine';

const decay: EntityTaskFn = (e, rnd, params) => {
  const p = (params ?? {}) as { rate?: number; removeAt?: number };
  const rate = p.rate ?? 1;
  const jitter = Math.floor(rnd.next() * 1000) / 1000;
  const next = Math.round((Number(e.hunger ?? 0) - rate * (0.5 + jitter)) * 1e6) / 1e6;
  if (p.removeAt !== undefined && next <= p.removeAt) return { [PATCH_REMOVE]: true };
  return { hunger: next, lastJitter: jitter };
};

const bumpStamina: EntityTaskFn = (e, rnd, params) => {
  const p = (params ?? {}) as { add?: number };
  const cur = typeof e.stamina === 'number' ? e.stamina : 0;
  return { stamina: cur + (p.add ?? 1) + rnd.next() };
};

export function createNeedsModules(): GameplayModule[] {
  const needs: GameplayModule = {
    id: 'needs.demo',
    parallelTasks: { 'needs.decay': decay, 'needs.stamina': bumpStamina },
    setup(k: Kernel) {
      k.onCommand('spawnPawn', (kk, args) => {
        const n = Number(args.n ?? 1);
        for (let i = 0; i < n; i++) kk.spawn('pawn', { hunger: Number(args.hunger ?? 100) });
      });
      k.addSystem({
        id: 'needs.decay.sys',
        parallel: true,
        access: { reads: ['entity:pawn'], writes: ['entity:pawn'] },
        async update(kk, dt) {
          await kk.parallelForEach('pawn', 'needs.decay', { rate: dt }, { domain: 'needs.demo' });
        },
      });
      k.addSystem({
        id: 'needs.stamina.sys',
        parallel: true,
        access: { reads: ['entity:pawn'], writes: ['entity:pawn'] },
        async update(kk, dt) {
          await kk.parallelForEach('pawn', 'needs.stamina', { add: dt }, { domain: 'needs.demo' });
        },
      });
    },
  };
  return [needs];
}

export default function workerNeedsEntry(_ctx: { shardId: string | null; config: unknown }): GameplayModule[] {
  return createNeedsModules();
}