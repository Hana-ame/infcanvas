/**
 * server/shard-core.ts —— 传输无关的 shard 内核代理：一份 Kernel 的请求处理逻辑。
 *
 * 两个宿主共用这一份：
 *   - shard-worker.ts  （worker_threads 线程：WorkerCluster）
 *   - shard-server.ts  （独立 OS 进程 + TCP：RemoteCluster）
 *
 * 协议（每请求带 rid，由传输层剥离/回填）：
 *   { op:'info' }                                  → { hash, tick, epoch, pid, ...extraInfo }
 *   { op:'step', dt, inbox, commands:[{type,args}] } → { outbox, hash, tick, epoch, droppedStale }
 *       步骤：按当前 epoch 过滤 inbox 的 toEpoch 不匹配消息 → 逐条 command → await tickAsync(dt) → 取走 state.outbox
 *   { op:'snapshot' }                              → KernelState
 *   { op:'exportEntity', eid }                     → { packet, seq, hash, epoch }（handoff 第一步：逐模块 handoffOut 打包 + despawn；
 *                                                    不自己发消息 —— packet 交回主线程，由主线程放进目标 shard 的 pending，下一 tick 收编）
 *   { op:'loadState', state }                      → { hash, epoch }（用快照重建 Kernel）
 *   { op:'resetShard', seed?, state? }             → { hash, epoch }（epoch = old+1；给 state 则续跑，否则用原/新 seed 重开）
 */
import { Kernel, type GameplayModule, type InMessage, type KernelState } from '../engine';
import { loadWorkerModules } from './worker-modules';

export interface ShardInit {
  shardId: string;
  seed: number;
  /** 本 shard 实体 id 段起点（Cluster 按 rank 分配；缺省 1） */
  nextIdBase?: number;
  modulesEntry: string;
  modulesConfig?: unknown;
  state?: KernelState;
  /** 额外 info 字段（线程号 / 进程号等「真在哪个宿主里算」的证据） */
  extraInfo?: () => Record<string, unknown>;
}

export interface ShardCore {
  handle(msg: { op: string; [k: string]: unknown }): Promise<unknown>;
}

export async function createShardCore(init: ShardInit): Promise<ShardCore> {
  const modules: GameplayModule[] = await loadWorkerModules(init.modulesEntry, {
    shardId: init.shardId,
    config: init.modulesConfig ?? null,
  });

  const build = (state?: KernelState, seedOverride?: number): Kernel => {
    if (state) return Kernel.create({ state, modules });
    const k = Kernel.create({ seed: seedOverride ?? init.seed, modules });
    if (init.nextIdBase !== undefined) {
      k.state.idBase = init.nextIdBase;
      k.state.nextId = init.nextIdBase;
    }
    return k;
  };

  let kernel = build(init.state);

  // 宿主侧请求串行化：TCP 多连接 / 同一连接连续来包 / worker 连续 postMessage 都一次只允许一个请求进 Kernel，
  // 防止两个 await k.tickAsync() 并发重入踩坏 KernelState（线程 / 进程两个宿主共用这一份队列）。
  let chain: Promise<unknown> = Promise.resolve();

  const dispatch = async (msg: { op: string; [k: string]: unknown }): Promise<unknown> => {
    const k = kernel;
    switch (msg.op) {
      case 'info':
        return {
          hash: k.stateHash(),
          tick: k.state.tick,
          epoch: k.state.epoch,
          pid: process.pid,
          ...(init.extraInfo?.() ?? {}),
        };
      case 'step': {
        const epoch = k.state.epoch;
        let droppedStale = 0;
        // 宿主侧第二道 epoch 围栏：目标世代不匹配的在途消息直接丢弃（防主从短暂失步），丢弃数回传主进程计数
        k.state.inbox = ((msg.inbox as InMessage[]) ?? []).filter((m) => {
          if (m.toEpoch === epoch) return true;
          droppedStale++;
          return false;
        });
        for (const c of (msg.commands as { type: string; args?: Record<string, unknown> }[]) ?? []) {
          k.command(c.type, c.args ?? {});
        }
        await k.tickAsync(msg.dt as number);
        const outbox = k.state.outbox;
        k.state.outbox = [];
        return { outbox, hash: k.stateHash(), tick: k.state.tick, epoch: k.state.epoch, droppedStale };
      }
      case 'snapshot':
        return k.snapshot();
      case 'exportEntity': {
        const packet = k.exportEntity(msg.eid as number);
        if (!packet) throw new Error(`shard 没有实体 ${String(msg.eid)}`);
        const seq = k.state.outSeq++;
        return { packet, seq, hash: k.stateHash(), epoch: k.state.epoch };
      }
      case 'loadState': {
        kernel = build(msg.state as KernelState);
        return { hash: kernel.stateHash(), epoch: kernel.state.epoch };
      }
      case 'resetShard': {
        // 单 shard 重载：epoch +1，旧世代的在途消息作废；给 state 则续跑，不给则用原/新 seed 重开
        const oldEpoch = k.state.epoch;
        if (msg.state) {
          kernel = Kernel.create({ state: { ...(msg.state as KernelState), epoch: oldEpoch + 1 }, modules });
        } else {
          kernel = build(undefined, msg.seed as number | undefined);
          kernel.state.epoch = oldEpoch + 1;
        }
        return { hash: kernel.stateHash(), epoch: kernel.state.epoch };
      }
      default:
        throw new Error(`未知 op：${msg.op}`);
    }
  };

  return {
    handle(msg) {
      const run = chain.then(
        () => dispatch(msg),
        () => dispatch(msg),
      );
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}