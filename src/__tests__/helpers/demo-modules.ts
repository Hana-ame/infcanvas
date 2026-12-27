/**
 * 测试用「演示玩法模块」入口（进程内 Cluster 与 worker 线程共用同一份构建函数，保证同构）：
 *  - card-draw（真实玩法模块）+ 一张卡（gather：action 改实体字段 energy）
 *  - demo.world：命令 spawn / pulse；跨 shard 消息 demo.pulse；每 tick 用 k.rand 写 luck
 *
 * worker 侧：WorkerCluster / NodeParallelExecutor 的 modulesEntry 指向本文件（default 导出）。
 */
import type { GameplayModule } from '../../engine';
import { createCardDrawModule, getCardDraw } from '../../gameplays/card-draw';

export interface DemoModulesConfig {
  /** 跨 shard 消息缺省对端（pulse 命令不传 to 时用） */
  peer?: string;
}

export function createDemoModules(shardId: string | null, config?: DemoModulesConfig): GameplayModule[] {
  const peer = config?.peer ?? '';
  const world: GameplayModule = {
    id: 'demo.world',
    requires: ['card-draw'],
    setup(k) {
      const cd = getCardDraw(k);
      cd.register({
        id: 'forage',
        label: '采集',
        series: 'gather',
        weight: 2,
        duration: 2,
        action: (actor) => {
          actor.energy = (typeof actor.energy === 'number' ? actor.energy : 0) + 1;
        },
      });
      cd.register({ id: 'nap', label: '打盹', series: 'rest', weight: 1.5, duration: 2 });
      k.onCommand('spawn', (kk, args) => {
        const e = kk.spawn('pawn', { name: String(args.name ?? 'pawn'), energy: 0 });
        cd.enroll(e.id);
      });
      k.onCommand('pulse', (kk, args) => {
        const to = typeof args.to === 'string' && args.to !== '' ? args.to : peer;
        kk.send(to, 'demo.pulse', { text: String(args.text ?? ''), tick: kk.state.tick });
      });
      k.onMessage('demo.pulse', (kk, m) => {
        const d = m.data as { text: string; tick: number };
        kk.log(`pulse from=${m.from} seq=${m.seq} text=${d.text} sentTick=${d.tick} at=${kk.state.tick}`);
      });
      k.addSystem({
        id: 'demo.world.sys',
        update(kk) {
          for (const e of kk.entities('pawn')) e.luck = Math.floor(kk.rand('demo.luck', e.id) * 1000) / 1000;
        },
      });
      void shardId; // 模块本身与 shard 无关（同构模块对象可直接给多 shard，setup 每次重跑）
    },
  };
  return [createCardDrawModule(), world];
}

/** worker 入口：default 导出 ({ shardId, config }) => GameplayModule[] */
export default function workerModulesEntry(ctx: { shardId: string | null; config: unknown }): GameplayModule[] {
  return createDemoModules(ctx.shardId, (ctx.config ?? {}) as DemoModulesConfig);
}