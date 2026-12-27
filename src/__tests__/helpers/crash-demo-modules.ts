/**
 * 测试用「会崩溃退出」的玩法模块（第二轮 P0 回归用）：
 *  - 命令 crash：在 shard 宿主里调用 process.exit(7)（模拟 OOM / 进程或线程被直接干掉，不触发 error 事件）；
 *  - parallelTasks['crash.task']：在 entity-task-worker 里 process.exit(9)（模拟并行执行器 worker 崩溃）；
 *  - 其余命令 spawn 正常生成实体，方便先跑一帧再制造崩溃。
 */
import type { GameplayModule } from '../../engine';

export function createCrashDemoModules(): GameplayModule[] {
  const mod: GameplayModule = {
    id: 'crash.demo',
    setup(k) {
      k.onCommand('spawn', (kk, args) => {
        kk.spawn('pawn', { name: String(args.name ?? 'pawn'), ticks: 0 });
      });
      k.onCommand('crash', () => {
        process.exit(7);
      });
      k.addSystem({
        id: 'crash.demo.sys',
        update(kk) {
          for (const e of kk.entities('pawn')) e.ticks = Number(e.ticks ?? 0) + 1;
        },
      });
    },
    parallelTasks: {
      'crash.task': () => {
        process.exit(9);
        return null;
      },
    },
  };
  return [mod];
}

export default function crashDemoWorkerEntry(_ctx: { shardId: string | null; config: unknown }): GameplayModule[] {
  return createCrashDemoModules();
}