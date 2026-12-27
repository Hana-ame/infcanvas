/**
 * 测试用异步玩法模块入口（进程内 Cluster / worker 线程 / 独立进程 shard 共用同一份构建函数）：
 *  - system 是 async 的（tickAsync 驱动）：可配置 delayMs 模拟慢步进；
 *  - 用本 shard 的 slice 记录 busy：若同一 Kernel 被并发重入 tickAsync → 第二次能观测到并抛错；
 *  - 命令 spawn { name, boom }：boom=true 的实体在系统里抛错（用来测单 shard 失败隔离）。
 */
import type { GameplayModule } from '../../engine';

export interface AsyncDemoConfig {
  delayMs?: number;
}

export function createAsyncDemoModules(_shardId: string | null, config?: AsyncDemoConfig): GameplayModule[] {
  const delayMs = config?.delayMs ?? 0;
  const mod: GameplayModule = {
    id: 'async.demo',
    setup(k) {
      k.onCommand('spawn', (kk, args) => {
        const e = kk.spawn('pawn', {
          name: String(args.name ?? 'pawn'),
          boom: args.boom === true,
          ticks: 0,
        });
        kk.log(`spawn ${e.id}`);
      });
      k.addSystem({
        id: 'async.demo.sys',
        async update(kk) {
          const slice = kk.slice<{ busy: boolean }>('async.demo', () => ({ busy: false }));
          if (slice.busy) throw new Error('并发重入：上一 tick 还没算完');
          slice.busy = true;
          try {
            if (delayMs > 0) await new Promise<void>((r) => setTimeout(r, delayMs));
            for (const e of kk.entities('pawn')) {
              if (e.boom === true) throw new Error('boom');
              e.ticks = Number(e.ticks ?? 0) + 1;
            }
          } finally {
            slice.busy = false;
          }
        },
      });
    },
  };
  return [mod];
}

/** worker / 独立进程 shard 入口：default 导出 ({ shardId, config }) => GameplayModule[] */
export default function asyncDemoWorkerEntry(ctx: { shardId: string | null; config: unknown }): GameplayModule[] {
  return createAsyncDemoModules(ctx.shardId, (ctx.config ?? {}) as AsyncDemoConfig);
}